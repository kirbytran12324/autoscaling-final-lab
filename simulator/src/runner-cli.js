'use strict';

const {randomUUID} = require('node:crypto');
const sampleRosterConfiguration = require('../config/sample_roster.json');
const {runTournament} = require('./runner');
const {resolveRunDirectory} = require('./runner-state');
const {createSimulatorClient, isRetryableSimulatorFailure} = require('./simulator-client');
const {selectTournamentRoster} = require('./tournament');
const {validateSupportedRulesVersion} = require('./tournament/rules');
const {SIMULATOR_UNAVAILABLE_EXIT_CODE} = require('./runner/constants');
const {startStatusServer} = require('./runner/status-server');
const {validateRunIdentity} = require('./state/contracts');

const IDENTITY_ENVIRONMENT = Object.freeze([
  'TOURNAMENT_RUN_ID',
  'TOURNAMENT_MODE',
  'TOURNAMENT_SEED',
  'RUNNER_CONCURRENCY',
  'RULES_VERSION',
  'SIMULATOR_VERSION',
  'SIMULATOR_IMAGE',
]);

function requiredEnvironment(env, name) {
  const value = env[name];

  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} is required and must be non-empty`);
  }

  return value.trim();
}

function positiveInteger(value, name) {
  if (!/^\d+$/.test(value) || Number(value) <= 0 ||
      !Number.isSafeInteger(Number(value))) {
    throw new TypeError(`${name} must be a positive integer`);
  }

  return Number(value);
}

function nonNegativeInteger(value, name) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }

  return Number(value);
}

function parseIdentityConfiguration(env) {
  const values = Object.fromEntries(IDENTITY_ENVIRONMENT.map(name => [name, requiredEnvironment(env, name)]));
  if (!['sample', 'full'].includes(values.TOURNAMENT_MODE)) {
    throw new TypeError('TOURNAMENT_MODE must be "sample" or "full"');
  }
  const identity = {
    runId: values.TOURNAMENT_RUN_ID,
    mode: values.TOURNAMENT_MODE,
    tournamentSeed: values.TOURNAMENT_SEED,
    rulesVersion: values.RULES_VERSION,
    simulatorVersion: values.SIMULATOR_VERSION,
    simulatorImage: values.SIMULATOR_IMAGE,
    runnerConcurrency: positiveInteger(values.RUNNER_CONCURRENCY, 'RUNNER_CONCURRENCY'),
  };
  validateRunIdentity(identity);
  return identity;
}

function parseRuntimeConfiguration(env) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new TypeError('Environment must be an object');
  }

  const backend = env.TOURNAMENT_STORAGE_BACKEND || 'filesystem';
  if (!['filesystem', 'dynamodb'].includes(backend)) throw new TypeError('Invalid TOURNAMENT_STORAGE_BACKEND');
  const identity = parseIdentityConfiguration(env);
  validateSupportedRulesVersion(identity.rulesVersion);
  const simulatorBaseUrl = requiredEnvironment(env, 'SIMULATOR_BASE_URL');

  let simulatorUrl;

  try {
    simulatorUrl = new URL(simulatorBaseUrl);
  } catch {
    throw new TypeError('SIMULATOR_BASE_URL must be a valid HTTP(S) URL');
  }

  if ((simulatorUrl.protocol !== 'http:' && simulatorUrl.protocol !== 'https:') ||
      (backend === 'dynamodb' && (simulatorUrl.username || simulatorUrl.password))) {
    throw new TypeError('SIMULATOR_BASE_URL must be a valid HTTP(S) URL');
  }

  const requestTimeoutMs = env.SIMULATOR_REQUEST_TIMEOUT_MS === undefined
    ? undefined
    : nonNegativeInteger(
      requiredEnvironment(env, 'SIMULATOR_REQUEST_TIMEOUT_MS'),
      'SIMULATOR_REQUEST_TIMEOUT_MS'
    );
  const storage = backend === 'dynamodb'
    ? {backend: require('./dynamodb/runtime').parseBackendConfiguration(env)}
    : {stateRoot: requiredEnvironment(env, 'TOURNAMENT_STATE_ROOT')};
  if (storage.stateRoot) resolveRunDirectory(storage.stateRoot, identity.runId);

  return {
    ...storage,
    simulatorBaseUrl: simulatorUrl.toString().replace(/\/$/, ''),
    requestTimeoutMs,
    identity,
  };
}

function outputFunction(candidate, description) {
  if (typeof candidate !== 'function') {
    throw new TypeError(`${description} must be a function`);
  }

  return candidate;
}

async function runCli(options = {}) {
  const env = options.env === undefined ? process.env : options.env;
  const args = options.args === undefined ? process.argv.slice(2) : options.args;
  const stdout = outputFunction(
    options.stdout === undefined ? console.log : options.stdout,
    'stdout'
  );
  const stderr = outputFunction(
    options.stderr === undefined ? console.error : options.stderr,
    'stderr'
  );
  const runTournamentImpl = options.runTournamentImpl === undefined
    ? runTournament
    : options.runTournamentImpl;
  const createSimulatorClientImpl =
    options.createSimulatorClientImpl === undefined
      ? createSimulatorClient
      : options.createSimulatorClientImpl;
  const selectTournamentRosterImpl =
    options.selectTournamentRosterImpl === undefined
      ? selectTournamentRoster
      : options.selectTournamentRosterImpl;

  if (!Array.isArray(args) ||
      (args.length !== 0 &&
        !(args.length === 1 && args[0] === '--check-config'))) {
    stderr('Configuration error: the only supported argument is --check-config');
    return 1;
  }

  let configuration;

  try {
    configuration = parseRuntimeConfiguration(env);
  } catch (error) {
    stderr(`Configuration error: ${error.message}`);
    return 1;
  }

  if (args[0] === '--check-config') {
    try {
      const roster = selectTournamentRosterImpl(
        configuration.identity.mode,
        sampleRosterConfiguration
      );
      stdout(
        `Configuration valid: mode=${configuration.identity.mode} ` +
          `roster=${roster.length} runId=${configuration.identity.runId}`
      );
      return 0;
    } catch (error) {
      stderr(`Configuration error: roster selection failed: ${error.message}`);
      return 1;
    }
  }

  const live = {stopping: false, events: []};
  const stop = () => { live.stopping = true; };
  const signalSource = options.signalSource === undefined ? process : options.signalSource;
  let statusServer;
  let runtime;
  try {
    if (configuration.backend) {
      const factory = options.journalFactory || require('./dynamodb/runtime').createJournalFromEnvironment;
      runtime = factory(env);
    }
    if (env.RUNNER_STATUS_PORT !== undefined) {
      statusServer = await startStatusServer({configuration, state: live,
        port: Number(env.RUNNER_STATUS_PORT), token: env.RUNNER_STATUS_TOKEN});
    }
    signalSource.on('SIGTERM', stop);
    signalSource.on('SIGINT', stop);
    const clientOptions = {
      baseUrl: configuration.simulatorBaseUrl,
      expectedSimulatorVersion: configuration.identity.simulatorVersion,
    };

    if (configuration.requestTimeoutMs !== undefined) {
      clientOptions.timeoutMs = configuration.requestTimeoutMs;
    }

    const simulatorClient = createSimulatorClientImpl(clientOptions);
    stdout(
      `Tournament starting: runId=${configuration.identity.runId} ` +
        `mode=${configuration.identity.mode}`
    );
    const summary = await runTournamentImpl({
      shouldStop: () => live.stopping,
      onEvent(event) {
        const value = {...event, runId: configuration.identity.runId, at: new Date().toISOString()};
        live.events.push(value);
        if (live.events.length > 100) live.events.shift();
        stdout(`Tournament event: ${JSON.stringify(value)}`);
      },
      ...(runtime ? {journal: runtime.journal, ownerId: `${env.POD_UID || 'local'}:${randomUUID()}`,
        onSnapshot(snapshot) { live.snapshot = snapshot; }} : {stateRoot: configuration.stateRoot}),
      identity: configuration.identity,
      simulatorClient,
      selectRoster(mode) {
        return selectTournamentRosterImpl(mode, sampleRosterConfiguration);
      },
      onDiagnostic: env.RUNNER_DIAGNOSTICS === '1'
        ? event => stdout(`Tournament diagnostic: ${JSON.stringify(event)}`)
        : undefined,
      onProgress(progress) {
        const round = progress.round === undefined ? '' : ` round=${progress.round}`;
        stdout(
          `Tournament progress: stage=${progress.stage}${round} ` +
            `accepted=${progress.acceptedResultCount}`
        );
      },
    });

    if (summary.interrupted) {
      stdout('Tournament interrupted: accepted results preserved for recovery');
      return 130;
    }
    if (summary.terminal === true && summary.status === 'completed' &&
        summary.tournamentComplete === true) {
      stdout(
        `Tournament completed: runId=${configuration.identity.runId} ` +
          (runtime ? 'backend=dynamodb' : `state=${summary.runDirectory}`)
      );
      return 0;
    }

    stderr(
      `Tournament failed: runId=${configuration.identity.runId} ` +
        `status=${String(summary.status || summary.stage)}`
    );
    return 1;
  } catch (error) {
    if (isRetryableSimulatorFailure(error)) {
      stderr(`Tournament interrupted by simulator unavailability: ${error.message}. Accepted results preserved for recovery.`);
      return SIMULATOR_UNAVAILABLE_EXIT_CODE;
    }
    stderr(`Tournament failed: ${error.message}`);
    return 1;
  } finally {
    signalSource.removeListener('SIGTERM', stop);
    signalSource.removeListener('SIGINT', stop);
    if (statusServer) await new Promise(resolve => statusServer.close(resolve));
    runtime?.close();
  }
}

if (require.main === module) {
  runCli().then(exitCode => {
    process.exitCode = exitCode;
  });
}

module.exports = {
  parseIdentityConfiguration,
  parseRuntimeConfiguration,
  runCli,
};
