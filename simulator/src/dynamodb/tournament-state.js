'use strict';

const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {reconstructGroupStage} = require('../runner/group-recovery');
const {buildKnockoutPlanFromReconstruction} = require('../runner/knockout-recovery');
const {buildKnockoutBracket} = require('../runner/knockout-artifacts');
const {evaluateKnockoutSeries, generateKnockoutSeriesGame} = require('../tournament');
const {validateTournamentArtifacts} = require('../artifacts/loader');
const {RUN_IDENTITY_FIELDS} = require('../state/constants');
const {journalError, MAX_PAYLOAD_BYTES} = require('./contracts');

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(name => `${JSON.stringify(name)}:${stableStringify(value[name])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function sha256(value) { return createHash('sha256').update(value).digest('hex'); }
function resultsHash(records) {
  const hash = createHash('sha256');
  for (const record of records) hash.update(stableStringify(record)).update('\n');
  return hash.digest('hex');
}

function tournamentPlan(state, identity) {
  try {
  const reconstruction = reconstructGroupStage({...state,
    metadata: {...state.metadata, status: 'running', completedAt: null}, terminal: false}, identity);
  if (reconstruction.plan.missingGroupMatches.length > 0) {
    if (reconstruction.knockoutRecords.length) {
      throw journalError('CORRUPT_EVIDENCE', 'Knockout evidence precedes complete group stage');
    }
    return reconstruction.plan;
  }
  return buildKnockoutPlanFromReconstruction(reconstruction, identity);
  } catch (cause) {
    if (cause.code) throw cause;
    throw journalError('CORRUPT_EVIDENCE', 'Stored results conflict with the deterministic tournament schedule', cause);
  }
}

function bracketFromPlan(plan, updatedAt, completed = false) {
  const evaluations = new Map(plan.roundEvaluations.map(entry => [entry.round, entry.seriesEvaluations]));
  const states = plan.rounds.map(round => ({round,
    seriesStates: round.series.map((series, index) => ({series,
      games: plan.validatedKnockoutRecords.filter(record => record.matchId.startsWith(`${series.seriesId}-game-`))
        .map(record => ({...record, seriesId: series.seriesId,
          gameNumber: Number(record.matchId.split('-').at(-1))})),
      evaluation: evaluations.get(round.round)[index],
    })),
  }));
  return buildKnockoutBracket(plan, states, {enrichActiveRound: completed,
    status: completed ? 'completed' : 'running',
    champion: completed ? plan.champion : null, updatedAt});
}

function expectedKnockoutRequest(plan, matchId) {
  const match = /^(r\d+-series-\d{2})-game-(\d{2})$/.exec(matchId || '');
  if (!match) return undefined;
  const series = plan.rounds?.flatMap(round => round.series).find(entry => entry.seriesId === match[1]);
  return series ? generateKnockoutSeriesGame(series, Number(match[2]), plan.metadata.tournamentSeed) : undefined;
}

function projectKnockoutRound(plan) {
  const {metadata, round, finalStandings, rounds, roundEvaluations, validatedKnockoutRecords,
    nextGameRequests, schedulePosition, acceptedResultCount} = plan;
  return structuredClone({terminal: false, stage: 'knockout', metadata, round, finalStandings,
    rounds, roundEvaluations, validatedKnockoutRecords, nextGameRequests, schedulePosition, acceptedResultCount});
}

function planAfterKnockoutGame(plan, request, result) {
  const {seriesId, gameNumber} = request;
  const activeRound = plan.rounds.at(-1);
  const seriesIndex = activeRound.series.findIndex(series => series.seriesId === seriesId);
  const series = activeRound.series[seriesIndex];
  const earlierGames = plan.validatedKnockoutRecords
    .filter(record => record.matchId.startsWith(`${seriesId}-game-`))
    .map((record, index) => ({...record, seriesId, gameNumber: index + 1}));
  const tournamentSeed = plan.metadata.tournamentSeed;
  const evaluation = evaluateKnockoutSeries(series,
    [...earlierGames, {...result, seriesId, gameNumber}], tournamentSeed);
  const nextGameRequests = plan.nextGameRequests.flatMap(pending => {
    if (pending.seriesId !== seriesId) return [pending];
    if (evaluation.status === 'complete') return [];
    return [generateKnockoutSeriesGame(series, evaluation.nextGameNumber, tournamentSeed)];
  });
  const seriesEvaluations = [...plan.roundEvaluations.at(-1).seriesEvaluations];
  seriesEvaluations[seriesIndex] = evaluation;

  return {...plan, nextGameRequests,
    roundEvaluations: [...plan.roundEvaluations.slice(0, -1), {round: plan.round, seriesEvaluations}],
    validatedKnockoutRecords: [...plan.validatedKnockoutRecords, result],
    schedulePosition: plan.schedulePosition + 1,
    acceptedResultCount: plan.acceptedResultCount + 1};
}

function completionArtifacts(state, identity, completedAt, supplied) {
  const plan = tournamentPlan(state, identity);
  if (!plan.resultComplete) throw journalError('RUN_INCOMPLETE', 'Complete final-series evidence is required before sealing');
  let artifacts;
  if (supplied) {
    artifacts = structuredClone(supplied);
    if (artifacts.metadata.completedAt !== completedAt ||
        !RUN_IDENTITY_FIELDS.every(field => isDeepStrictEqual(artifacts.metadata[field], identity[field])) ||
        artifacts.metadata.startedAt !== state.metadata.startedAt ||
        !isDeepStrictEqual(artifacts.roster, state.roster) ||
        !isDeepStrictEqual(artifacts.rawResults, state.acceptedRecords)) {
      throw journalError('COMPLETION_CONFLICT', 'Supplied completion differs from immutable journal evidence');
    }
  } else {
    artifacts = {
      metadata: {...state.metadata, status: 'completed', completedAt},
      roster: state.roster, rawResults: state.acceptedRecords,
      checkpoint: {schemaVersion: 1, stage: 'complete', round: 'r2',
        schedulePosition: plan.schedulePosition, acceptedResultCount: state.acceptedRecords.length,
        updatedAt: completedAt},
      standings: {...plan.finalStandings, updatedAt: completedAt},
      bracket: bracketFromPlan(plan, completedAt, true), failures: [],
    };
  }
  const validated = validateTournamentArtifacts(artifacts, identity.runId);
  if (validated.duplicateMatchIdCount !== 0) {
    throw journalError('UNSUPPORTED_DUPLICATES', 'Database import requires unique raw accepted records');
  }
  const documents = Object.fromEntries(['metadata', 'roster', 'checkpoint', 'standings', 'bracket', 'failures']
    .map(name => [name, artifacts[name] ?? []]));
  for (const [name, value] of Object.entries(documents)) {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_PAYLOAD_BYTES) {
      throw journalError('JOURNAL_CAPACITY_EXCEEDED', `Completion artifact ${name} exceeds its bounded document budget`);
    }
  }
  return {documents, validated};
}

function describeCompletion(identity, state, documents) {
  const serialized = Object.fromEntries(Object.entries(documents).map(([name, value]) => [name, JSON.stringify(value)]));
  const descriptors = Object.fromEntries(Object.entries(serialized).map(([name, text]) => [name, {
    sha256: sha256(text), size: Buffer.byteLength(text, 'utf8'),
    chunks: Math.max(1, Math.ceil(text.length / 20000)),
  }]));
  const manifest = {schemaVersion: 1, runId: identity.runId,
    identity: Object.fromEntries(RUN_IDENTITY_FIELDS.map(field => [field, identity[field]])),
    completedAt: documents.metadata.completedAt, acceptedCount: state.acceptedRecords.length,
    rosterHash: state.roster.rosterHash, resultsHash: resultsHash(state.acceptedRecords), artifacts: descriptors};
  manifest.contentHash = sha256(stableStringify(manifest));
  return {manifest, serialized};
}

module.exports = {stableStringify, sha256, resultsHash, tournamentPlan,
  bracketFromPlan, expectedKnockoutRequest, projectKnockoutRound, planAfterKnockoutGame,
  completionArtifacts, describeCompletion};
