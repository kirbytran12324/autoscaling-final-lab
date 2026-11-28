'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {calculateRosterHash} = require('../../src/state/contracts');
const {buildGroupStageRecoveryPlan} = require('../../src/runner/group-recovery');
const {HEADER_RESERVE_BYTES} = require('../../src/dynamodb/contracts');
const {localEndpoint, localDatabase, fixture, intercept, isAcceptance} = require('../../test-support/dynamodb');

test('local test endpoint cannot fall through to an AWS account', () => {
  assert.equal(localEndpoint('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/');
  assert.equal(localEndpoint('http://[::1]:8000/'), 'http://[::1]:8000/');
  for (const value of [undefined, '', 'https://dynamodb.us-east-1.amazonaws.com',
    'http://example.com', 'http://127.0.0.1.evil.test', 'http://user@localhost:8000',
    'http://localhost:8000/path', 'http://localhost:8000/?region=us-east-1']) {
    assert.throws(() => localEndpoint(value));
  }
});

test('DynamoDB Local group journal contract', {
  skip: process.env.DYNAMODB_LOCAL_ENDPOINT ? false : 'Set DYNAMODB_LOCAL_ENDPOINT to an explicit loopback DynamoDB Local service',
  timeout: 180000,
}, async t => {
  const db = await localDatabase(t);

  async function owned() {
    const f = await fixture();
    const journal = db.journal();
    await f.initialize(journal);
    const ownership = await journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'process-A'});
    return {f, journal, ownership};
  }

  await t.test('initialization is immutable and identical concurrent retries retain original timestamps', async () => {
    const f = await fixture();
    const journal = db.journal();
    await Promise.all([f.initialize(journal), f.initialize(journal)]);
    await journal.initialize({identity: f.identity, roster: f.roster, startedAt: '2026-11-06T00:00:00.000Z'});
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.metadata.startedAt, f.startedAt);
    assert.deepEqual(state.roster, f.roster);
    assert.deepEqual(state.acceptedRecords, []);
    assert.equal(state.control.acceptedCount, 0);
    assert.equal(state.control.acceptedBytes, 0);
    assert.equal(state.control.epoch, 0);
    assert.equal(state.terminal, false);
    for (const field of ['tournamentSeed', 'rulesVersion', 'simulatorVersion', 'simulatorImage', 'runnerConcurrency']) {
      const changed = {...f.identity, [field]: field === 'runnerConcurrency' ? 99 : 'changed'};
      await assert.rejects(journal.readRun({identity: changed}));
    }
    const changedRoster = structuredClone(f.roster);
    changedRoster.rosterSeed[0] ^= 1;
    changedRoster.rosterHash = calculateRosterHash(changedRoster);
    await assert.rejects(journal.initialize({identity: f.identity, roster: changedRoster, startedAt: f.startedAt}));
    assert.deepEqual((await journal.readRun({identity: f.identity})).roster, f.roster);
  });

  await t.test('invalid roster hash, pinned catalog mismatch and oversize identity are rejected before creating evidence', async () => {
    for (const mutation of [
      roster => { roster.rosterHash = '0'.repeat(64); },
      roster => { roster.entrants[0].speciesId = 'not-the-pinned-species'; roster.rosterHash = calculateRosterHash(roster); },
    ]) {
      const f = await fixture();
      mutation(f.roster);
      await assert.rejects(f.initialize(db.journal()));
      assert.equal(await db.get(f.identity, 'META'), undefined);
      assert.equal(await db.get(f.identity, 'CONTROL'), undefined);
    }
    const f = await fixture();
    f.identity.simulatorImage = 'x'.repeat(360 * 1024);
    await assert.rejects(f.initialize(db.journal()));
    assert.equal(await db.get(f.identity, 'META'), undefined);
  });

  await t.test('initialization validates and persists one snapshot despite caller mutation during its reads', async () => {
    const f = await fixture();
    const identity = structuredClone(f.identity);
    const roster = structuredClone(f.roster);
    let mutated = false;
    const client = intercept(db.client, async (command, send) => {
      if (!mutated && ['GetCommand', 'QueryCommand'].includes(command.constructor.name)) {
        mutated = true;
        identity.rulesVersion = 'changed-after-entry';
        roster.entrants[0].speciesId = 'changed-after-entry';
      }
      return send();
    });
    await db.journal({client}).initialize({identity, roster, startedAt: f.startedAt});
    assert.equal(mutated, true);
    const state = await db.journal().readRun({identity: f.identity});
    assert.equal(state.metadata.rulesVersion, f.identity.rulesVersion);
    assert.deepEqual(state.roster, f.roster);
  });

  await t.test('partial initialization and orphan match records are preserved and cannot be initialized over', async () => {
    for (const sk of ['META', 'ROSTER', 'CONTROL', 'MATCH#group-A-000001']) {
      const f = await fixture();
      const evidence = {pk: `RUN#${f.identity.runId}`, sk, schemaVersion: 1, payload: 'orphan-evidence'};
      await db.put(evidence);
      await assert.rejects(f.initialize(db.journal()));
      assert.deepEqual(await db.get(f.identity, sk), evidence);
      const otherKey = sk === 'META' ? 'ROSTER' : 'META';
      assert.equal(await db.get(f.identity, otherKey), undefined);
    }
  });

  await t.test('lost initialization response is resolved and an uncommitted initialization can be retried', async () => {
    for (const commit of [false, true]) {
      const f = await fixture();
      let dropped = false;
      const client = intercept(db.client, async (command, send) => {
        if (!dropped && command.constructor.name === 'TransactWriteCommand') {
          dropped = true;
          if (commit) await send();
          throw new Error('injected lost initialization response');
        }
        return send();
      });
      const journal = db.journal({client});
      if (commit) await f.initialize(journal);
      else await assert.rejects(f.initialize(journal), {code: 'PERSISTENCE_UNCERTAIN'});
      await f.initialize(db.journal());
      const state = await db.journal().readRun({identity: f.identity});
      assert.equal(state.metadata.startedAt, f.startedAt);
      assert.equal(state.control.acceptedCount, 0);
    }
  });

  await t.test('one owner wins a concurrent epoch claim and stale owners cannot accept, fail or checkpoint', async () => {
    const {f, journal, ownership} = await owned();
    const claims = await Promise.allSettled(['process-B', 'process-C'].map(ownerId =>
      journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId})));
    assert.equal(claims.filter(value => value.status === 'fulfilled').length, 1);
    const current = claims.find(value => value.status === 'fulfilled').value;
    assert.equal(current.epoch, 2);
    await assert.rejects(f.accept(journal, ownership), {code: 'OWNERSHIP_LOST'});
    await assert.rejects(journal.saveCheckpoint({identity: f.identity, ownership, checkpoint: f.checkpoint()}), {code: 'OWNERSHIP_LOST'});
    await f.accept(journal, current);
    await assert.rejects(f.accept(journal, ownership, 0, {protocolHash: 'f'.repeat(64)}), {code: 'OWNERSHIP_LOST'});
    assert.equal((await journal.readRun({identity: f.identity})).control.status, 'running');
  });

  await t.test('handover between a result read and its transaction fences the old owner', async () => {
    const {f, journal, ownership} = await owned();
    let handedOver = false;
    const client = intercept(db.client, async (command, send) => {
      if (isAcceptance(command) && !handedOver) {
        handedOver = true;
        await journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'process-B'});
      }
      return send();
    });
    await assert.rejects(f.accept(db.journal({client}), ownership), {code: 'OWNERSHIP_LOST'});
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.acceptedCount, 0);
    assert.deepEqual(state.acceptedRecords, []);
  });

  await t.test('group acceptance reuses the immutable schedule only within the current owner epoch', async () => {
    const {f, ownership} = await owned();
    const keys = [];
    const client = intercept(db.client, async (command, send) => {
      if (command.constructor.name === 'GetCommand') {
        assert.equal(command.input.ConsistentRead, true);
        keys.push(command.input.Key.sk);
      }
      return send();
    });
    const journal = db.journal({client});
    await f.accept(journal, ownership, 0);
    await f.accept(journal, ownership, 1);
    assert.deepEqual(keys.filter(key => key === 'META' || key === 'ROSTER'), ['META', 'ROSTER']);
    assert.equal(keys.filter(key => key === 'CONTROL').length, 2);

    const nextOwner = await db.journal().claimOwnership({
      identity: f.identity, expectedEpoch: ownership.epoch, ownerId: 'process-B',
    });
    keys.length = 0;
    await assert.rejects(f.accept(journal, ownership, 2), {code: 'OWNERSHIP_LOST'});
    assert.deepEqual(keys, ['CONTROL']);
    keys.length = 0;
    await f.accept(journal, nextOwner, 2);
    assert.deepEqual(keys.filter(key => key === 'META' || key === 'ROSTER'), ['META', 'ROSTER']);
  });

  await t.test('lost ownership response resolves the same epoch and never reclaims a later owner', async () => {
    const f = await fixture();
    const journal = db.journal();
    await f.initialize(journal);
    let dropped = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (!dropped && command.constructor.name === 'UpdateCommand') {
        dropped = true;
        throw new Error('injected lost ownership response');
      }
      return response;
    });
    const first = await db.journal({client}).claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'process-A'});
    assert.equal(first.epoch, 1);
    assert.deepEqual(await journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'process-A'}), first);
    await journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'process-B'});
    await assert.rejects(journal.claimOwnership({identity: f.identity, expectedEpoch: 0, ownerId: 'process-A'}), {code: 'OWNERSHIP_LOST'});
    assert.equal((await journal.readRun({identity: f.identity})).control.epoch, 2);
  });

  await t.test('scheduled participants, seeds, versions and group-only boundary are validated', async () => {
    const {f, journal, ownership} = await owned();
    for (const overrides of [
      {pokemon1: 'Pikachu'}, {seed: [0, 0, 0, 0]}, {simulatorVersion: 'wrong'},
      {matchId: 'r16-series-01-game-01'}, {protocolHash: 'bad'},
    ]) {
      await assert.rejects(f.accept(journal, ownership, 0, overrides));
    }
    const request = {...f.schedule[0], seed: [0, 0, 0, 0]};
    const result = {...f.results.get(request.matchId), seed: request.seed};
    await assert.rejects(journal.acceptGroupResult({identity: f.identity, ownership, request, result}));
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 0);
  });

  await t.test('acceptance validates, stores and returns the same snapshot when caller objects mutate mid-read', async () => {
    const {f, journal, ownership} = await owned();
    const input = {identity: structuredClone(f.identity), ownership: structuredClone(ownership),
      request: structuredClone(f.schedule[0]), result: structuredClone(f.results.get(f.schedule[0].matchId))};
    const expected = structuredClone(input.result);
    let mutated = false;
    const client = intercept(db.client, async (command, send) => {
      if (!mutated && command.constructor.name === 'GetCommand') {
        mutated = true;
        input.identity.simulatorVersion = 'changed-after-entry';
        input.ownership.epoch = 99;
        input.request.seed[0] ^= 1;
        input.result.turns = 0;
        input.result.servedBy = 'changed-after-entry';
      }
      return send();
    });
    const returned = await db.journal({client}).acceptGroupResult(input);
    assert.equal(mutated, true);
    assert.deepEqual(returned.record, expected);
    assert.deepEqual((await journal.readRun({identity: f.identity})).acceptedRecords, [expected]);
  });

  await t.test('identical simultaneous retries count once and preserve first operational observations', async () => {
    const {f, journal, ownership} = await owned();
    const returned = await Promise.all([
      f.accept(journal, ownership),
      f.accept(journal, ownership, 0, {servedBy: 'another-replica', durationMs: 1}),
    ]);
    assert.equal(returned.filter(value => value.disposition === 'accepted').length, 1);
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.acceptedCount, 1);
    assert.equal(state.acceptedRecords.length, 1);
    assert.deepEqual(returned[0].record, returned[1].record);
    assert.deepEqual(returned[0].record, state.acceptedRecords[0]);
    const retry = await f.accept(journal, ownership, 0, {servedBy: 'third-replica', durationMs: 123});
    assert.deepEqual(retry.record, state.acceptedRecords[0]);
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 1);
  });

  await t.test('concurrent different matches have unique contiguous sequences and recover acceptance order', async () => {
    const {f, journal, ownership} = await owned();
    await Promise.all([f.accept(journal, ownership, 2), f.accept(journal, ownership, 0), f.accept(journal, ownership, 1)]);
    const state = await db.journal({pageSize: 1}).readRun({identity: f.identity});
    assert.equal(state.control.acceptedCount, 3);
    const envelopes = await Promise.all([0, 1, 2].map(index => db.get(f.identity, `MATCH#${f.schedule[index].matchId}`)));
    assert.deepEqual(envelopes.map(item => item.sequence).sort(), [1, 2, 3]);
    const expected = envelopes.sort((a, b) => a.sequence - b.sequence).map(item => JSON.parse(item.payload));
    assert.deepEqual(state.acceptedRecords, expected);
  });

  await t.test('conflicting deterministic result preserves evidence and durably stops the run', async () => {
    const {f, journal, ownership} = await owned();
    const original = await f.accept(journal, ownership);
    await assert.rejects(f.accept(journal, ownership, 0, {protocolHash: 'f'.repeat(64)}), {code: 'DETERMINISM_CONFLICT'});
    const state = await journal.readRun({identity: f.identity});
    assert.deepEqual(state.acceptedRecords, [original.record]);
    assert.equal(state.control.acceptedCount, 1);
    assert.equal(state.control.status, 'failed');
    assert.equal(state.metadata.status, 'failed');
    assert.equal(state.terminal, true);
    await assert.rejects(f.accept(journal, ownership, 1));
    await assert.rejects(journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'process-B'}));
  });

  await t.test('lost committed acceptance response resolves success with no second count', async () => {
    const {f, journal, ownership} = await owned();
    let dropped = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (isAcceptance(command) && !dropped) {
        dropped = true;
        throw new Error('injected response loss after atomic commit');
      }
      return response;
    });
    const returned = await f.accept(db.journal({client}), ownership);
    assert.deepEqual(returned.record, f.results.get(f.schedule[0].matchId));
    await f.accept(journal, ownership);
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.acceptedCount, 1);
    assert.equal(state.acceptedRecords.length, 1);
  });

  await t.test('lost committed response after handover observes existing evidence without authorizing another write', async () => {
    const {f, journal, ownership} = await owned();
    let handedOver = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (isAcceptance(command) && !handedOver) {
        handedOver = true;
        await journal.claimOwnership({identity: f.identity, expectedEpoch: 1, ownerId: 'process-B'});
        throw new Error('injected lost acceptance response after ownership handover');
      }
      return response;
    });
    const returned = await f.accept(db.journal({client}), ownership);
    assert.deepEqual(returned.record, f.results.get(f.schedule[0].matchId));
    assert.equal(returned.disposition, 'existing');
    await assert.rejects(f.accept(journal, ownership, 1), {code: 'OWNERSHIP_LOST'});
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.epoch, 2);
    assert.equal(state.control.acceptedCount, 1);
  });

  await t.test('lost fenced conflict-stop response resolves durable terminal failure', async () => {
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership);
    let dropped = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (!dropped && command.constructor.name === 'UpdateCommand') {
        dropped = true;
        throw new Error('injected lost conflict-stop response');
      }
      return response;
    });
    await assert.rejects(f.accept(db.journal({client}), ownership, 0, {protocolHash: 'f'.repeat(64)}), {code: 'DETERMINISM_CONFLICT'});
    assert.equal(dropped, true);
    const state = await journal.readRun({identity: f.identity});
    assert.equal(state.control.status, 'failed');
    assert.equal(state.control.acceptedCount, 1);
    assert.equal(state.terminal, true);
    assert.deepEqual(state.acceptedRecords[0], f.results.get(f.schedule[0].matchId));
  });

  await t.test('failure before acceptance commit leaves missing work and explicit retry remains safe', async () => {
    const {f, journal, ownership} = await owned();
    let dropped = false;
    const client = intercept(db.client, async (command, send) => {
      if (isAcceptance(command) && !dropped) {
        dropped = true;
        throw new Error('injected transport failure before commit');
      }
      return send();
    });
    await assert.rejects(f.accept(db.journal({client}), ownership), {code: 'PERSISTENCE_UNCERTAIN'});
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 0);
    await f.accept(journal, ownership);
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 1);
  });

  await t.test('a late original request cannot overwrite or double-count a successful explicit retry', async () => {
    const {f, journal, ownership} = await owned();
    let releaseOriginal;
    const released = new Promise(resolve => { releaseOriginal = resolve; });
    let lateOutcome;
    let held = false;
    const client = intercept(db.client, async (command, send) => {
      if (isAcceptance(command) && !held) {
        held = true;
        // Preserve the original request in flight after the caller times out.
        // Its eventual database condition must still protect the retry's result.
        lateOutcome = released.then(send).then(
          () => ({committed: true}), error => ({committed: false, error}));
        throw new Error('injected timeout while original request remains in flight');
      }
      return send();
    });
    try {
      await assert.rejects(f.accept(db.journal({client}), ownership), {code: 'PERSISTENCE_UNCERTAIN'});
      const retry = await f.accept(journal, ownership, 0, {servedBy: 'retry-replica', durationMs: 1});
      releaseOriginal();
      const late = await lateOutcome;
      assert.equal(late.committed, false);
      assert.equal(late.error.name, 'TransactionCanceledException');
      const state = await journal.readRun({identity: f.identity});
      assert.equal(state.control.acceptedCount, 1);
      assert.deepEqual(state.acceptedRecords, [retry.record]);
      assert.equal(state.acceptedRecords[0].servedBy, 'retry-replica');
    } finally {
      releaseOriginal();
      if (lateOutcome) await lateOutcome;
    }
  });

  await t.test('unavailable reconciliation reports uncertainty; later retry reads committed evidence', async () => {
    const {f, journal, ownership} = await owned();
    let committed = false;
    const client = intercept(db.client, async (command, send) => {
      if (committed) throw new Error('injected reconciliation outage');
      const response = await send();
      if (isAcceptance(command)) {
        committed = true;
        throw new Error('injected lost response');
      }
      return response;
    });
    await assert.rejects(f.accept(db.journal({client}), ownership), {code: 'PERSISTENCE_UNCERTAIN'});
    await f.accept(journal, ownership);
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 1);
  });

  await t.test('stale and ahead progress hints cannot hide missing matches', async () => {
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership, 1);
    await journal.saveCheckpoint({identity: f.identity, ownership, checkpoint: f.checkpoint({schedulePosition: 112, acceptedResultCount: 112})});
    const ahead = await journal.readRun({identity: f.identity});
    const aheadPlan = buildGroupStageRecoveryPlan(ahead, f.identity);
    assert.equal(aheadPlan.schedulePosition, 0);
    assert.equal(aheadPlan.acceptedResultCount, 1);
    assert.equal(aheadPlan.missingGroupMatches.length, 111);
    await journal.saveCheckpoint({identity: f.identity, ownership, checkpoint: f.checkpoint()});
    const stale = await journal.readRun({identity: f.identity});
    assert.deepEqual(stale.acceptedRecords, ahead.acceptedRecords);
    assert.equal(buildGroupStageRecoveryPlan(stale, f.identity).acceptedResultCount, 1);
  });

  await t.test('checkpoint write snapshots the validated hint and owner before awaiting storage', async () => {
    const {f, journal, ownership} = await owned();
    const input = {identity: structuredClone(f.identity), ownership: structuredClone(ownership), checkpoint: f.checkpoint()};
    const expected = structuredClone(input.checkpoint);
    let mutated = false;
    const client = intercept(db.client, async (command, send) => {
      if (!mutated && command.constructor.name === 'GetCommand') {
        mutated = true;
        input.identity.rulesVersion = 'changed-after-entry';
        input.ownership.epoch = 99;
        input.checkpoint.schedulePosition = 112;
        input.checkpoint.acceptedResultCount = 112;
      }
      return send();
    });
    await db.journal({client}).saveCheckpoint(input);
    assert.equal(mutated, true);
    assert.deepEqual((await journal.readRun({identity: f.identity})).checkpointHint, expected);
  });

  await t.test('empty query page with continuation is consumed and a changing recovery snapshot is retried', async () => {
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership);
    await f.accept(journal, ownership, 1);
    let insertedEmptyPage = false;
    let snapshotChanged = false;
    const client = intercept(db.client, async (command, send) => {
      const response = await send();
      if (command.constructor.name === 'QueryCommand' && !insertedEmptyPage) {
        insertedEmptyPage = true;
        // Continue after a nonexistent sort key before every real item, so the
        // following real Query retains all headers and accepted evidence.
        return {Items: [], LastEvaluatedKey: {pk: `RUN#${f.identity.runId}`, sk: 'A'}};
      }
      if (command.constructor.name === 'QueryCommand' && response.Items?.some(item => item.sk.startsWith('MATCH#'))) {
        if (!snapshotChanged) {
          snapshotChanged = true;
          await f.accept(journal, ownership, 2);
          // A changing multi-page snapshot may look inconsistent. Its changed
          // control revision must trigger retry before corruption is diagnosed.
          return {...response, Items: response.Items.map(item =>
            item.sk.startsWith('MATCH#') ? {...item, sequence: 999} : item)};
        }
      }
      return response;
    });
    const state = await db.journal({client, pageSize: 1}).readRun({identity: f.identity});
    assert.equal(insertedEmptyPage, true);
    assert.equal(snapshotChanged, true);
    assert.equal(state.control.acceptedCount, 3);
    assert.equal(state.acceptedRecords.length, 3);
  });

  await t.test('all fixture group results recover without publishing completion or accepting knockout games', async () => {
    const {f, journal, ownership} = await owned();
    for (let index = 0; index < f.schedule.length; index++) await f.accept(journal, ownership, index);
    const state = await db.journal({pageSize: 7}).readRun({identity: f.identity});
    const plan = buildGroupStageRecoveryPlan(state, f.identity);
    assert.equal(plan.acceptedResultCount, 112);
    assert.equal(plan.schedulePosition, 112);
    assert.equal(plan.missingGroupMatches.length, 0);
    assert.equal(state.metadata.status, 'running');
    assert.equal(state.metadata.completedAt, null);
    assert.equal(state.terminal, false);
    const matchId = 'r16-series-01-game-01';
    await assert.rejects(journal.acceptGroupResult({identity: f.identity, ownership,
      request: {...f.schedule[0], matchId}, result: {...f.results.get(f.schedule[0].matchId), matchId}}));
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 112);
  });

  await t.test('corrupt payload, schema, key, sequence and count each fail closed without repair', async () => {
    for (const mutation of [
      item => { item.payload = '{invalid-json'; },
      item => { item.schemaVersion = 99; },
      item => { const result = JSON.parse(item.payload); result.matchId = 'group-D-999999'; item.payload = JSON.stringify(result); },
      item => { item.sequence = 99; },
      item => { const result = JSON.parse(item.payload); result.seed[0] ^= 1; item.payload = JSON.stringify(result); },
    ]) {
      const {f, journal, ownership} = await owned();
      await f.accept(journal, ownership);
      const item = await db.get(f.identity, `MATCH#${f.schedule[0].matchId}`);
      mutation(item);
      await db.put(item);
      await assert.rejects(journal.readRun({identity: f.identity}));
      assert.deepEqual(await db.get(f.identity, item.sk), item);
    }
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership);
    const control = await db.get(f.identity, 'CONTROL');
    control.acceptedCount = 2;
    await db.put(control);
    await assert.rejects(journal.readRun({identity: f.identity}));
    assert.equal((await db.get(f.identity, 'CONTROL')).acceptedCount, 2);
  });

  await t.test('recovery has an explicit byte bound and never returns truncated successful data', async () => {
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership);
    await assert.rejects(db.journal({maxReadBytes: 32}).readRun({identity: f.identity}));
    assert.equal((await journal.readRun({identity: f.identity})).control.acceptedCount, 1);
  });

  await t.test('capacity rejection leaves accepted evidence, count and byte charge intact and recoverable', async () => {
    const {f, journal, ownership} = await owned();
    const bounded = db.journal({maxReadBytes: HEADER_RESERVE_BYTES + 5000});
    const first = await f.accept(bounded, ownership, 0, {diagnosticPadding: 'x'.repeat(4096)});
    const before = await bounded.readRun({identity: f.identity});
    const envelope = await db.get(f.identity, `MATCH#${f.schedule[0].matchId}`);
    assert.equal(before.control.acceptedBytes, Buffer.byteLength(JSON.stringify(envelope), 'utf8'));
    await assert.rejects(f.accept(bounded, ownership, 1, {diagnosticPadding: 'y'.repeat(4096)}), {code: 'JOURNAL_CAPACITY_EXCEEDED'});
    assert.equal(await db.get(f.identity, `MATCH#${f.schedule[1].matchId}`), undefined);
    const after = await bounded.readRun({identity: f.identity});
    assert.deepEqual(after.control, before.control);
    assert.deepEqual(after.acceptedRecords, [first.record]);
    await bounded.saveCheckpoint({identity: f.identity, ownership, checkpoint: f.checkpoint()});
    assert.deepEqual((await journal.readRun({identity: f.identity})).acceptedRecords, [first.record]);
  });

  await t.test('concurrent near-capacity matches cannot commit beyond the recovery budget', async () => {
    const {f, journal, ownership} = await owned();
    const bounded = db.journal({maxReadBytes: HEADER_RESERVE_BYTES + 5000});
    const outcomes = await Promise.allSettled([
      f.accept(bounded, ownership, 0, {diagnosticPadding: 'x'.repeat(4096)}),
      f.accept(bounded, ownership, 1, {diagnosticPadding: 'y'.repeat(4096)}),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(outcome => outcome.status === 'rejected').reason.code, 'JOURNAL_CAPACITY_EXCEEDED');
    const state = await bounded.readRun({identity: f.identity});
    assert.equal(state.control.acceptedCount, 1);
    assert.ok(state.control.acceptedBytes <= 5000);
    const stored = await Promise.all([0, 1].map(index => db.get(f.identity, `MATCH#${f.schedule[index].matchId}`)));
    assert.equal(stored.filter(Boolean).length, 1);
    assert.equal(state.control.acceptedBytes, Buffer.byteLength(JSON.stringify(stored.find(Boolean)), 'utf8'));
    assert.deepEqual((await journal.readRun({identity: f.identity})).acceptedRecords, state.acceptedRecords);
  });

  await t.test('corrupt accepted-byte accounting fails recovery without rewriting evidence', async () => {
    const {f, journal, ownership} = await owned();
    await f.accept(journal, ownership);
    const control = await db.get(f.identity, 'CONTROL');
    control.acceptedBytes++;
    await db.put(control);
    await assert.rejects(journal.readRun({identity: f.identity}), {code: 'CORRUPT_EVIDENCE'});
    assert.deepEqual(await db.get(f.identity, 'CONTROL'), control);
    assert.equal(JSON.parse((await db.get(f.identity, `MATCH#${f.schedule[0].matchId}`)).payload).matchId, f.schedule[0].matchId);
  });
});
