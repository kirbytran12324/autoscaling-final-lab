'use strict';

const {isDeepStrictEqual} = require('node:util');
const {QueryCommand, TransactWriteCommand} = require('@aws-sdk/lib-dynamodb');
const {validateRunId, validateRunIdentity, validateRunMetadata, validateRunRoster,
  validateCheckpoint, requireIsoTimestamp} = require('../state/contracts');
const {RUN_IDENTITY_FIELDS} = require('../state/constants');
const {validateBattleResult} = require('../simulator-client');
const {validateBracket} = require('../artifacts/bracket');
const {validateFailureRecords} = require('../artifacts/failures');
const {validateTournamentArtifacts} = require('../artifacts/loader');
const {haveSameDeterministicResult} = require('../deterministic-result');
const {assertOwner, key, payloadItem, parsePayload, journalError, validateControl,
  validateFailureDiagnostic, GROUP_RESULT_LIMIT, RESULT_LIMIT, MAX_PAYLOAD_BYTES, HEADER_RESERVE_BYTES} = require('./contracts');
const {sha256, stableStringify, resultsHash, tournamentPlan, bracketFromPlan,
  expectedKnockoutRequest, planAfterKnockoutGame, completionArtifacts, describeCompletion} = require('./tournament-state');

const DOCUMENTS = ['metadata', 'roster', 'checkpoint', 'standings', 'bracket', 'failures'];

function fenced(ownership, status = 'running') {
  return {ConditionExpression: '#status = :status AND ownerId = :owner AND epoch = :epoch AND revision < :maximum',
    ExpressionAttributeNames: {'#status': 'status'},
    ExpressionAttributeValues: {':status': status, ':owner': ownership.ownerId,
      ':epoch': ownership.epoch, ':maximum': Number.MAX_SAFE_INTEGER}};
}
function contention(error) {
  return error.name === 'TransactionConflictException' ||
    error.name === 'TransactionCanceledException' && error.CancellationReasons?.some(
      reason => ['ConditionalCheckFailed', 'TransactionConflict'].includes(reason.Code));
}
function barrierProof(plan, state, round) {
  const index = plan.rounds.findIndex(entry => entry.round === round);
  if (index < 0) throw journalError('CORRUPT_EVIDENCE', 'Unknown barrier round');
  const prior = new Set(plan.rounds.slice(0, index).map(entry => entry.round));
  const knockoutRecords = plan.validatedKnockoutRecords.filter(record => prior.has(record.matchId.split('-')[0]));
  const count = plan.validatedGroupRecords.length + knockoutRecords.length;
  const atBarrier = {...plan, rounds: plan.rounds.slice(0, index + 1),
    roundEvaluations: plan.roundEvaluations.slice(0, index + 1),
    validatedKnockoutRecords: knockoutRecords};
  return {schemaVersion: 1, round, acceptedCount: count,
    resultsHash: resultsHash(state.acceptedRecords.slice(0, count)),
    standingsHash: sha256(stableStringify(plan.finalStandings)),
    bracketHash: sha256(stableStringify(bracketFromPlan(atBarrier, state.metadata.startedAt)))};
}
function validateReport(report) {
  if (report === undefined) return;
  if (!report || report.schemaVersion !== 1 || !['local-object', 's3'].includes(report.kind) ||
      !/^[0-9a-f]{64}$/.test(report.sha256 || '') || !Number.isSafeInteger(report.size) || report.size < 0 ||
      typeof report.key !== 'string' || report.key.length < 1 || report.key.length > 1024) {
    throw new TypeError('Invalid immutable report object reference');
  }
}
function publicationManifest(item, runId) {
  const manifest = parsePayload(item, runId, 'PUBLICATION');
  if (!manifest || manifest.schemaVersion !== 1 || manifest.runId !== runId ||
      !/^[0-9a-f]{64}$/.test(manifest.contentHash || '') ||
      !/^[0-9a-f]{64}$/.test(manifest.publicationHash || '')) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid publication manifest');
  }
  try {
    requireIsoTimestamp(manifest.completedAt, 'Publication completedAt');
    validateRunIdentity(manifest.identity);
    if (manifest.identity.runId !== runId) throw new Error('Publication identity differs');
    validateReport(manifest.report);
  } catch (cause) { throw journalError('CORRUPT_EVIDENCE', 'Invalid publication identity/report', cause); }
  const {publicationHash, ...body} = manifest;
  if (sha256(stableStringify(body)) !== publicationHash) {
    throw journalError('CORRUPT_EVIDENCE', 'Publication fingerprint differs');
  }
  const {report, contentHash, ...completionBody} = body;
  if (sha256(stableStringify(completionBody)) !== contentHash) {
    throw journalError('CORRUPT_EVIDENCE', 'Publication completion fingerprint differs');
  }
  return manifest;
}

// Invalid catalog candidates stay invisible and remain stored for diagnosis.
function catalogManifest(item) {
  try {
    if (item.pk !== 'PUBLICATIONS' || item.schemaVersion !== 1 || typeof item.payload !== 'string') return null;
    const manifest = JSON.parse(item.payload);
    validateRunId(manifest?.runId);
    if (item.sk !== `${manifest.completedAt}#${manifest.runId}`) return null;
    return publicationManifest(payloadItem(manifest.runId, 'PUBLICATION', manifest), manifest.runId);
  } catch { return null; }
}

function readCompletionManifest(item, identity, control) {
  const manifest = parsePayload(item, identity.runId, 'COMPLETION');
  const expectedIdentity = Object.fromEntries(RUN_IDENTITY_FIELDS.map(field => [field, identity[field]]));
  if (!manifest || manifest.schemaVersion !== 1 || manifest.runId !== identity.runId ||
      !isDeepStrictEqual(manifest.identity, expectedIdentity) || manifest.acceptedCount !== control.acceptedCount ||
      manifest.contentHash !== control.sealHash || manifest.completedAt !== control.sealingCompletedAt ||
      !isDeepStrictEqual(Object.keys(manifest.artifacts || {}).sort(), [...DOCUMENTS].sort())) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid immutable completion manifest');
  }
  return manifest;
}

function completionChunkKeys(manifest, name) {
  const descriptor = manifest.artifacts[name];
  if (!descriptor || !Number.isInteger(descriptor.chunks) || descriptor.chunks < 1 || descriptor.chunks > 18 ||
      !Number.isSafeInteger(descriptor.size) || descriptor.size < 0 || descriptor.size > MAX_PAYLOAD_BYTES ||
      !/^[0-9a-f]{64}$/.test(descriptor.sha256 || '')) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid completion chunk description');
  }
  return Array.from({length: descriptor.chunks}, (_, index) =>
    `ARTIFACT#${manifest.contentHash}#${name}#${String(index).padStart(4, '0')}`);
}

function decodeCompletionDocument(manifest, name, keys, items) {
  const text = keys.map(sk => {
    const chunk = parsePayload(items.get(sk), manifest.runId, sk);
    if (!chunk || typeof chunk.text !== 'string' || chunk.text.length > 20000) {
      throw journalError('CORRUPT_EVIDENCE', 'Invalid completion chunk');
    }
    return chunk.text;
  }).join('');
  const descriptor = manifest.artifacts[name];
  if (Buffer.byteLength(text, 'utf8') !== descriptor.size || sha256(text) !== descriptor.sha256) {
    throw journalError('CORRUPT_EVIDENCE', 'Completion chunk fingerprint differs');
  }
  try { return JSON.parse(text); }
  catch (cause) { throw journalError('CORRUPT_EVIDENCE', 'Malformed completed artifact', cause); }
}

function publishedCompletion({report, publicationHash, ...completion}) {
  return completion;
}

const completionMethods = {
  async failRun({identity, ownership, failure}) {
    identity = structuredClone(identity); ownership = structuredClone(ownership);
    failure = structuredClone(failure);
    if (failure !== undefined) validateFailureDiagnostic(failure);
    assertOwner((await this._header(identity)).control, ownership);
    await this._failControl(identity, ownership, failure);
  },
  _validateBarrierState(state, identity, items, plan) {
    const barriers = [...items].filter(([sk]) => sk.startsWith('BARRIER#'));
    if (state.control.stage === 'groups') {
      if (barriers.length || state.acceptedRecords.some(record => !record.matchId.startsWith('group-'))) {
        throw journalError('CORRUPT_EVIDENCE', 'Knockout evidence lacks a durable group barrier');
      }
      return;
    }
    if (plan.stage !== 'knockout') throw journalError('CORRUPT_EVIDENCE', 'Knockout barrier precedes complete groups');
    const activeIndex = plan.rounds.findIndex(round => round.round === state.control.round);
    if (activeIndex < 0 || !items.has(`BARRIER#${state.control.round}`) ||
        state.acceptedRecords.some(record => !record.matchId.startsWith('group-') &&
          plan.rounds.findIndex(round => round.round === record.matchId.split('-')[0]) > activeIndex)) {
      throw journalError('CORRUPT_EVIDENCE', 'Accepted work crosses an uncommitted round barrier');
    }
    for (const [sk, item] of barriers) {
      const proof = parsePayload(item, identity.runId, sk);
      const expected = barrierProof(plan, state, sk.slice('BARRIER#'.length));
      if (!isDeepStrictEqual(proof, expected)) throw journalError('CORRUPT_EVIDENCE', 'Durable round proof differs from accepted records');
    }
    for (const round of plan.rounds.slice(0, activeIndex + 1)) {
      if (!items.has(`BARRIER#${round.round}`)) throw journalError('CORRUPT_EVIDENCE', 'Missing prior durable barrier');
    }
  },

  async advanceBarrier({identity, ownership}) {
    identity = structuredClone(identity); ownership = structuredClone(ownership);
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const state = await this.readRun({identity});
      assertOwner(state.control, ownership);
      const plan = tournamentPlan(state, identity);
      if (plan.stage !== 'knockout') throw journalError('RUN_INCOMPLETE', 'Group stage is incomplete');
      if (state.control.stage === 'knockout' && state.control.round === plan.round) return plan;
      const proof = barrierProof(plan, state, plan.round);
      const condition = fenced(ownership);
      try {
        await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
          TableName: this.tableName, Key: key(identity.runId, 'CONTROL'), ...condition,
          ConditionExpression: `${condition.ConditionExpression} AND acceptedCount = :count`,
          UpdateExpression: 'SET stage = :stage, #round = :round ADD revision :one',
          ExpressionAttributeNames: {...condition.ExpressionAttributeNames, '#round': 'round'},
          ExpressionAttributeValues: {...condition.ExpressionAttributeValues, ':count': state.control.acceptedCount,
            ':stage': 'knockout', ':round': plan.round, ':one': 1},
        }}, {Put: {TableName: this.tableName,
          Item: payloadItem(identity.runId, `BARRIER#${plan.round}`, proof),
          ConditionExpression: 'attribute_not_exists(pk)'}}]}));
        this._rememberKnockoutRound(identity, {...state.control, stage: 'knockout', round: plan.round,
          revision: state.control.revision + 1}, plan);
        return plan;
      } catch (cause) {
        let observed;
        try { observed = await this.readRun({identity}); }
        catch (error) {
          if (['CORRUPT_EVIDENCE', 'IDENTITY_CONFLICT'].includes(error.code)) throw error;
          throw journalError('PERSISTENCE_UNCERTAIN', 'Round barrier outcome cannot be read', cause);
        }
        assertOwner(observed.control, ownership);
        if (observed.control.stage === 'knockout' && observed.control.round === plan.round) return tournamentPlan(observed, identity);
        if (!contention(cause)) throw journalError('PERSISTENCE_UNCERTAIN', 'Round barrier outcome is unresolved', cause);
        await this.sleep(5 * 2 ** attempt);
      }
    }
    throw journalError('CONTENTION_EXHAUSTED', 'Round barrier contention exceeded retry bound');
  },

  async acceptResult({identity, ownership, request, result}) {
    identity = structuredClone(identity); ownership = structuredClone(ownership);
    request = structuredClone(request); result = structuredClone(result);
    if (request?.matchId?.startsWith('group-')) return this.acceptGroupResult({identity, ownership, request, result});
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const cached = await this._readCachedKnockoutRound(identity, ownership);
      const state = cached ? undefined : await this.readRun({identity});
      const control = cached?.control ?? state.control;
      assertOwner(control, ownership);
      const plan = cached?.plan ?? tournamentPlan(state, identity);
      const expected = expectedKnockoutRequest(plan, request?.matchId);
      if (!expected || request.maxTurns !== undefined && request.maxTurns !== 100) {
        throw new TypeError('Knockout request is outside the deterministic schedule');
      }
      validateBattleResult(expected, result, identity.simulatorVersion);
      validateBattleResult(request, result, identity.simulatorVersion);
      const previous = plan.validatedKnockoutRecords.find(record => record.matchId === request.matchId);
      if (previous) {
        if (!haveSameDeterministicResult(previous, result)) {
          await this._failControl(identity, ownership);
          throw journalError('DETERMINISM_CONFLICT', 'Knockout result conflicts with accepted evidence');
        }
        return {record: previous, disposition: 'existing'};
      }
      if (!plan.nextGameRequests.some(entry => entry.matchId === request.matchId)) {
        throw new TypeError('Only the next game of an incomplete series may be accepted');
      }
      if (control.stage !== 'knockout' || control.round !== plan.round) {
        await this.advanceBarrier({identity, ownership});
        continue;
      }
      const item = payloadItem(identity.runId, `MATCH#${result.matchId}`, result,
        {sequence: control.acceptedCount + 1});
      const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
      const remaining = this.maxReadBytes - HEADER_RESERVE_BYTES - bytes;
      if (control.acceptedCount >= RESULT_LIMIT[identity.mode] || control.acceptedBytes > remaining) {
        throw journalError('JOURNAL_CAPACITY_EXCEEDED', 'Accepted result exceeds recovery capacity');
      }
      const nextPlan = planAfterKnockoutGame(plan, expected, result);
      const condition = fenced(ownership);
      try {
        await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
          TableName: this.tableName, Key: key(identity.runId, 'CONTROL'), ...condition,
          ConditionExpression: `${condition.ConditionExpression} AND acceptedCount = :count AND acceptedBytes <= :remaining AND #round = :round`,
          UpdateExpression: 'ADD acceptedCount :one, revision :one, acceptedBytes :bytes',
          ExpressionAttributeNames: {...condition.ExpressionAttributeNames, '#round': 'round'},
          ExpressionAttributeValues: {...condition.ExpressionAttributeValues,
            ':count': control.acceptedCount, ':remaining': remaining, ':round': plan.round,
            ':one': 1, ':bytes': bytes},
        }}, {Put: {TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)'}}]}));
        this._rememberKnockoutRound(identity, {...control, revision: control.revision + 1,
          acceptedCount: control.acceptedCount + 1, acceptedBytes: control.acceptedBytes + bytes}, nextPlan);
        return {record: result, disposition: 'accepted'};
      } catch (cause) {
        this.knockoutRound = undefined;
        let observedState;
        try { observedState = await this.readRun({identity}); }
        catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Knockout write outcome cannot be read', cause); }
        const observed = observedState.acceptedRecords.find(record => record.matchId === result.matchId);
        if (observed && haveSameDeterministicResult(observed, result)) return {record: observed, disposition: 'existing'};
        assertOwner(observedState.control, ownership);
        if (observed) {
          await this._failControl(identity, ownership);
          throw journalError('DETERMINISM_CONFLICT', 'Knockout result conflicts with accepted evidence');
        }
        if (!contention(cause)) throw journalError('PERSISTENCE_UNCERTAIN', 'Knockout write outcome is unresolved', cause);
        await this.sleep(5 * 2 ** attempt);
      }
    }
    throw journalError('CONTENTION_EXHAUSTED', 'Knockout write contention exceeded retry bound');
  },

  _decodeCompletion(state, identity, items) {
    try {
      const manifest = readCompletionManifest(items.get('COMPLETION'), identity, state.control);
      const documents = {};
      for (const name of DOCUMENTS) {
        documents[name] = decodeCompletionDocument(manifest, name, completionChunkKeys(manifest, name), items);
      }
      const expected = describeCompletion(identity, state, documents).manifest;
      if (!isDeepStrictEqual(expected, manifest)) throw journalError('CORRUPT_EVIDENCE', 'Completion fingerprint differs from journal evidence');
      const artifacts = validateTournamentArtifacts({...documents, rawResults: state.acceptedRecords}, identity.runId);
      return {manifest, artifacts};
    } catch (cause) {
      if (cause.code) throw cause;
      throw journalError('CORRUPT_EVIDENCE', 'Completed evidence failed canonical validation', cause);
    }
  },

  async finalize({identity, ownership, completedAt, artifacts}) {
    identity = structuredClone(identity); ownership = structuredClone(ownership); artifacts = structuredClone(artifacts);
    let state = await this.readRun({identity});
    if (state.control.status === 'failed') throw journalError('RUN_TERMINAL', 'Failed run cannot be completed');
    if (state.control.status === 'completed') {
      if (artifacts) {
        const supplied = completionArtifacts(state, identity, artifacts.metadata.completedAt, artifacts);
        if (describeCompletion(identity, state, supplied.documents).manifest.contentHash !== state.completion.contentHash) {
          throw journalError('COMPLETION_CONFLICT', 'Completed run differs from supplied artifacts');
        }
      }
      return {manifest: state.completion, artifacts: state.artifacts};
    }
    assertOwner(state.control, ownership, ['running', 'sealing']);
    completedAt = state.control.sealingCompletedAt || completedAt;
    requireIsoTimestamp(completedAt, 'Completion completedAt');
    const completion = completionArtifacts(state, identity, completedAt, artifacts);
    const {manifest, serialized} = describeCompletion(identity, state, completion.documents);
    if (state.control.status === 'running') {
      const condition = fenced(ownership);
      try {
        await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
          TableName: this.tableName, Key: key(identity.runId, 'CONTROL'), ...condition,
          ConditionExpression: `${condition.ConditionExpression} AND acceptedCount = :count`,
          UpdateExpression: 'SET #status = :sealing, sealHash = :hash, sealingCompletedAt = :at ADD revision :one',
          ExpressionAttributeValues: {...condition.ExpressionAttributeValues, ':count': state.control.acceptedCount,
            ':sealing': 'sealing', ':hash': manifest.contentHash, ':at': completedAt, ':one': 1},
        }}]}));
      } catch (cause) {
        let observed;
        try { observed = await this.readRun({identity}); }
        catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Completion seal cannot be read', cause); }
        assertOwner(observed.control, ownership, ['sealing', 'running']);
        if (observed.control.status !== 'sealing' || observed.control.sealHash !== manifest.contentHash) {
          throw journalError('PERSISTENCE_UNCERTAIN', 'Completion seal outcome is unresolved', cause);
        }
      }
    } else if (state.control.sealHash !== manifest.contentHash) {
      throw journalError('COMPLETION_CONFLICT', 'Finalization request differs from the frozen seal');
    }
    for (const [name, text] of Object.entries(serialized)) {
      for (let index = 0; index < manifest.artifacts[name].chunks; index++) {
        const sk = `ARTIFACT#${manifest.contentHash}#${name}#${String(index).padStart(4, '0')}`;
        const item = payloadItem(identity.runId, sk, {text: text.slice(index * 20000, (index + 1) * 20000)});
        await this._writeSealedItem(identity, ownership, manifest.contentHash, item);
      }
    }
    // Re-read every durable chunk and independently validate before the final
    // completed transition. A completion flag alone never validates evidence.
    state = await this.readRun({identity});
    const items = new Map((await this._items(identity)).map(item => [item.sk, item]));
    items.set('COMPLETION', payloadItem(identity.runId, 'COMPLETION', manifest));
    this._decodeCompletion(state, identity, items);
    const condition = fenced(ownership, 'sealing');
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
        TableName: this.tableName, Key: key(identity.runId, 'CONTROL'), ...condition,
        ConditionExpression: `${condition.ConditionExpression} AND sealHash = :hash`,
        UpdateExpression: 'SET #status = :completed ADD revision :one',
        ExpressionAttributeValues: {...condition.ExpressionAttributeValues,
          ':hash': manifest.contentHash, ':completed': 'completed', ':one': 1},
      }}, {Put: {TableName: this.tableName, Item: payloadItem(identity.runId, 'COMPLETION', manifest),
        ConditionExpression: 'attribute_not_exists(pk)'}}]}));
    } catch (cause) {
      let observed;
      try { observed = await this.readRun({identity}); }
      catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Completion commit cannot be read', cause); }
      if (observed.control.status !== 'completed' || observed.completion.contentHash !== manifest.contentHash) {
        assertOwner(observed.control, ownership, ['sealing']);
        throw journalError('PERSISTENCE_UNCERTAIN', 'Completion commit outcome is unresolved', cause);
      }
    }
    const completed = await this.readRun({identity});
    return {manifest: completed.completion, artifacts: completed.artifacts};
  },

  async _writeSealedItem(identity, ownership, sealHash, item) {
    const existing = await this._get(identity, item.sk);
    if (existing) {
      if (!isDeepStrictEqual(existing, item)) throw journalError('COMPLETION_CONFLICT', 'Prepared completion item differs');
      return;
    }
    const condition = fenced(ownership, 'sealing');
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
        TableName: this.tableName, Key: key(identity.runId, 'CONTROL'), ...condition,
        ConditionExpression: `${condition.ConditionExpression} AND sealHash = :hash`,
        UpdateExpression: 'ADD revision :one',
        ExpressionAttributeValues: {...condition.ExpressionAttributeValues, ':hash': sealHash, ':one': 1},
      }}, {Put: {TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)'}}]}));
    } catch (cause) {
      let header;
      let observed;
      try {
        header = await this._header(identity);
        observed = await this._get(identity, item.sk);
      } catch (error) {
        if (['CORRUPT_EVIDENCE', 'IDENTITY_CONFLICT'].includes(error.code)) throw error;
        throw journalError('PERSISTENCE_UNCERTAIN', 'Prepared completion outcome cannot be read', cause);
      }
      assertOwner(header.control, ownership, ['sealing']);
      if (!observed || !isDeepStrictEqual(observed, item)) {
        throw journalError('PERSISTENCE_UNCERTAIN', 'Prepared completion write is unresolved', cause);
      }
    }
  },

  async readPublication({runId}) {
    validateRunId(runId);
    const item = await this._get({runId}, 'PUBLICATION');
    return item ? publicationManifest(item, runId) : undefined;
  },

  async publish({identity, report}) {
    identity = structuredClone(identity); report = structuredClone(report);
    validateReport(report);
    const state = await this.readRun({identity});
    if (state.control.status !== 'completed') throw journalError('RUN_INCOMPLETE', 'Publication requires validated completed state');
    const body = {...state.completion, ...(report === undefined ? {} : {report})};
    const manifest = {...body, publicationHash: sha256(stableStringify(body))};
    const existing = await this.readPublication({runId: identity.runId});
    if (existing) {
      if (!isDeepStrictEqual(existing, manifest)) throw journalError('PUBLICATION_CONFLICT', 'Published manifest is immutable');
      return existing;
    }
    const catalog = {pk: 'PUBLICATIONS', sk: `${manifest.completedAt}#${identity.runId}`,
      schemaVersion: 1, payload: JSON.stringify(manifest)};
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [{Update: {
        TableName: this.tableName, Key: key(identity.runId, 'CONTROL'),
        ConditionExpression: '#status = :completed AND sealHash = :hash AND revision < :maximum',
        UpdateExpression: 'ADD revision :one', ExpressionAttributeNames: {'#status': 'status'},
        ExpressionAttributeValues: {':completed': 'completed', ':hash': manifest.contentHash,
          ':one': 1, ':maximum': Number.MAX_SAFE_INTEGER},
      }}, {Put: {TableName: this.tableName, Item: payloadItem(identity.runId, 'PUBLICATION', manifest),
        ConditionExpression: 'attribute_not_exists(pk)'}},
      {Put: {TableName: this.tableName, Item: catalog, ConditionExpression: 'attribute_not_exists(pk)'}}]}));
      return manifest;
    } catch (cause) {
      let observed;
      try { observed = await this.readPublication({runId: identity.runId}); }
      catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Publication outcome cannot be read', cause); }
      if (observed && isDeepStrictEqual(observed, manifest)) return observed;
      if (observed) throw journalError('PUBLICATION_CONFLICT', 'Published manifest differs');
      throw journalError('PERSISTENCE_UNCERTAIN', 'Publication outcome is unresolved', cause);
    }
  },

  async readPublishedRun({runId}) {
    const manifest = await this.readPublication({runId});
    if (!manifest) throw journalError('RUN_NOT_FOUND', 'Published run does not exist');
    const state = await this.readRun({identity: manifest.identity});
    if (state.control.status !== 'completed' || !isDeepStrictEqual(state.completion, publishedCompletion(manifest))) {
      throw journalError('CORRUPT_EVIDENCE', 'Publication conflicts with validated completion');
    }
    return {manifest, artifacts: state.artifacts};
  },

  async readPublishedSummary({runId}) {
    const manifest = await this.readPublication({runId});
    if (!manifest) throw journalError('RUN_NOT_FOUND', 'Published run does not exist');
    const {identity} = manifest;
    const [controlItem, completionItem] = await Promise.all([
      this._get(identity, 'CONTROL'), this._get(identity, 'COMPLETION'),
    ]);
    const control = validateControl(controlItem, identity);
    const completion = readCompletionManifest(completionItem, identity, control);
    if (control.status !== 'completed' || !isDeepStrictEqual(completion, publishedCompletion(manifest))) {
      throw journalError('CORRUPT_EVIDENCE', 'Publication conflicts with its completion seal');
    }

    // Sealing validated the full journal. Discovery verifies the same immutable
    // completion documents by key; a full archive read still validates MATCH rows.
    const keysByName = DOCUMENTS.map(name => [name, completionChunkKeys(completion, name)]);
    const items = new Map(await Promise.all(keysByName.flatMap(([, keys]) =>
      keys.map(async sk => [sk, await this._get(identity, sk)]))));
    const {metadata, roster, checkpoint, standings, bracket, failures} = Object.fromEntries(
      keysByName.map(([name, keys]) => [name, decodeCompletionDocument(completion, name, keys, items)]));
    try {
      validateRunMetadata(metadata, identity);
      validateRunRoster(roster, identity);
      validateCheckpoint(checkpoint);
      if (!Array.isArray(failures)) throw new TypeError('Failure records must be an array');
      validateFailureRecords(failures, runId);
      const knockoutRecords = new Map(bracket.rounds.flatMap(round => round.series.flatMap(series =>
        series.games.map(({gameNumber, ...record}) => [record.matchId, record]))));
      const usedIds = new Set();
      const {champion, finalGameCount} = validateBracket(bracket, metadata, standings, knockoutRecords, usedIds);
      if (metadata.status !== 'completed' || metadata.completedAt !== completion.completedAt ||
          Date.parse(metadata.completedAt) < Date.parse(metadata.startedAt) || roster.rosterHash !== completion.rosterHash ||
          checkpoint.stage !== 'complete' || checkpoint.round !== 'r2' ||
          checkpoint.acceptedResultCount !== completion.acceptedCount || checkpoint.schedulePosition !== finalGameCount ||
          GROUP_RESULT_LIMIT[identity.mode] + usedIds.size !== completion.acceptedCount) {
        throw new Error('Completed summary conflicts with the sealed evidence');
      }
      return {manifest, artifacts: {metadata, roster, failures, champion, uniqueResultCount: completion.acceptedCount,
        hasReport: manifest.report !== undefined}};
    } catch (cause) {
      throw journalError('CORRUPT_EVIDENCE', 'Sealed evidence failed summary validation', cause);
    }
  },

  async checkPublicationAccess() {
    const output = await this.client.send(new QueryCommand({TableName: this.tableName,
      KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: {':pk': 'PUBLICATIONS'},
      ProjectionExpression: '#sk', ExpressionAttributeNames: {'#sk': 'sk'},
      ConsistentRead: true, Limit: 1}));
    if (!Array.isArray(output.Items) || output.Items.length > 1) {
      throw journalError('CORRUPT_EVIDENCE', 'Publication access probe returned an invalid page');
    }
  },

  async listPublicationPage({after, limit}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid publication page limit');
    const pageLimit = Math.min(limit, this.pageSize);
    const output = await this.client.send(new QueryCommand({TableName: this.tableName,
      KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: {':pk': 'PUBLICATIONS'},
      ConsistentRead: true, ScanIndexForward: false, Limit: pageLimit,
      ...(after != null ? {ExclusiveStartKey: {pk: 'PUBLICATIONS', sk: after}} : {})}));
    if (!Array.isArray(output.Items) || output.Items.length > pageLimit) {
      throw journalError('CORRUPT_EVIDENCE', 'Invalid publication query page');
    }
    let bytes = 0;
    const publications = [];
    for (const item of output.Items) {
      bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (bytes > this.maxReadBytes) throw journalError('JOURNAL_CAPACITY_EXCEEDED', 'Publication page exceeds configured read bound');
      const manifest = catalogManifest(item);
      if (manifest) publications.push(manifest);
    }
    const key = output.LastEvaluatedKey;
    if (!key || Object.keys(key).length === 0) return {publications, nextKey: null};
    if (key.pk !== 'PUBLICATIONS' || typeof key.sk !== 'string' || !key.sk.length ||
        Buffer.byteLength(key.sk) > 1024 || (after != null && Buffer.compare(Buffer.from(key.sk), Buffer.from(after)) >= 0)) {
      throw journalError('CORRUPT_EVIDENCE', 'Invalid publication catalog continuation');
    }
    return {publications, nextKey: key.sk};
  },

  async listPublications() {
    const manifests = [];
    let continuation;
    let bytes = 0;
    const seen = new Set();
    do {
      const output = await this.client.send(new QueryCommand({TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: {':pk': 'PUBLICATIONS'},
        ConsistentRead: true, Limit: this.pageSize,
        ...(continuation ? {ExclusiveStartKey: continuation} : {})}));
      if (!Array.isArray(output.Items)) throw journalError('CORRUPT_EVIDENCE', 'Publication query omitted its items array');
      for (const item of output.Items) {
        bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
        if (bytes > this.maxReadBytes) throw journalError('JOURNAL_CAPACITY_EXCEEDED', 'Publication catalog exceeds configured read bound');
        const manifest = catalogManifest(item);
        if (manifest) manifests.push(manifest);
      }
      continuation = output.LastEvaluatedKey;
      if (continuation && Object.keys(continuation).length === 0) continuation = undefined;
      if (continuation) {
        const token = JSON.stringify(continuation);
        if (seen.has(token)) throw journalError('CORRUPT_EVIDENCE', 'Repeated catalog continuation');
        seen.add(token);
      }
    } while (continuation);
    return manifests.sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.runId.localeCompare(b.runId));
  },
};

module.exports = {completionMethods};
