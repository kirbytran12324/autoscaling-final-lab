'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createRequire} = require('node:module');
const {mkdtemp, rm, readFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {resolve, join} = require('node:path');
const {loadTournamentArtifacts} = require('../../simulator/src/report-loader');
const {identityFromMetadata} = require('../../simulator/src/artifacts/common');
const {calculateRosterHash} = require('../../simulator/src/state/contracts');
const {DynamoArtifactStore} = require('../src/dynamodb-artifact-store');
const {FilesystemArtifactStore, MATCH_SORTS} = require('../src/artifact-store');
const {createApp} = require('../src/app');
const {createArtifactBackend} = require('../src/server');
const {LocalObjectStore} = require('../../simulator/src/dynamodb/local-objects');
const {DynamoTournamentJournal} = require('../../simulator/src/dynamodb/journal');
const {key, payloadItem} = require('../../simulator/src/dynamodb/contracts');
const {describeCompletion, stableStringify, sha256} = require('../../simulator/src/dynamodb/tournament-state');
const {createFixtureRoot, removeFixtureRoot} = require('./helpers');

const stateRoot = resolve(__dirname, '../../evidence/tournaments');
const runId = 'sample-32-002';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'explorer-dynamodb-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}
async function filesystemStore(t) {
  const root = await createFixtureRoot();
  t.after(() => removeFixtureRoot(root));
  return new FilesystemArtifactStore({stateRoot: root});
}
function detailWithoutGeneratedAt(detail) {
  const copy = structuredClone(detail);
  delete copy.report.generatedAt;
  return copy;
}
async function invoke(store, url, method = 'GET') {
  let status; let headers; let body;
  const response = {headersSent: false,
    writeHead(value, values) { status = value; headers = values; this.headersSent = true; },
    end(value) { body = Buffer.from(value || ''); },
    destroy() { assert.fail('request unexpectedly destroyed'); }};
  await createApp({store, logger: {error() {}}})({url, method}, response);
  return {status, headers, body};
}
async function assertParity(left, right) {
  assert.deepEqual(await left.listRuns(), await right.listRuns());
  assert.deepEqual(detailWithoutGeneratedAt(await left.getRun(runId)), detailWithoutGeneratedAt(await right.getRun(runId)));
  assert.deepEqual(await left.getBracket(runId), await right.getBracket(runId));
  for (const group of ['', 'A', 'B', 'C', 'D']) {
    for (const query of ['', 'A']) {
      let cursor;
      do {
        const options = {group, query, limit: 2, cursor};
        const actual = await left.getStandings(runId, options);
        assert.deepEqual(actual, await right.getStandings(runId, options));
        cursor = actual.nextCursor;
      } while (cursor);
    }
  }
  const hostname = (await right.listMatches(runId, {limit: 1})).items[0].servedBy;
  for (const sort of MATCH_SORTS) for (const direction of ['asc', 'desc']) {
    for (const filters of [{}, {query: '  BLASTOISE  '}, {stage: 'Knockout', result: 'win'}, {hostname}, {query: 'no-match'}]) {
      let cursor;
      do {
        const options = {sort, direction, limit: 13, cursor, ...filters};
        const actual = await left.listMatches(runId, options);
        assert.deepEqual(actual, await right.listMatches(runId, options));
        cursor = actual.nextCursor;
      } while (cursor);
    }
  }
  const matchId = (await right.listMatches(runId, {limit: 1})).items[0].matchId;
  assert.deepEqual(await left.getMatch(runId, matchId), await right.getMatch(runId, matchId));
  assert.deepEqual(await left.getReplayContext(runId, matchId), await right.getReplayContext(runId, matchId));
  assert.deepEqual(await left.getReport(runId), await right.getReport(runId));
}

test('database projections preserve every filesystem filter, sort, total, cursor and report', async t => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const objectStore = new LocalObjectStore({root: await temporary(t)});
  const report = await objectStore.put(await readFile(join(stateRoot, 'runs', runId, 'report.html')));
  const manifest = {schemaVersion: 1, runId, publicationHash: 'fixture', report};
  let heavyweightLoads = 0;
  const journal = {
    async readPublication({runId: requested}) { return requested === runId ? manifest : undefined; },
    async readPublishedRun() { heavyweightLoads++; return {manifest, artifacts}; },
    async listPublications() { return [manifest]; },
  };
  const store = new DynamoArtifactStore({journal, objectStore});
  const filesystem = await filesystemStore(t);
  await assertParity(store, filesystem);
  for (const path of ['/api/runs', `/api/runs/${runId}/bracket`,
    `/api/runs/${runId}/standings?group=A&q=a&limit=2`,
    `/api/runs/${runId}/matches?q=blastoise&stage=Knockout&sort=turns&direction=desc&limit=2`,
    `/api/runs/${runId}/report`, `/api/runs/${runId}/matches?unknown=true`,
    `/api/runs/${runId}/matches?sort=unsupported`, `/api/runs/${runId}/standings?limit=101`]) {
    assert.deepEqual(await invoke(store, path), await invoke(filesystem, path));
  }
  assert.deepEqual(await invoke(store, `/api/runs/${runId}`, 'POST'),
    await invoke(filesystem, `/api/runs/${runId}`, 'POST'));
  assert.equal(heavyweightLoads, 1);
  const first = await store.listMatches(runId, {limit: 1, query: 'blastoise'});
  await assert.rejects(store.listMatches(runId, {limit: 1, query: 'snorlax', cursor: first.nextCursor}), {code: 'INVALID_CURSOR'});
  await assert.rejects(store.getRun('../unsafe'), {code: 'INVALID_RUN_ID'});
});

test('publication flags cannot bypass independent canonical validation or expose active data', async () => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  artifacts.checkpoint.acceptedResultCount--;
  const manifest = {schemaVersion: 1, runId};
  const store = new DynamoArtifactStore({journal: {
    async readPublication({runId: requested}) { return requested === runId ? manifest : undefined; },
    async readPublishedRun() { return {manifest, artifacts}; },
    async listPublications() { return [manifest]; },
  }});
  await assert.rejects(store.getRun(runId), {code: 'INVALID_RUN'});
  assert.deepEqual(await store.listRuns(), []);
  await assert.rejects(store.getRun('active-run'), {code: 'RUN_NOT_FOUND'});
});

test('discovery rejects a catalog entry that conflicts with the per-run publication', async () => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const manifest = {schemaVersion: 1, runId, publicationHash: 'per-run'};
  const store = new DynamoArtifactStore({journal: {
    async readPublication() { return manifest; },
    async readPublishedRun() { return {manifest, artifacts}; },
    async listPublications() { return [{...manifest, publicationHash: 'conflicting-catalog'}]; },
  }});
  await store.getRun(runId); // A cached summary cannot bypass the catalog check.
  assert.deepEqual(await store.listRuns(), []);
});

test('catalog follows one key page at a time and caches sealed summaries only briefly', async () => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const manifest = {schemaVersion: 1, runId, publicationHash: 'fixture'};
  const cursorKey = `${artifacts.metadata.completedAt}#${runId}`;
  let clock = 0;
  let reads = 0;
  const queries = [];
  const store = new DynamoArtifactStore({now: () => clock, journal: {
    async readPublication() { assert.fail('index should verify summaries via their single read'); },
    async readPublishedRun() { assert.fail('index should not open full evidence'); },
    async listPublications() { assert.fail('index should not load the entire catalog'); },
    async listPublicationPage(options) {
      queries.push(options);
      return options.after ? {publications: [], nextKey: null} : {publications: [manifest], nextKey: cursorKey};
    },
    async readPublishedSummary() { reads++; return {manifest, artifacts}; },
  }});

  const first = await store.listRunPage({limit: 1});
  assert.deepEqual(first.runs.map(run => run.runId), [runId]);
  assert.deepEqual(await store.listRunPage({limit: 1}), first);
  assert.equal(reads, 1);
  assert.deepEqual(await store.listRunPage({limit: 1, cursor: first.nextCursor}), {runs: [], nextCursor: null});
  assert.deepEqual(queries, [{after: null, limit: 1}, {after: null, limit: 1}, {after: cursorKey, limit: 1}]);
  clock = 30000;
  await store.listRunPage({limit: 1});
  assert.equal(reads, 2);
});

test('the DynamoDB catalog query bounds each page and advances past damaged rows', async () => {
  const key = {pk: 'PUBLICATIONS', sk: 'catalog-position'};
  const queries = [];
  const journal = new DynamoTournamentJournal({tableName: 'test', client: {async send(command) {
    queries.push(command.input);
    return {Items: [{...key, schemaVersion: 1, payload: '{}'}], LastEvaluatedKey: key};
  }}});
  assert.deepEqual(await journal.listPublicationPage({limit: 1}), {publications: [], nextKey: key.sk});
  await assert.rejects(journal.listPublicationPage({limit: 1, after: key.sk}), {code: 'CORRUPT_EVIDENCE'});
  assert.equal(queries[0].Limit, 1);
  assert.equal(queries[0].ScanIndexForward, false);
  assert.equal(queries[0].ConsistentRead, true);
  assert.deepEqual(queries[1].ExclusiveStartKey, key);
});

test('cold discovery validates sealed documents with keyed reads and skips damaged evidence', async t => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const identity = identityFromMetadata(artifacts.metadata);
  const names = ['metadata', 'roster', 'checkpoint', 'standings', 'bracket', 'failures'];
  const documents = Object.fromEntries(names.map(name => [name, artifacts[name]]));
  const {manifest: completion, serialized} = describeCompletion(identity,
    {roster: artifacts.roster, acceptedRecords: artifacts.results}, documents);
  const report = await readFile(join(stateRoot, 'runs', runId, 'report.html'));
  const reportRef = {schemaVersion: 1, kind: 's3', sha256: sha256(report), size: report.length,
    key: `artifacts/sha256/${sha256(report)}`};
  const body = {...completion, report: reportRef};
  const publication = {...body, publicationHash: sha256(stableStringify(body))};
  const items = new Map([
    ['CONTROL', {...key(runId, 'CONTROL'), schemaVersion: 1, status: 'completed', stage: 'knockout', round: 'r2',
      ownerId: 'runner-A', epoch: 1, revision: completion.acceptedCount + 10, acceptedBytes: 80000,
      acceptedCount: completion.acceptedCount, sealHash: completion.contentHash, sealingCompletedAt: completion.completedAt}],
    ['COMPLETION', payloadItem(runId, 'COMPLETION', completion)],
    ['PUBLICATION', payloadItem(runId, 'PUBLICATION', publication)],
  ]);
  for (const name of names) {
    for (let index = 0; index < completion.artifacts[name].chunks; index++) {
      const sk = `ARTIFACT#${completion.contentHash}#${name}#${String(index).padStart(4, '0')}`;
      items.set(sk, payloadItem(runId, sk, {text: serialized[name].slice(index * 20000, (index + 1) * 20000)}));
    }
  }
  const journal = new DynamoTournamentJournal({tableName: 'test', client: {async send(command) {
    assert.equal(command.input.ConsistentRead, true);
    if (command.constructor.name === 'QueryCommand') {
      assert.equal(command.input.ExpressionAttributeValues[':pk'], 'PUBLICATIONS');
      return {Items: [{pk: 'PUBLICATIONS', sk: `${completion.completedAt}#${runId}`,
        schemaVersion: 1, payload: JSON.stringify(publication)}]};
    }
    assert.equal(command.constructor.name, 'GetCommand');
    assert.equal(command.input.Key.pk, key(runId, '').pk);
    assert.ok(items.has(command.input.Key.sk));
    return {Item: items.get(command.input.Key.sk)};
  }}});
  const filesystem = await filesystemStore(t);
  assert.deepEqual(await new DynamoArtifactStore({journal}).listRuns(), await filesystem.listRuns());
  const bracketChunk = `ARTIFACT#${completion.contentHash}#bracket#0000`;
  items.set(bracketChunk, payloadItem(runId, bracketChunk, {text: '{}'}));
  assert.deepEqual(await new DynamoArtifactStore({journal}).listRuns(), []);
});

test('database store admits one heavyweight load, shares pending loads, and recovers after errors', async () => {
  const original = await loadTournamentArtifacts({stateRoot, runId});
  const manifests = new Map(['run-a', 'run-b'].map(id => [id, {schemaVersion: 1, runId: id}]));
  const calls = []; const release = [];
  let active = 0; let maximum = 0;
  const journal = {
    async readPublication({runId: id}) { return manifests.get(id); },
    async listPublications() { return [...manifests.values()]; },
    async readPublishedRun({runId: id}) {
      calls.push(id); maximum = Math.max(maximum, ++active);
      await new Promise(resolve => release.push(resolve)); active--;
      const artifacts = structuredClone(original);
      artifacts.metadata.runId = id; artifacts.roster.runId = id;
      artifacts.roster.rosterHash = calculateRosterHash(artifacts.roster);
      artifacts.standings.runId = id; artifacts.bracket.runId = id;
      return {manifest: manifests.get(id), artifacts};
    },
  };
  const store = new DynamoArtifactStore({journal});
  const first = store.loadCompletedRun('run-a'); await tick();
  const second = store.loadCompletedRun('run-b');
  const shared = store.loadCompletedRun('run-a'); await tick();
  assert.deepEqual(calls, ['run-a']);
  release.shift()();
  const [a, same] = await Promise.all([first, shared]);
  assert.equal(a, same); await tick();
  assert.deepEqual(calls, ['run-a', 'run-b']);
  release.shift()(); await second;
  assert.equal(maximum, 1); assert.equal(store.pendingLoads.size, 0);
  const unavailable = Object.assign(new Error('private transport details'), {code: 'ETIMEDOUT'});
  journal.readPublishedRun = async () => { throw unavailable; };
  await assert.rejects(store.getRun('run-a'), error => error.status === 500 && !error.message.includes('private'));
  assert.equal(store.pendingLoads.size, 0);
});

test('report reference mismatch fails closed and optional reports preserve 404', async () => {
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const manifest = {schemaVersion: 1, runId};
  const journal = {async readPublication() { return manifest; },
    async readPublishedRun() { return {manifest, artifacts}; }, async listPublications() { return [manifest]; }};
  const store = new DynamoArtifactStore({journal, objectStore: {async get() { return Buffer.from('tampered'); }}});
  await assert.rejects(store.getReport(runId), {code: 'REPORT_NOT_FOUND'});
  manifest.report = {schemaVersion: 1, kind: 'local-object', sha256: '0'.repeat(64), size: 8, key: 'sha256/' + '0'.repeat(64)};
  await assert.rejects(store.getReport(runId), {code: 'ARTIFACT_STORE_UNAVAILABLE'});
});

test('backend selection is explicit and ordinary explorer initialization creates no tournament', () => {
  const filesystem = createArtifactBackend({TOURNAMENT_STATE_ROOT: stateRoot});
  assert.ok(filesystem.store instanceof FilesystemArtifactStore); filesystem.close();
  assert.throws(() => createArtifactBackend({TOURNAMENT_STORAGE_BACKEND: 'unknown'}));
  assert.throws(() => createArtifactBackend({TOURNAMENT_STORAGE_BACKEND: 'dynamodb'}));
});

test('DynamoDB readiness delegates to the bounded publication access check', async t => {
  const runtime = createArtifactBackend({TOURNAMENT_STORAGE_BACKEND: 'dynamodb',
    DYNAMODB_TABLE_NAME: 'test-journal', AWS_REGION: 'us-east-1',
    DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:8000', DYNAMODB_LOCAL_OBJECT_ROOT: stateRoot});
  t.after(() => runtime.close());
  const check = t.mock.method(runtime.store.journal, 'checkPublicationAccess', async () => {});
  const list = t.mock.method(runtime.store.journal, 'listPublications', async () => {
    throw new Error('Readiness must not list the archive');
  });
  assert.equal(await runtime.readiness(), true);
  assert.equal(check.mock.callCount(), 1);
  assert.equal(list.mock.callCount(), 0);
});

test('DynamoDB Local published fixture has full filesystem explorer parity', {
  skip: process.env.DYNAMODB_LOCAL_ENDPOINT ? false : 'Set an explicit loopback DYNAMODB_LOCAL_ENDPOINT for integration checks',
  timeout: 180000,
}, async t => {
  const {localDatabase} = require('../../simulator/test-support/dynamodb');
  const {importCompletedRun} = require('../../simulator/src/dynamodb/migration');
  const db = await localDatabase(t);
  const objectRoot = await temporary(t);
  const objectStore = new LocalObjectStore({root: objectRoot});
  const store = new DynamoArtifactStore({journal: db.journal(), objectStore});
  assert.deepEqual(await store.listRuns(), []);
  await assert.rejects(store.getRun(runId), {code: 'RUN_NOT_FOUND'});
  await importCompletedRun({journal: db.journal(), stateRoot, runId, objectStore});
  await assertParity(store, await filesystemStore(t));
  const runtime = createArtifactBackend({TOURNAMENT_STORAGE_BACKEND: 'dynamodb',
    DYNAMODB_TABLE_NAME: db.tableName, AWS_REGION: 'us-east-1',
    DYNAMODB_LOCAL_ENDPOINT: process.env.DYNAMODB_LOCAL_ENDPOINT,
    DYNAMODB_LOCAL_OBJECT_ROOT: objectRoot});
  t.after(() => runtime.close());
  assert.equal(await runtime.readiness(), true);
  assert.deepEqual(await runtime.store.listRuns(), await store.listRuns());
  const invalidCatalogRow = {pk: 'PUBLICATIONS', sk: 'malformed-catalog-run',
    schemaVersion: 1, payload: '{malformed-json'};
  await db.put(invalidCatalogRow);
  const discovery = await invoke(store, '/api/runs');
  assert.equal(discovery.status, 200);
  assert.deepEqual(JSON.parse(discovery.body).runs.map(run => run.runId), [runId]);
  await assert.rejects(store.getRun('malformed-catalog-run'), {code: 'RUN_NOT_FOUND'});
  const requireDatabase = createRequire(require.resolve('../../simulator/package.json'));
  const {GetCommand} = requireDatabase('@aws-sdk/lib-dynamodb');
  const preserved = await db.client.send(new GetCommand({TableName: db.tableName,
    Key: {pk: invalidCatalogRow.pk, sk: invalidCatalogRow.sk}, ConsistentRead: true}));
  assert.deepEqual(preserved.Item, invalidCatalogRow);
  // A fresh API process independently rejects corrupted published evidence.
  const match = await db.get({runId}, 'MATCH#group-A-000001');
  const original = structuredClone(match);
  const record = JSON.parse(match.payload); record.seed[0] ^= 1;
  match.payload = JSON.stringify(record); await db.put(match);
  const fresh = new DynamoArtifactStore({journal: db.journal(), objectStore});
  await assert.rejects(fresh.getRun(runId), {code: 'INVALID_RUN'});
  assert.deepEqual(await fresh.listRuns(), []);
  await db.put(original);
  await fresh.getRun(runId);
  assert.deepEqual((await fresh.listRuns()).map(run => run.runId), [runId]);
});
