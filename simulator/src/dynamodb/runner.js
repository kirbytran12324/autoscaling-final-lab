'use strict';

const {randomUUID} = require('node:crypto');
const {selectTournamentRoster, shuffleRoster} = require('../tournament');
const {buildRunRoster} = require('../runner/roster');
const {buildGroupStandingsArtifact} = require('../runner/group-artifacts');
const {PROVISIONAL_CADENCE} = require('../runner/constants');
const sampleRoster = require('../../config/sample_roster.json');
const {tournamentPlan, bracketFromPlan} = require('./tournament-state');
const {journalError} = require('./contracts');
const {createAcceptanceQueue} = require('../runner/acceptance');
const {emitRunnerEvent} = require('../runner/events');
const {normalizeFailureError} = require('../runner/failures');
const {isRetryableSimulatorFailure} = require('../simulator-client');

// Observability cannot participate in acceptance/recovery correctness.
async function observe(handler, value) {
  if (handler) { try { await handler(value); } catch {} }
}

function createDynamoStages({journal, identity, ownership,
  simulatorClient, runBattle, selectRoster = mode => selectTournamentRoster(mode, sampleRoster),
  ownerId = `process-${randomUUID()}`, shouldStop = () => false,
  now = () => new Date().toISOString(), onEvent, onProgress, onSnapshot}) {
  identity = structuredClone(identity);
  ownership = structuredClone(ownership);
  let state;
  let initialized = false;
  let snapshot;
  let records;
  let persistedCheckpoint;
  const battle = runBattle || simulatorClient?.runBattle.bind(simulatorClient);

  function emitFailure(failure, stage, round) {
    emitRunnerEvent({onEvent}, {type: 'battle-failed', stage, round, ...failure});
  }

  async function planNextStage() {
    if (initialized) {
      const wave = await journal.planKnockoutWave?.({identity, ownership});
      if (wave && wave.acceptedResultCount === records.size) {
        state.control = {...state.control, stage: 'knockout', round: wave.round};
        return wave;
      }
    }
    try { state = await journal.readRun({identity}); }
    catch (error) {
      if (initialized || error.code !== 'RUN_NOT_FOUND') throw error;
      const prepared = await selectRoster(identity.mode);
      const {rosterSeed, shuffledRoster} = shuffleRoster(prepared, identity.tournamentSeed);
      state = await journal.initialize({identity, roster: buildRunRoster(identity, rosterSeed, shuffledRoster), startedAt: now()});
    }
    if (state.terminal) {
      if (state.control.failure) emitFailure(state.control.failure, state.control.stage, state.control.round);
      return {terminal: true, status: state.metadata.status,
        metadata: state.metadata, acceptedResultCount: state.acceptedRecords.length};
    }
    if (!initialized) {
      if (state.metadata.importSource) {
        throw journalError('IMPORT_IN_PROGRESS', 'An interrupted archive import must be resumed by the explicit importer');
      }
      ownership ||= await journal.claimOwnership({identity, expectedEpoch: state.control.epoch, ownerId});
      // A previous owner may have committed a result just before the handover.
      state = await journal.readRun({identity});
      if (typeof battle !== 'function') throw new TypeError('A simulator client is required');
      snapshot = {metadata: state.metadata, checkpoint: state.checkpointHint || null,
        standings: null, bracket: null};
      initialized = true;
    }
    records = new Map(state.acceptedRecords.map(record => [record.matchId, record]));
    persistedCheckpoint = state.checkpointHint;
    return tournamentPlan(state, identity);
  }

  async function publishProgress(plan, schedulePosition, force = false) {
    const count = records.size;
    const timestamp = now();
    const checkpoint = {schemaVersion: 1, stage: plan.stage,
      round: plan.stage === 'groups' ? null : plan.round,
      schedulePosition, acceptedResultCount: count, updatedAt: timestamp};
    const atCadence = count % PROVISIONAL_CADENCE[identity.mode] === 0;
    if ((force || atCadence) &&
        (persistedCheckpoint?.stage !== checkpoint.stage || persistedCheckpoint.round !== checkpoint.round ||
         persistedCheckpoint.schedulePosition !== schedulePosition || persistedCheckpoint.acceptedResultCount !== count)) {
      await journal.saveCheckpoint({identity, ownership, checkpoint});
      persistedCheckpoint = checkpoint;
    }
    snapshot = {...snapshot, metadata: {...state.metadata, status: 'running'}, checkpoint};
    if (plan.stage === 'groups' && (force || atCadence)) {
      snapshot.standings = buildGroupStandingsArtifact(plan, records,
        count === plan.groupSchedule.length ? 'final' : 'provisional', timestamp);
    }
    if (plan.stage === 'knockout' && force) {
      snapshot.standings = plan.finalStandings;
      snapshot.bracket = bracketFromPlan(plan, timestamp, !!plan.resultComplete);
    }
    await observe(onSnapshot, snapshot);
    await observe(onProgress, {stage: plan.stage, ...(plan.round ? {round: plan.round} : {}),
      acceptedResultCount: count, schedulePosition});
  }

  async function execute(plan) {
    let schedulePosition = plan.schedulePosition;
    if (plan.resultComplete || state.control.status === 'sealing') {
      if (state.control.status !== 'sealing') await publishProgress(plan, schedulePosition, true);
      const completed = await journal.finalize({identity, ownership, completedAt: now()});
      snapshot = {metadata: completed.artifacts.metadata, checkpoint: completed.artifacts.checkpoint,
        standings: completed.artifacts.standings, bracket: completed.artifacts.bracket};
      await observe(onSnapshot, snapshot);
      return {terminal: true, status: 'completed', metadata: snapshot.metadata,
        acceptedResultCount: completed.artifacts.uniqueResultCount};
    }
    if (plan.stage === 'knockout' && (state.control.stage !== 'knockout' || state.control.round !== plan.round)) {
      await journal.advanceBarrier({identity, ownership});
      await publishProgress(plan, schedulePosition, true);
      return;
    }
    const requests = plan.stage === 'groups' ? plan.missingGroupMatches : plan.nextGameRequests;
    let next = 0;
    let stopped = false;
    let requestFailure;
    let storageFailure;
    const queue = createAcceptanceQueue({
      async accept(request, result) {
        if (storageFailure) throw storageFailure;
        const accepted = await journal.acceptResult({identity, ownership, request, result});
        const newMatch = !records.has(accepted.record.matchId);
        records.set(accepted.record.matchId, accepted.record);
        if (plan.stage === 'groups') {
          while (schedulePosition < plan.groupSchedule.length &&
              records.has(plan.groupSchedule[schedulePosition].matchId)) schedulePosition++;
        } else if (newMatch) {
          schedulePosition++;
        }
        await publishProgress(plan, schedulePosition);
        emitRunnerEvent({onEvent}, {type: 'battle-accepted', stage: plan.stage,
          matchId: accepted.record.matchId, acceptedResultCount: records.size});
      },
      onError(_request, error) {
        storageFailure ||= error;
        stopped = true;
      },
    });
    const workers = Array.from({length: Math.min(identity.runnerConcurrency, requests.length)}, async () => {
      while (!stopped && !shouldStop()) {
        const request = requests[next++];
        if (!request) return;
        let result;
        try { result = await battle(request); }
        catch (error) {
          if (!requestFailure || (isRetryableSimulatorFailure(requestFailure.error) && !isRetryableSimulatorFailure(error))) {
            requestFailure = {request, error};
          }
          stopped = true;
          return;
        }
        try { await queue.enqueue(request, result); } catch { return; }
      }
    });
    await Promise.all(workers);
    await queue.drain();
    if (storageFailure) throw storageFailure;
    if (requestFailure) {
      const {request, error} = requestFailure;
      if (isRetryableSimulatorFailure(error)) {
        emitRunnerEvent({onEvent}, {type: 'battle-interrupted', stage: plan.stage, round: plan.round ?? null,
          matchId: request.matchId, acceptedResultCount: records.size});
        throw error;
      }
      const {name, code, status, message} = normalizeFailureError(error);
      const failure = {matchId: request.matchId, failedAt: now(),
        name: String(name).slice(0, 128), code: code?.slice(0, 128) ?? null,
        status: status >= 100 && status <= 599 ? status : null,
        message: String(message).slice(0, 512)};
      await journal.failRun({identity, ownership, failure});
      emitFailure(failure, plan.stage, plan.round ?? null);
      throw error;
    }
    await publishProgress(plan, schedulePosition, true);
  }

  return {plan: planNextStage, execute};
}

module.exports = {createDynamoStages};
