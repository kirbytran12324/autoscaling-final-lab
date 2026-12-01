'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {createHash} = require('node:crypto');
const {createServer} = require('node:net');
const {calculateRosterHash} = require('../../src/state/contracts');
const {localDatabase, fixture, intercept} = require('../../test-support/dynamodb');
const {runTournament} = require('../../src/runner');
const {runCli} = require('../../src/runner-cli');
const {runCli: runPublisherCli} = require('../../src/publish-cli');
const {createSimulatorClient} = require('../../src/simulator-client');
const {parseBackendConfiguration} = require('../../src/dynamodb/runtime');
const {publishRun} = require('../../src/dynamodb/publisher');
const {createDynamoStages} = require('../../src/dynamodb/runner');
const {DynamoTournamentJournal} = require('../../src/dynamodb/journal');
const {key} = require('../../src/dynamodb/contracts');
const {startStatusServer} = require('../../src/runner/status-server');
const {stableStringify, sha256, tournamentPlan} = require('../../src/dynamodb/tournament-state');

async function sourceFor(runId) {
  const root = resolve(__dirname, '../../../evidence/tournaments/runs/sample-32-002');
  const names = ['run-metadata', 'roster', 'checkpoint', 'standings', 'bracket'];
  const values = await Promise.all(names.map(name => readFile(resolve(root, `${name}.json`), 'utf8').then(JSON.parse)));
  const [metadata, roster, checkpoint, standings, bracket] = values;
  for (const value of [metadata, roster, standings, bracket]) value.runId = runId;
  roster.rosterHash = calculateRosterHash(roster);
  const rawResults = (await readFile(resolve(root, 'results.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  return {metadata, roster, checkpoint, standings, bracket, rawResults, failures: []};
}

test('backend configuration and runner check never create clients or tournament state', async () => {
  const env = {TOURNAMENT_STORAGE_BACKEND: 'dynamodb', DYNAMODB_TABLE_NAME: 'local-test', AWS_REGION: 'us-east-1',
    DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:18765', TOURNAMENT_RUN_ID: 'sample-check', TOURNAMENT_MODE: 'sample',
    TOURNAMENT_SEED: 'seed', RULES_VERSION: 'metronome-singles-v1', SIMULATOR_VERSION: 'pokemon-showdown@0.11.11',
    SIMULATOR_IMAGE: 'image@sha256:test', RUNNER_CONCURRENCY: '2', SIMULATOR_BASE_URL: 'http://simulator:3000'};
  let clients = 0;
  assert.equal(await runCli({env, args: ['--check-config'], stdout() {}, stderr() {},
    journalFactory() { clients++; throw new Error('must not construct client'); }}), 0);
  assert.equal(clients, 0);
  assert.throws(() => parseBackendConfiguration({...env, DYNAMODB_LOCAL_ENDPOINT: 'https://dynamodb.us-east-1.amazonaws.com'}));
  assert.throws(() => parseBackendConfiguration({...env, TOURNAMENT_STORAGE_BACKEND: 'filesystem'}));
});

test('publisher preflight validates report backend settings before creating clients', async () => {
  const env = {TOURNAMENT_STORAGE_BACKEND: 'dynamodb', DYNAMODB_TABLE_NAME: 'local-test', AWS_REGION: 'us-east-1',
    TOURNAMENT_RUN_ID: 'sample-check', TOURNAMENT_MODE: 'sample', TOURNAMENT_SEED: 'seed',
    RULES_VERSION: 'metronome-singles-v1', SIMULATOR_VERSION: 'pokemon-showdown@0.11.11',
    SIMULATOR_IMAGE: 'image@sha256:test', RUNNER_CONCURRENCY: '2'};
  for (const [settings, expected] of [
    [{TOURNAMENT_REPORT_BUCKET: 'reports-example'}, 0],
    [{DYNAMODB_LOCAL_OBJECT_ROOT: 'local', DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:8000'}, 0],
    [{TOURNAMENT_REPORT_BUCKET: 'INVALID'}, 1],
    [{DYNAMODB_LOCAL_OBJECT_ROOT: 'local'}, 1],
    [{TOURNAMENT_REPORT_BUCKET: 'reports-example', DYNAMODB_LOCAL_OBJECT_ROOT: 'local'}, 1],
  ]) {
    let clients = 0;
    const unexpected = () => { clients++; throw new Error('must not construct clients'); };
    assert.equal(await runPublisherCli({env: {...env, ...settings}, args: ['--check-config'], stdout() {}, stderr() {},
      journalFactory: unexpected, objectFactory: unexpected}), expected);
    assert.equal(clients, 0);
  }
});

test('publication access checks one strongly consistent catalog key and accepts an empty catalog', async () => {
  const calls = [];
  let output = {Items: []};
  const journal = new DynamoTournamentJournal({tableName: 'test', client: {async send(command) {
    assert.equal(command.constructor.name, 'QueryCommand');
    calls.push(command.input);
    return output;
  }}});
  await journal.checkPublicationAccess();
  output = {Items: [{sk: 'catalog-row'}], LastEvaluatedKey: {pk: 'PUBLICATIONS', sk: 'catalog-row'}};
  await journal.checkPublicationAccess();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {TableName: 'test', KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: {':pk': 'PUBLICATIONS'}, ProjectionExpression: '#sk',
    ExpressionAttributeNames: {'#sk': 'sk'}, ConsistentRead: true, Limit: 1});
  output = {};
  await assert.rejects(journal.checkPublicationAccess(), {code: 'CORRUPT_EVIDENCE'});
});

test('group progress closes gaps and saves a hint at cadence and after draining', async () => {
  const f = await fixture();
  const source = await sourceFor(f.identity.runId);
  const identity = {...f.identity, runnerConcurrency: 1};
  const ownership = {ownerId: 'runner-A', epoch: 1};
  const checkpoints = [];
  const progress = [];
  const journal = {
    async readRun() {
      return {metadata: {...source.metadata, ...identity, status: 'running', completedAt: null},
        roster: source.roster, acceptedRecords: [f.results.get(f.schedule[2].matchId)],
        control: {status: 'running', stage: 'groups'}, terminal: false};
    },
    async acceptResult({result}) { return {record: result}; },
    async saveCheckpoint({checkpoint}) { checkpoints.push(checkpoint); },
  };
  const stages = createDynamoStages({journal, identity, ownership,
    runBattle: request => f.results.get(request.matchId),
    onProgress: value => progress.push(value), shouldStop: () => progress.at(-1)?.acceptedResultCount === 12});
  await stages.execute(await stages.plan());
  assert.deepEqual(progress.slice(0, 2).map(item => item.schedulePosition), [1, 3]);
  assert.deepEqual(checkpoints.map(item => item.acceptedResultCount), [10, 12]);
  assert.deepEqual(checkpoints.map(item => item.schedulePosition), [10, 12]);
});

test('knockout acceptance reuses the round, resolves an uncertain commit, and fences a stale owner', async () => {
  const {identity} = await fixture();
  const source = await sourceFor(identity.runId);
  const acceptedRecords = source.rawResults.filter(record => record.matchId.startsWith('group-'));
  const state = {metadata: {...source.metadata, status: 'running', completedAt: null},
    roster: source.roster, acceptedRecords};
  const plan = tournamentPlan(state, identity);
  const ownership = {ownerId: 'runner-A', epoch: 1};
  const control = {...key(identity.runId, 'CONTROL'), schemaVersion: 1, ...ownership, status: 'running',
    stage: 'knockout', round: plan.round, acceptedCount: acceptedRecords.length,
    acceptedBytes: 60000, revision: acceptedRecords.length + 2};
  let commits = 0;
  let recoveryReads = 0;
  const journal = new DynamoTournamentJournal({tableName: 'test', client: {async send(command) {
    if (command.constructor.name === 'GetCommand') {
      assert.deepEqual(command.input.Key, key(identity.runId, 'CONTROL'));
      assert.equal(command.input.ConsistentRead, true);
      return {Item: {...control}};
    }
    assert.equal(command.constructor.name, 'TransactWriteCommand');
    const [{Update: update}, {Put: put}] = command.input.TransactItems;
    assert.match(update.ConditionExpression, /ownerId = :owner AND epoch = :epoch/);
    assert.match(update.ConditionExpression, /acceptedCount = :count.*#round = :round/);
    assert.equal(update.ExpressionAttributeValues[':count'], control.acceptedCount);
    assert.equal(update.ExpressionAttributeValues[':epoch'], control.epoch);
    assert.equal(put.ConditionExpression, 'attribute_not_exists(pk)');
    acceptedRecords.push(JSON.parse(put.Item.payload));
    control.acceptedCount++;
    control.acceptedBytes += update.ExpressionAttributeValues[':bytes'];
    control.revision++;
    if (++commits === 2) throw Object.assign(new Error('Commit response lost'), {code: 'ECONNRESET'});
    return {};
  }}});
  journal.readRun = async () => {
    recoveryReads++;
    return {...state, control: {...control}, acceptedRecords: [...acceptedRecords]};
  };
  journal._rememberKnockoutRound(identity, control, plan);
  const [first] = plan.nextGameRequests;
  const result = source.rawResults.find(record => record.matchId === first.matchId);
  await journal.acceptResult({identity, ownership, request: first, result});
  control.revision++; // A separate checkpoint update does not touch the accepted set.
  const wave = await journal.planKnockoutWave({identity, ownership});
  const next = wave.nextGameRequests.find(request => request.seriesId === first.seriesId);
  assert.equal(next.gameNumber, 2);
  assert.equal(wave.acceptedResultCount, plan.acceptedResultCount + 1);
  assert.equal(recoveryReads, 0);

  const second = source.rawResults.find(record => record.matchId === next.matchId);
  const retry = await journal.acceptResult({identity, ownership, request: next, result: second});
  assert.deepEqual(retry, {record: second, disposition: 'existing'});
  assert.equal(recoveryReads, 1);
  assert.equal(commits, 2);

  journal._rememberKnockoutRound(identity, control, tournamentPlan(state, identity));
  control.ownerId = 'runner-B';
  control.epoch++;
  control.revision++;
  await assert.rejects(journal.planKnockoutWave({identity, ownership}), {code: 'OWNERSHIP_LOST'});
  await assert.rejects(journal.acceptResult({identity, ownership, request: next, result: second}), {code: 'OWNERSHIP_LOST'});
  assert.equal(commits, 2);
});

test('private database runner status preserves authentication and bounded progress response', async t => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const state = {stopping: true, snapshot: {metadata: {runId: 'status-test'},
    checkpoint: {acceptedResultCount: 3}, standings: null, bracket: null},
  events: Array.from({length: 120}, (_, index) => ({index}))};
  const token = 'local-status-test-value-32-characters';
  const server = await startStatusServer({configuration: {backend: 'dynamodb', identity: {runId: 'status-test'}},
    host: '127.0.0.1', port, token, state});
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal((await fetch(`http://127.0.0.1:${port}/status`)).status, 401);
  const response = await fetch(`http://127.0.0.1:${port}/status`, {headers: {authorization: `Bearer ${token}`}});
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.checkpoint.acceptedResultCount, 3);
  assert.equal(body.stopping, true);
  assert.equal(body.events.length, 100);
  assert.equal(body.events[0].index, 20);
});

test('DynamoDB Local complete tournament, recovery and publication contract', {
  skip: process.env.DYNAMODB_LOCAL_ENDPOINT ? false : 'Set explicit loopback DYNAMODB_LOCAL_ENDPOINT', timeout: 240000,
}, async t => {
  const db = await localDatabase(t);
  async function prepared() {
    const f = await fixture();
    const source = await sourceFor(f.identity.runId);
    const journal = db.journal();
    await journal.initialize({identity: f.identity, roster: source.roster, startedAt: source.metadata.startedAt});
    const ownership = await journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'runner-A'});
    for (const record of source.rawResults) {
      await journal.acceptResult({identity: f.identity, ownership,
        request: {matchId: record.matchId, pokemon1: record.pokemon1, pokemon2: record.pokemon2, seed: record.seed}, result: record});
    }
    return {f, source, journal, ownership};
  }

  await t.test('incomplete groups cannot authorize a knockout or publication, even with a forged hint', async () => {
    const f = await fixture(); const journal = db.journal(); const source = await sourceFor(f.identity.runId);
    await f.initialize(journal);
    const ownership = await journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'runner-A'});
    await journal.saveCheckpoint({identity: f.identity, ownership,
      checkpoint: f.checkpoint({stage: 'complete', round: 'r2', acceptedResultCount: 146})});
    const record = source.rawResults.find(entry => entry.matchId.startsWith('r16-'));
    await assert.rejects(journal.acceptResult({identity: f.identity, ownership,
      request: {matchId: record.matchId, pokemon1: record.pokemon1, pokemon2: record.pokemon2, seed: record.seed}, result: record}));
    await assert.rejects(journal.finalize({identity: f.identity, ownership, completedAt: source.metadata.completedAt}), {code: 'RUN_INCOMPLETE'});
    await assert.rejects(journal.publish({identity: f.identity}), {code: 'RUN_INCOMPLETE'});
    assert.equal((await journal.readRun({identity: f.identity})).control.status, 'running');
    assert.deepEqual(await journal.listPublications(), []);
  });

  await t.test('complete journal preserves every game, round barriers, champion and supplied canonical artifacts', async () => {
    const {f, source, journal, ownership} = await prepared();
    const earlierGame = source.rawResults.find(record => record.matchId.startsWith('r16-'));
    const beforeRetry = await db.get(f.identity, 'CONTROL');
    assert.deepEqual(await journal.acceptResult({identity: f.identity, ownership,
      request: earlierGame, result: earlierGame}), {record: earlierGame, disposition: 'existing'});
    assert.deepEqual(await db.get(f.identity, 'CONTROL'), beforeRetry);
    assert.deepEqual(await journal.listPublications(), []);
    const completed = await journal.finalize({identity: f.identity, ownership,
      completedAt: source.metadata.completedAt, artifacts: source});
    assert.equal(completed.artifacts.uniqueResultCount, 146);
    assert.deepEqual(completed.artifacts.results, source.rawResults);
    assert.deepEqual(completed.artifacts.bracket, source.bracket);
    for (const round of ['r16', 'r8', 'r4', 'r2']) assert.ok(await db.get(f.identity, `BARRIER#${round}`));
    assert.equal(await journal.readPublication({runId: f.identity.runId}), undefined);
    const manifest = await journal.publish({identity: f.identity});
    assert.deepEqual(await journal.publish({identity: f.identity}), manifest);
    const published = await journal.readPublishedRun({runId: f.identity.runId});
    assert.deepEqual(published.artifacts.champion, completed.artifacts.champion);
    assert.deepEqual(published.artifacts.standings, source.standings);
    assert.equal((await journal.listPublications()).filter(row => row.runId === f.identity.runId).length, 1);
    await assert.rejects(journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'runner-B'}), {code: 'RUN_TERMINAL'});
    const changed = structuredClone(source); changed.metadata.completedAt = '2026-11-07T01:00:00.000Z';
    await assert.rejects(journal.finalize({identity: f.identity, artifacts: changed}), {code: 'COMPLETION_CONFLICT'});
    const publicationItem = await db.get(f.identity, 'PUBLICATION');
    const altered = JSON.parse(publicationItem.payload);
    altered.acceptedCount++;
    const {publicationHash, ...publicationBody} = altered;
    altered.publicationHash = sha256(stableStringify(publicationBody));
    await db.put({...publicationItem, payload: JSON.stringify(altered)});
    await assert.rejects(journal.readPublication({runId: f.identity.runId}), {code: 'CORRUPT_EVIDENCE'});
    const {contentHash, ...completionBody} = publicationBody;
    altered.contentHash = sha256(stableStringify(completionBody));
    const {publicationHash: previousPublicationHash, ...rehashedBody} = altered;
    altered.publicationHash = sha256(stableStringify(rehashedBody));
    await db.put({...publicationItem, payload: JSON.stringify(altered)});
    await assert.rejects(journal.readPublishedRun({runId: f.identity.runId}), {code: 'CORRUPT_EVIDENCE'});
    await db.put(publicationItem);
    const firstChunk = `ARTIFACT#${manifest.contentHash}#bracket#0000`;
    const corrupt = await db.get(f.identity, firstChunk); corrupt.payload = JSON.stringify({text: 'corrupt'});
    await db.put(corrupt);
    await assert.rejects(journal.readPublishedRun({runId: f.identity.runId}), {code: 'CORRUPT_EVIDENCE'});
  });

  await t.test('crash after sealing resumes with a new fenced owner without rerunning games', async () => {
    const {f, source, journal, ownership} = await prepared();
    let failed = false;
    const client = intercept(db.client, async (command, send) => {
      if (!failed && command.constructor.name === 'TransactWriteCommand' &&
          command.input.TransactItems.some(action => action.Put?.Item?.sk?.startsWith('ARTIFACT#'))) {
        failed = true; throw new Error('injected crash before first artifact commit');
      }
      return send();
    });
    await assert.rejects(db.journal({client}).finalize({identity: f.identity, ownership,
      completedAt: source.metadata.completedAt}), {code: 'PERSISTENCE_UNCERTAIN'});
    const sealed = await journal.readRun({identity: f.identity});
    assert.equal(sealed.control.status, 'sealing');
    assert.equal(sealed.acceptedRecords.length, 146);
    assert.equal(await journal.readPublication({runId: f.identity.runId}), undefined);
    const replacement = await journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'runner-B'});
    await assert.rejects(journal.finalize({identity: f.identity, ownership, completedAt: source.metadata.completedAt}), {code: 'OWNERSHIP_LOST'});
    const completed = await journal.finalize({identity: f.identity, ownership: replacement, completedAt: '2026-11-09T00:00:00.000Z'});
    assert.equal(completed.artifacts.metadata.completedAt, source.metadata.completedAt);
    assert.deepEqual(completed.artifacts.results, source.rawResults);
  });

  await t.test('lost completion and publication responses resolve to one immutable public run', async () => {
    const {f, source, journal, ownership} = await prepared();
    let completionDropped = false; let publicationDropped = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (command.constructor.name === 'TransactWriteCommand') {
        if (!completionDropped && command.input.TransactItems.some(action => action.Put?.Item?.sk === 'COMPLETION')) {
          completionDropped = true; throw new Error('lost completed commit response');
        }
        if (!publicationDropped && command.input.TransactItems.some(action => action.Put?.Item?.sk === 'PUBLICATION')) {
          publicationDropped = true; throw new Error('lost publication commit response');
        }
      }
      return response;
    });
    const faulty = db.journal({client});
    await faulty.finalize({identity: f.identity, ownership, completedAt: source.metadata.completedAt});
    const published = await faulty.publish({identity: f.identity});
    assert.equal(completionDropped && publicationDropped, true);
    assert.deepEqual(await journal.publish({identity: f.identity}), published);
    assert.equal((await journal.listPublications()).filter(row => row.runId === f.identity.runId).length, 1);
    assert.equal((await journal.readPublishedRun({runId: f.identity.runId})).artifacts.uniqueResultCount, 146);
  });

  await t.test('a conflicting accepted knockout stops the run and retains its first result', async () => {
    const {f, source, journal, ownership} = await prepared();
    const original = source.rawResults.find(record => record.matchId.startsWith('r16-'));
    const changed = {...original, protocolHash: 'f'.repeat(64)};
    await assert.rejects(journal.acceptResult({identity: f.identity, ownership,
      request: {matchId: original.matchId, pokemon1: original.pokemon1, pokemon2: original.pokemon2, seed: original.seed},
      result: changed}), {code: 'DETERMINISM_CONFLICT'});
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.status, 'failed');
    assert.deepEqual(state.acceptedRecords.find(record => record.matchId === original.matchId), original);
  });

  await t.test('publisher verifies generated report objects before immutable publication and retries exactly', async () => {
    const {f, source, journal, ownership} = await prepared();
    await journal.finalize({identity: f.identity, ownership, completedAt: source.metadata.completedAt});
    const objects = new Map(); let corruptReads = true; let puts = 0;
    const objectStore = {
      async put(bytes) {
        puts++;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const key = `sha256/${sha256}`;
        objects.set(key, Buffer.from(bytes));
        return {schemaVersion: 1, kind: 'local-object', key, sha256, size: bytes.length};
      },
      async get(ref) { return corruptReads ? Buffer.from('corrupt') : Buffer.from(objects.get(ref.key)); },
    };
    await assert.rejects(publishRun({journal, identity: f.identity, objectStore}));
    assert.equal(await journal.readPublication({runId: f.identity.runId}), undefined);
    corruptReads = false;
    const published = await publishRun({journal, identity: f.identity, objectStore});
    const retry = await publishRun({journal, identity: f.identity, objectStore});
    assert.deepEqual(retry.manifest, published.manifest);
    assert.equal(puts, 2);
    corruptReads = true;
    await assert.rejects(publishRun({journal, identity: f.identity, objectStore}), {code: 'OBJECT_INTEGRITY_ERROR'});
    assert.equal(puts, 2);
    corruptReads = false;
    assert.equal(published.acceptedResultCount, 146);
    assert.match((await objectStore.get(published.manifest.report)).toString('utf8'), /<!doctype html>/);
    assert.equal((await journal.listPublications()).filter(row => row.runId === f.identity.runId).length, 1);
  });

  await t.test('terminal simulator failure stops the run while telemetry exceptions cannot determine recovery', async () => {
    const f = await fixture(); const journal = db.journal(); await f.initialize(journal);
    let dropped = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (command.input.ExpressionAttributeValues?.[':failure']) {
        dropped = true;
        throw new Error('injected lost simulator failure update response');
      }
      return response;
    });
    const message = 'simulator retry budget exhausted: ' + 'x'.repeat(1024);
    await assert.rejects(runTournament({journal: db.journal({client}), identity: f.identity,
      ownerId: 'failure-runtime', now: () => f.startedAt,
      runBattle: async () => { throw Object.assign(new Error(message), {code: 'EAGAIN', status: 503}); },
      onEvent() { throw new Error('missing log destination'); }}), /simulator retry budget exhausted/);
    const state = await journal.readRun({identity: f.identity});
    assert.equal(dropped, true);
    assert.equal(state.control.status, 'failed');
    assert.deepEqual(state.control.failure, {matchId: f.schedule[0].matchId, failedAt: f.startedAt,
      name: 'Error', code: 'EAGAIN', status: 503, message: message.slice(0, 512)});
    const events = [];
    const retry = await runTournament({journal, identity: f.identity, ownerId: 'retry-runtime',
      onEvent: event => events.push(event)});
    assert.equal(retry.status, 'failed');
    assert.deepEqual(events[0], {type: 'battle-failed', stage: 'groups', round: null, ...state.control.failure});
    assert.deepEqual(state.acceptedRecords, []);
    assert.equal(await journal.readPublication({runId: f.identity.runId}), undefined);
  });

  await t.test('ordinary runner cannot take ownership of an interrupted archive import', async () => {
    const f = await fixture(); const journal = db.journal();
    await journal.initialize({identity: f.identity, roster: f.roster, startedAt: f.startedAt,
      importSource: {schemaVersion: 1, sha256: 'a'.repeat(64)}});
    const ownership = await journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'explicit-importer'});
    await f.accept(journal, ownership);
    const before = await db.get(f.identity, 'CONTROL');
    let requests = 0;
    await assert.rejects(runTournament({journal, identity: f.identity, ownerId: 'ordinary-runner',
      runBattle: async () => { requests++; throw new Error('must not simulate imported evidence'); }}),
    {code: 'IMPORT_IN_PROGRESS'});
    assert.equal(requests, 0);
    assert.deepEqual(await db.get(f.identity, 'CONTROL'), before);
  });

  await t.test('simulator overload drains accepted writes and same-run restart finishes identical results', async () => {
    const f = await fixture(); const source = await sourceFor(f.identity.runId); const journal = db.journal();
    await f.initialize(journal);
    const byId = new Map(source.rawResults.map(record => [record.matchId, record]));
    let firstRequests = 0;
    const client = createSimulatorClient({baseUrl: 'http://simulator:3000', expectedSimulatorVersion: f.identity.simulatorVersion,
      sleepImpl: async () => {}, randomImpl: () => 0,
      async fetchImpl(_url, options) {
        if (++firstRequests > 3) return {status: 503};
        return {status: 200, json: async () => structuredClone(byId.get(JSON.parse(options.body).matchId))};
      }});
    await assert.rejects(runTournament({journal, identity: f.identity, ownerId: 'runtime-A',
      now: () => source.metadata.completedAt, simulatorClient: client}), {code: 'SIMULATOR_RETRIES_EXHAUSTED', retryable: true});
    const paused = await journal.readRun({identity: f.identity});
    assert.equal(paused.control.status, 'running');
    assert.equal(paused.acceptedRecords.length, 3);
    const accepted = new Set(paused.acceptedRecords.map(record => record.matchId));
    const resumedRequests = [];
    const env = {TOURNAMENT_STORAGE_BACKEND: 'dynamodb', DYNAMODB_TABLE_NAME: db.tableName,
      AWS_REGION: 'us-east-1', DYNAMODB_LOCAL_ENDPOINT: process.env.DYNAMODB_LOCAL_ENDPOINT,
      TOURNAMENT_RUN_ID: f.identity.runId, TOURNAMENT_MODE: f.identity.mode,
      TOURNAMENT_SEED: f.identity.tournamentSeed, RULES_VERSION: f.identity.rulesVersion,
      SIMULATOR_VERSION: f.identity.simulatorVersion, SIMULATOR_IMAGE: f.identity.simulatorImage,
      RUNNER_CONCURRENCY: String(f.identity.runnerConcurrency), SIMULATOR_BASE_URL: 'http://simulator:3000'};
    const journalFactory = () => ({journal, close() {}});
    assert.equal(await runCli({env, args: [], journalFactory, stdout() {}, stderr: assert.fail,
      selectTournamentRosterImpl() { throw new Error('roster must remain immutable'); },
      createSimulatorClientImpl: () => ({async runBattle(request) {
        resumedRequests.push(request.matchId);
        return structuredClone(byId.get(request.matchId));
      }}),
    }), 0);
    assert.equal(resumedRequests.some(matchId => accepted.has(matchId)), false);
    const completed = await journal.readRun({identity: f.identity});
    assert.deepEqual(new Map(completed.acceptedRecords.map(record => [record.matchId, record])), byId);
    assert.equal(await journal.readPublication({runId: f.identity.runId}), undefined);
    const objects = new Map();
    const objectStore = {
      async put(body) {
        const hash = createHash('sha256').update(body).digest('hex');
        const key = 'sha256/' + hash;
        objects.set(key, Buffer.from(body));
        return {schemaVersion: 1, kind: 'local-object', key, sha256: hash, size: body.length};
      },
      async get(ref) { return objects.get(ref.key); },
    };
    assert.equal(await runPublisherCli({env: {...env, DYNAMODB_LOCAL_OBJECT_ROOT: 'local-reports'}, args: [], journalFactory, stdout() {}, stderr: assert.fail,
      objectFactory: () => ({objectStore, close() {}}),
    }), 0);
    assert.equal((await journal.readPublishedRun({runId: f.identity.runId})).artifacts.uniqueResultCount, 146);
  });
});
