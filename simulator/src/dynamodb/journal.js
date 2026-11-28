'use strict';

const {isDeepStrictEqual} = require('node:util');
const {GetCommand, QueryCommand, UpdateCommand, TransactWriteCommand} = require('@aws-sdk/lib-dynamodb');
const {
  validateRunIdentity, validateRunMetadata, validateRunRoster, validateCheckpoint,
} = require('../state/contracts');
const {RUN_IDENTITY_FIELDS} = require('../state/constants');
const {loadRosterSpecies} = require('../runner/roster');
const {validateBattleResult} = require('../simulator-client');
const {haveSameDeterministicResult} = require('../deterministic-result');
const {
  GROUP_RESULT_LIMIT, RESULT_LIMIT, HEADER_RESERVE_BYTES, journalError, key, payloadItem, parsePayload,
  validateControl, validateHeader, assertOwner, groupPlan, parseCheckpoint,
} = require('./contracts');
const {projectKnockoutRound, tournamentPlan} = require('./tournament-state');
const {completionMethods} = require('./completion');

// Ownership conditions belong on the same transaction action as the count
// update. A separate ownership read or ConditionCheck is not a write fence.
function ownerCondition(ownership) {
  return {
    ConditionExpression: '#status = :running AND ownerId = :owner AND epoch = :epoch',
    ExpressionAttributeNames: {'#status': 'status'},
    ExpressionAttributeValues: {':running': 'running', ':owner': ownership.ownerId,
      ':epoch': ownership.epoch},
  };
}

function isContention(error) {
  if (error.name === 'TransactionConflictException' ||
      error.name === 'ConditionalCheckFailedException') return true;
  if (error.name !== 'TransactionCanceledException') return false;
  return Array.isArray(error.CancellationReasons) && error.CancellationReasons.some(
    reason => ['ConditionalCheckFailed', 'TransactionConflict'].includes(reason.Code)
  );
}

class DynamoTournamentJournal {
  constructor({client, tableName, pageSize = 1000, maxAttempts = 5,
    maxReadBytes = 128 * 1024 * 1024,
    sleep = delay => new Promise(resolve => setTimeout(resolve, delay))}) {
    if (!client || typeof client.send !== 'function' ||
        typeof tableName !== 'string' || tableName.trim() === '') {
      throw new TypeError('A DocumentClient and explicit tableName are required');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000 ||
        !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10 ||
        !Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1 ||
        typeof sleep !== 'function') throw new TypeError('Invalid journal read/retry bounds');
    this.client = client;
    this.tableName = tableName;
    this.pageSize = pageSize;
    this.maxAttempts = maxAttempts;
    this.maxReadBytes = maxReadBytes;
    this.sleep = sleep;
  }

  async _get(identity, sk) {
    const output = await this.client.send(new GetCommand({
      TableName: this.tableName, Key: key(identity.runId, sk), ConsistentRead: true,
    }));
    return output.Item;
  }

  async _control(identity) {
    return validateControl(await this._get(identity, 'CONTROL'), identity);
  }

  async _header(identity) {
    validateRunIdentity(identity);
    return validateHeader(await Promise.all(['META', 'ROSTER', 'CONTROL'].map(
      sk => this._get(identity, sk)
    )), identity);
  }

  async _items(identity) {
    const items = [];
    let continuation;
    let bytes = 0;
    const seen = new Set();
    do {
      const output = await this.client.send(new QueryCommand({
        TableName: this.tableName, KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: {':pk': `RUN#${identity.runId}`},
        ConsistentRead: true, Limit: this.pageSize,
        ...(continuation ? {ExclusiveStartKey: continuation} : {}),
      }));
      if (!Array.isArray(output.Items)) {
        throw journalError('CORRUPT_EVIDENCE', 'Query omitted its items array');
      }
      for (const item of output.Items) {
        bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
        items.push(item);
        if (bytes > this.maxReadBytes || items.length > RESULT_LIMIT[identity.mode] + 256) {
          throw journalError('CORRUPT_EVIDENCE', 'Journal exceeds bounded recovery size');
        }
      }
      continuation = output.LastEvaluatedKey;
      if (continuation && Object.keys(continuation).length === 0) continuation = undefined;
      if (continuation) {
        const token = JSON.stringify(continuation);
        if (seen.has(token)) throw journalError('CORRUPT_EVIDENCE', 'Repeated query continuation');
        seen.add(token);
      }
    } while (continuation);
    return items;
  }

  async readRun({identity}) {
    identity = structuredClone(identity);
    validateRunIdentity(identity);
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const before = await this._get(identity, 'CONTROL');
      const items = await this._items(identity);
      const after = await this._get(identity, 'CONTROL');
      // Decide whether the read was stable before interpreting count, sequence
      // or missing headers: strong Query pages are not a transaction snapshot.
      if (!isDeepStrictEqual(before, after)) {
        await this.sleep(5 * (attempt + 1));
        continue;
      }
      if (!before && items.length === 0) throw journalError('RUN_NOT_FOUND', 'Run does not exist');
      const byKey = new Map();
      for (const item of items) {
        if (typeof item.sk !== 'string' || item.pk !== `RUN#${identity.runId}` || byKey.has(item.sk)) {
          throw journalError('CORRUPT_EVIDENCE', 'Invalid or duplicate journal key');
        }
        byKey.set(item.sk, item);
      }
      const header = validateHeader(['META', 'ROSTER', 'CONTROL'].map(sk => byKey.get(sk)), identity);
      if (!isDeepStrictEqual(header.control, after)) {
        throw journalError('CORRUPT_EVIDENCE', 'Control changed without a recovery revision');
      }
      const records = [];
      let acceptedBytes = 0;
      for (const [sk, item] of byKey) {
        if (['META', 'ROSTER', 'CONTROL', 'CHECKPOINT'].includes(sk)) continue;
        if (['COMPLETION', 'PUBLICATION'].includes(sk) ||
            sk.startsWith('ARTIFACT#') || sk.startsWith('BARRIER#')) {
          parsePayload(item, identity.runId, sk);
          continue;
        }
        if (!sk.startsWith('MATCH#')) throw journalError('CORRUPT_EVIDENCE', 'Unknown journal item');
        acceptedBytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
        records.push(this._record(item, identity));
      }
      records.sort((left, right) => left.sequence - right.sequence);
      if (records.length !== header.control.acceptedCount ||
          acceptedBytes !== header.control.acceptedBytes ||
          records.some((record, index) => record.sequence !== index + 1)) {
        throw journalError('CORRUPT_EVIDENCE', 'Accepted count or sequence conflicts with stored evidence');
      }
      const checkpointHint = parseCheckpoint(byKey.get('CHECKPOINT'), identity);
      const acceptedRecords = records.map(entry => entry.record);
      const state = {...header, acceptedRecords, checkpointHint};
      const plan = tournamentPlan(state, identity);
      this._validateBarrierState(state, identity, byKey, plan);
      const completed = header.control.status === 'completed'
        ? this._decodeCompletion(state, identity, byKey) : undefined;
      this._rememberKnockoutRound(identity, header.control, plan);
      return {...state,
        metadata: completed ? {...completed.artifacts.metadata,
          ...(header.metadata.importSource ? {importSource: header.metadata.importSource} : {})}
          : {...header.metadata, status: header.control.status === 'failed' ? 'failed' : 'running'},
        ...(completed ? {completion: completed.manifest, artifacts: completed.artifacts} : {}),
        terminal: ['failed', 'completed'].includes(header.control.status)};
    }
    throw journalError('CONTENTION_EXHAUSTED', 'Could not read a stable journal snapshot');
  }

  _rememberKnockoutRound(identity, control, plan) {
    // Rebuild from durable evidence after the last game so acceptance can
    // validate both earlier retries and the first game of the next round.
    if (control.status === 'running' && control.stage === 'knockout' &&
        plan.round === control.round && plan.nextGameRequests.length) {
      this.knockoutRound = {identity: structuredClone(identity), control: {...control}, plan: projectKnockoutRound(plan)};
    } else {
      this.knockoutRound = undefined;
    }
  }

  async _readCachedKnockoutRound(identity, ownership) {
    const cached = this.knockoutRound;
    if (!cached || !isDeepStrictEqual(cached.identity, identity)) return undefined;
    const control = await this._control(identity);
    if (control.status !== 'running') return undefined;
    assertOwner(control, ownership);
    const before = cached.control;
    // Checkpoint writes can advance revision without changing the accepted set.
    if (control.epoch !== before.epoch || control.ownerId !== before.ownerId ||
        control.stage !== before.stage || control.round !== before.round ||
        control.acceptedCount !== before.acceptedCount || control.acceptedBytes !== before.acceptedBytes ||
        control.revision < before.revision) {
      return undefined;
    }
    return {control, plan: cached.plan};
  }

  async planKnockoutWave({identity, ownership}) {
    const active = await this._readCachedKnockoutRound(identity, ownership);
    if (active?.plan.nextGameRequests.length) return structuredClone(active.plan);
    return undefined;
  }

  async initialize({identity, roster, startedAt, importSource}) {
    identity = structuredClone(identity);
    roster = structuredClone(roster);
    importSource = structuredClone(importSource);
    if (importSource !== undefined && (importSource?.schemaVersion !== 1 ||
        !/^[0-9a-f]{64}$/.test(importSource.sha256 || '') ||
        Object.keys(importSource).some(name => !['schemaVersion', 'sha256'].includes(name)))) {
      throw new TypeError('Invalid immutable import source identity');
    }
    if (this.maxReadBytes < HEADER_RESERVE_BYTES) {
      throw journalError('JOURNAL_CAPACITY_EXCEEDED', 'Recovery budget cannot reserve bounded initialization and checkpoint items');
    }
    validateRunIdentity(identity);
    validateRunRoster(roster, identity);
    loadRosterSpecies(roster, identity);
    const metadata = {schemaVersion: 1,
      ...Object.fromEntries(RUN_IDENTITY_FIELDS.map(field => [field, identity[field]])),
      status: 'running', startedAt, completedAt: null,
      ...(importSource === undefined ? {} : {importSource})};
    validateRunMetadata(metadata, identity);
    const initial = [payloadItem(identity.runId, 'META', metadata),
      payloadItem(identity.runId, 'ROSTER', roster),
      {...key(identity.runId, 'CONTROL'), schemaVersion: 1, status: 'running',
        ownerId: null, epoch: 0, revision: 0, acceptedCount: 0, acceptedBytes: 0,
        stage: 'groups', round: null}];
    const existing = await this._items(identity);
    if (existing.length > 0) return this._existingInitialization(identity, roster, importSource);
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: initial.map(Item => ({
        Put: {TableName: this.tableName, Item, ConditionExpression: 'attribute_not_exists(pk)'},
      }))}));
    } catch (cause) {
      try { return await this._existingInitialization(identity, roster, importSource); }
      catch (error) {
        if (['CORRUPT_EVIDENCE', 'IDENTITY_CONFLICT', 'ROSTER_CONFLICT', 'IMPORT_CONFLICT',
          'CONTENTION_EXHAUSTED'].includes(error.code)) throw error;
        throw journalError('PERSISTENCE_UNCERTAIN', 'Initialization response could not be resolved', cause);
      }
    }
    return this.readRun({identity});
  }

  async _existingInitialization(identity, roster, importSource) {
    const run = await this.readRun({identity});
    if (!isDeepStrictEqual(run.metadata.importSource, importSource)) {
      throw journalError('IMPORT_CONFLICT', 'Run belongs to a different initialization/import request');
    }
    if (!isDeepStrictEqual(run.roster, roster)) {
      throw journalError('ROSTER_CONFLICT', 'Immutable roster differs from initialization request');
    }
    return run;
  }

  async claimOwnership({identity, expectedEpoch, ownerId}) {
    identity = structuredClone(identity);
    if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0 ||
        expectedEpoch >= Number.MAX_SAFE_INTEGER ||
        typeof ownerId !== 'string' || ownerId.trim() === '' || ownerId.length > 128) {
      throw new TypeError('Ownership claim requires expectedEpoch and unique ownerId');
    }
    const {control} = await this._header(identity);
    const ownership = {ownerId, epoch: expectedEpoch + 1};
    if (!['running', 'sealing'].includes(control.status)) throw journalError('RUN_TERMINAL', 'Cannot claim a terminal run');
    if (control.epoch === ownership.epoch && control.ownerId === ownerId) return ownership;
    if (control.epoch !== expectedEpoch || control.ownerId === ownerId) {
      throw journalError('OWNERSHIP_LOST', 'Expected ownership epoch is no longer current');
    }
    try {
      await this.client.send(new UpdateCommand({TableName: this.tableName,
        Key: key(identity.runId, 'CONTROL'),
        UpdateExpression: 'SET ownerId = :owner, epoch = :next ADD revision :one',
        ConditionExpression: '#status IN (:running, :sealing) AND epoch = :expected AND revision < :maximum',
        ExpressionAttributeNames: {'#status': 'status'},
        ExpressionAttributeValues: {':owner': ownerId, ':next': ownership.epoch,
          ':one': 1, ':running': 'running', ':sealing': 'sealing', ':expected': expectedEpoch,
          ':maximum': Number.MAX_SAFE_INTEGER},
      }));
      return ownership;
    } catch (cause) {
      let observed;
      try { observed = await this._control(identity); }
      catch (error) { throw journalError('PERSISTENCE_UNCERTAIN', 'Ownership outcome cannot be read', cause); }
      if (['running', 'sealing'].includes(observed.status) && observed.epoch === ownership.epoch &&
          observed.ownerId === ownerId) return ownership;
      if (observed.epoch !== expectedEpoch) {
        throw journalError('OWNERSHIP_LOST', 'Ownership claim was superseded', cause);
      }
      throw journalError('PERSISTENCE_UNCERTAIN', 'Ownership outcome is unresolved', cause);
    }
  }

  _record(item, identity) {
    const record = parsePayload(item, identity.runId, item.sk);
    if (!record || item.sk !== `MATCH#${record.matchId}` ||
        !Number.isSafeInteger(item.sequence) || item.sequence < 1) {
      throw journalError('CORRUPT_EVIDENCE', 'Accepted record key or sequence is invalid');
    }
    return {sequence: item.sequence, record};
  }

  async _groupAcceptanceContext(identity, ownership) {
    const cached = this.groupSchedule;
    if (cached && isDeepStrictEqual(cached.identity, identity) &&
        isDeepStrictEqual(cached.ownership, ownership)) {
      const control = await this._control(identity);
      assertOwner(control, ownership);
      return {control, requests: cached.requests};
    }
    // The schedule uses immutable META and ROSTER. A new owner validates them
    // again, while every acceptance reads and conditionally writes CONTROL.
    const header = await this._header(identity);
    assertOwner(header.control, ownership);
    const requests = groupPlan(header, identity).scheduleByMatchId;
    this.groupSchedule = {identity, ownership, requests};
    return {control: header.control, requests};
  }

  _validateRequest(requests, identity, request, result) {
    const scheduled = requests.get(request?.matchId);
    if (!scheduled) throw new TypeError('Only scheduled group results are supported by this journal');
    if (request.maxTurns !== undefined && request.maxTurns !== 100 ||
        request.group !== undefined && request.group !== scheduled.group) {
      throw new TypeError('Request changes the frozen group rules');
    }
    validateBattleResult(scheduled, result, identity.simulatorVersion);
    // Compare the requested inputs as well as the response to the schedule.
    validateBattleResult(request, result, identity.simulatorVersion);
  }

  async _existingResult({identity, ownership, control, requests, item, request, result}) {
    const entry = this._record(item, identity);
    if (entry.sequence > control.acceptedCount) {
      throw journalError('CORRUPT_EVIDENCE', 'Accepted sequence exceeds journal count');
    }
    this._validateRequest(requests, identity, request, entry.record);
    if (!haveSameDeterministicResult(entry.record, result)) {
      await this._failControl(identity, ownership);
      throw journalError('DETERMINISM_CONFLICT', 'Deterministic result conflicts with accepted evidence');
    }
    return {record: entry.record, disposition: 'existing'};
  }

  async _failControl(identity, ownership, failure) {
    const condition = ownerCondition(ownership);
    const diagnostic = failure === undefined ? '' : ', #failure = :failure';
    try {
      await this.client.send(new UpdateCommand({TableName: this.tableName,
        Key: key(identity.runId, 'CONTROL'), ...condition,
        ConditionExpression: `${condition.ConditionExpression} AND revision < :maximum`,
        UpdateExpression: `SET #status = :failed${diagnostic} ADD revision :one`,
        ExpressionAttributeNames: {...condition.ExpressionAttributeNames,
          ...(diagnostic ? {'#failure': 'failure'} : {})},
        ExpressionAttributeValues: {...condition.ExpressionAttributeValues,
          ':failed': 'failed', ':one': 1, ':maximum': Number.MAX_SAFE_INTEGER,
          ...(diagnostic ? {':failure': failure} : {})},
      }));
    } catch (cause) {
      let observed;
      try { observed = await this._control(identity); }
      catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Failure update outcome cannot be read', cause); }
      if (observed.ownerId !== ownership.ownerId || observed.epoch !== ownership.epoch) {
        throw journalError('OWNERSHIP_LOST', 'Stale owner cannot fail the run', cause);
      }
      if (observed.status !== 'failed' || (diagnostic && !isDeepStrictEqual(observed.failure, failure))) {
        throw journalError('PERSISTENCE_UNCERTAIN', 'Failure update was not observed', cause);
      }
    }
  }

  async acceptGroupResult({identity, ownership, request, result}) {
    // Callers retain their objects while database calls yield. Freeze an exact
    // operation snapshot before serializing, validating or crossing an await.
    identity = structuredClone(identity);
    ownership = structuredClone(ownership);
    request = structuredClone(request);
    result = structuredClone(result);
    const item = payloadItem(identity.runId, `MATCH#${result?.matchId}`, result);
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const {control, requests} = await this._groupAcceptanceContext(identity, ownership);
      this._validateRequest(requests, identity, request, result);
      const existing = await this._get(identity, item.sk);
      if (existing) {
        // Its CONTROL read may precede a concurrent accepted write.
        const fresh = await this._control(identity);
        assertOwner(fresh, ownership);
        return this._existingResult({identity, ownership, control: fresh, requests, item: existing, request, result});
      }
      const condition = ownerCondition(ownership);
      const count = control.acceptedCount;
      if (count >= GROUP_RESULT_LIMIT[identity.mode]) throw journalError('CORRUPT_EVIDENCE', 'Group result bound exceeded');
      const acceptedItem = {...item, sequence: count + 1};
      const entryBytes = Buffer.byteLength(JSON.stringify(acceptedItem), 'utf8');
      const remaining = this.maxReadBytes - HEADER_RESERVE_BYTES - entryBytes;
      if (control.acceptedBytes > remaining) {
        throw journalError('JOURNAL_CAPACITY_EXCEEDED', 'Accepting this result would exceed the configured recovery byte budget');
      }
      try {
        await this.client.send(new TransactWriteCommand({TransactItems: [{
          Update: {TableName: this.tableName, Key: key(identity.runId, 'CONTROL'),
            ...condition,
            ConditionExpression: `${condition.ConditionExpression} AND acceptedCount = :count AND revision < :maximum AND acceptedBytes <= :remaining`,
            UpdateExpression: 'ADD acceptedCount :one, revision :one, acceptedBytes :bytes',
            ExpressionAttributeValues: {...condition.ExpressionAttributeValues,
              ':count': count, ':one': 1, ':maximum': Number.MAX_SAFE_INTEGER,
              ':remaining': remaining, ':bytes': entryBytes}},
        }, {Put: {TableName: this.tableName, Item: acceptedItem,
          ConditionExpression: 'attribute_not_exists(pk)'}}]}));
        return {record: structuredClone(result), disposition: 'accepted'};
      } catch (cause) {
        let fresh;
        let observed;
        try {
          fresh = await this._control(identity);
          observed = await this._get(identity, item.sk);
        } catch { throw journalError('PERSISTENCE_UNCERTAIN', 'Acceptance outcome cannot be read', cause); }
        if (observed) {
          // This is an observation of durable evidence, not a new authorized
          // write. It can resolve a lost response even after owner handover.
          if (fresh.acceptedCount < observed.sequence) fresh = await this._control(identity);
          return this._existingResult({identity, ownership, control: fresh, requests, item: observed, request, result});
        }
        assertOwner(fresh, ownership);
        if (!isContention(cause)) {
          throw journalError('PERSISTENCE_UNCERTAIN', 'Acceptance response is unresolved; retry identical inputs', cause);
        }
        await this.sleep(5 * 2 ** attempt);
      }
    }
    throw journalError('CONTENTION_EXHAUSTED', 'Accepted write contention exceeded retry bound');
  }

  async saveCheckpoint({identity, ownership, checkpoint}) {
    identity = structuredClone(identity);
    ownership = structuredClone(ownership);
    checkpoint = structuredClone(checkpoint);
    validateCheckpoint(checkpoint);
    const item = payloadItem(identity.runId, 'CHECKPOINT', checkpoint);
    const {control} = await this._header(identity);
    assertOwner(control, ownership);
    const condition = ownerCondition(ownership);
    try {
      await this.client.send(new TransactWriteCommand({TransactItems: [{
        Update: {TableName: this.tableName, Key: key(identity.runId, 'CONTROL'),
          ...condition, UpdateExpression: 'ADD revision :one',
          ConditionExpression: `${condition.ConditionExpression} AND revision < :maximum`,
          ExpressionAttributeValues: {...condition.ExpressionAttributeValues,
            ':one': 1, ':maximum': Number.MAX_SAFE_INTEGER}},
      }, {Put: {TableName: this.tableName, Item: item}}]}));
    } catch (cause) {
      let fresh;
      let observed;
      try {
        fresh = await this._header(identity);
        observed = await this._get(identity, 'CHECKPOINT');
      } catch (error) {
        if (['CORRUPT_EVIDENCE', 'IDENTITY_CONFLICT'].includes(error.code)) throw error;
        throw journalError('PERSISTENCE_UNCERTAIN', 'Checkpoint outcome cannot be read', cause);
      }
      assertOwner(fresh.control, ownership);
      if (observed && isDeepStrictEqual(parseCheckpoint(observed, identity), checkpoint)) return;
      throw journalError('PERSISTENCE_UNCERTAIN', 'Checkpoint outcome is unresolved', cause);
    }
  }
}

Object.assign(DynamoTournamentJournal.prototype, completionMethods);

module.exports = {DynamoTournamentJournal};
