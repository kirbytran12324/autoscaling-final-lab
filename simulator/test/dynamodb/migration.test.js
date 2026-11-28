'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {mkdtemp, cp, rm, open, readFile, writeFile, appendFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {resolve, join} = require('node:path');
const {loadTournamentArtifacts} = require('../../src/report-loader');
const {identityFromMetadata} = require('../../src/artifacts/common');
const {LocalObjectStore} = require('../../src/dynamodb/local-objects');
const {createObjectStoreFromEnvironment} = require('../../src/dynamodb/object-store');
const {importCompletedRun, exportCompletedRun, loadCompletedSource, canonicalInput} = require('../../src/dynamodb/migration');

const stateRoot = resolve(__dirname, '../../../evidence/tournaments');
const runId = 'sample-32-002';
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'metronome-migration-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

test('local object references are immutable, bounded and checked on every read', async t => {
  const root = await temporary(t);
  const store = new LocalObjectStore({root});
  const body = Buffer.from('<html>preserved report</html>');
  const reference = await store.put(body);
  assert.deepEqual(await store.put(body), reference);
  assert.deepEqual(await store.get(reference), body);
  await assert.rejects(store.get({...reference, key: '../escape'}), {code: 'INVALID_OBJECT_REFERENCE'});
  await assert.rejects(new LocalObjectStore({root, maxBytes: 1}).put(body), RangeError);
  const corrupt = Buffer.from(body); corrupt[0] ^= 1;
  await writeFile(join(root, reference.key), corrupt);
  await assert.rejects(store.get(reference), {code: 'OBJECT_INTEGRITY_ERROR'});
  await assert.rejects(store.put(body), {code: 'OBJECT_INTEGRITY_ERROR'});
  assert.deepEqual(await readFile(join(root, reference.key)), corrupt);
});

test('report storage selection cannot fall through between local and cloud', () => {
  assert.equal(createObjectStoreFromEnvironment({}).objectStore, undefined);
  for (const environment of [
    {DYNAMODB_LOCAL_OBJECT_ROOT: 'objects'},
    {DYNAMODB_LOCAL_OBJECT_ROOT: 'objects', DYNAMODB_LOCAL_ENDPOINT: 'http://example.com'},
    {DYNAMODB_LOCAL_OBJECT_ROOT: 'objects', TOURNAMENT_REPORT_BUCKET: 'bucket'},
  ]) assert.throws(() => createObjectStoreFromEnvironment(environment));
});

test('local archive CLI rejects incomplete commands and nonlocal targets before any database client', async () => {
  const {parseArguments, runLocalArchiveCli} = require('../../../scripts/dynamodb/archive-local');
  assert.deepEqual(parseArguments(['import', '--state-root', 'source', '--run-id', runId]),
    {command: 'import', stateRoot: 'source', runId});
  assert.throws(() => parseArguments(['export', '--run-id', runId]));
  assert.throws(() => parseArguments(['import', '--state-root', 'source', '--run-id', runId, '--run-id', 'other']));
  await assert.rejects(runLocalArchiveCli(['import', '--state-root', 'source', '--run-id', runId],
    {DYNAMODB_LOCAL_ENDPOINT: 'https://dynamodb.us-east-1.amazonaws.com'}), /loopback/);
});

test('duplicate raw rows and corrupt completed sources are rejected before database initialization', async t => {
  const root = await temporary(t);
  await cp(join(stateRoot, 'runs', runId), join(root, 'runs', runId), {recursive: true});
  const resultsPath = join(root, 'runs', runId, 'results.jsonl');
  const first = (await readFile(resultsPath, 'utf8')).split('\n')[0];
  await appendFile(resultsPath, `${first}\n`);
  const journal = {initialize() { assert.fail('invalid source must never initialize'); }};
  await assert.rejects(importCompletedRun({journal, stateRoot: root, runId}), {code: 'UNSUPPORTED_DUPLICATES'});
  await writeFile(join(root, 'runs', runId, 'checkpoint.json'), '{}');
  await assert.rejects(importCompletedRun({journal, stateRoot: root, runId}));
});

test('an export retries after a partial write and concurrent retries keep the same evidence', async t => {
  const root = await temporary(t);
  const destinationRoot = join(root, 'export');
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  const journal = {async readPublishedRun() { return {manifest: {}, artifacts}; }};
  const options = {journal, runId, destinationRoot};
  const firstResult = `${JSON.stringify(artifacts.results[0])}\n`;
  const handle = await open(join(root, 'probe'), 'wx');
  const fileHandle = Object.getPrototypeOf(handle);
  const write = fileHandle.writeFile;
  await handle.close();

  let interrupted = false;
  t.mock.method(fileHandle, 'writeFile', async function (body, ...args) {
    if (!interrupted && typeof body === 'string' && body.startsWith(firstResult)) {
      interrupted = true;
      await write.call(this, body.slice(0, 32));
      throw new Error('Interrupted writing result bytes');
    }
    return write.call(this, body, ...args);
  });
  await assert.rejects(exportCompletedRun(options), /Interrupted writing result bytes/);
  const directory = join(destinationRoot, 'runs', runId);
  await assert.rejects(readFile(join(directory, 'results.jsonl')), {code: 'ENOENT'});
  await assert.rejects(readFile(join(directory, 'run-metadata.json')), {code: 'ENOENT'});
  const [left, right] = await Promise.all([exportCompletedRun(options), exportCompletedRun(options)]);
  assert.deepEqual(left, right);
  const restored = await loadTournamentArtifacts({stateRoot: destinationRoot, runId});
  assert.deepEqual(canonicalInput(restored), canonicalInput(artifacts));
});

test('completed fixture imports, resumes and exports through actual DynamoDB Local', {
  skip: process.env.DYNAMODB_LOCAL_ENDPOINT ? false : 'Set an explicit loopback DYNAMODB_LOCAL_ENDPOINT for integration checks',
  timeout: 180000,
}, async t => {
  const {localDatabase} = require('../../test-support/dynamodb');
  const db = await localDatabase(t);
  const journal = db.journal();
  const root = await temporary(t);
  const objectStore = new LocalObjectStore({root: join(root, 'objects')});
  const original = await loadCompletedSource({stateRoot, runId});
  let accepted = 0;
  const interrupted = new Proxy(journal, {get(target, name) {
    if (name === 'acceptResult') return async options => {
      const value = await target.acceptResult(options);
      if (++accepted === 3) throw new Error('injected interruption after accepted commit');
      return value;
    };
    const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
  }});
  await assert.rejects(importCompletedRun({journal: interrupted, stateRoot, runId, objectStore}), /injected interruption/);
  assert.deepEqual(await journal.listPublications(), []);
  const identity = identityFromMetadata(original.input.metadata);
  assert.equal((await journal.readRun({identity})).control.acceptedCount, 3);
  const imported = await importCompletedRun({journal: interrupted, stateRoot, runId, objectStore});
  assert.equal(imported.acceptedResultCount, 146);
  assert.equal(accepted, 146, 'resume must skip already verified source entries');
  const published = await journal.readPublishedRun({runId});
  assert.deepEqual(canonicalInput(published.artifacts), original.input);
  const retry = await importCompletedRun({journal, stateRoot, runId, objectStore});
  assert.deepEqual(retry.manifest, imported.manifest);
  assert.equal((await journal.listPublications()).length, 1);
  assert.equal((await journal.readRun({identity})).control.acceptedCount, 146);
  assert.deepEqual((await loadCompletedSource({stateRoot, runId})).files, original.files);
  const destinationRoot = join(root, 'exported');
  const exported = await exportCompletedRun({journal, runId, destinationRoot, objectStore});
  assert.equal(exported.acceptedResultCount, 146);
  assert.deepEqual(await exportCompletedRun({journal, runId, destinationRoot, objectStore}), exported);
  const roundTrip = await loadTournamentArtifacts({stateRoot: destinationRoot, runId});
  assert.deepEqual(canonicalInput(roundTrip), original.input);
  assert.deepEqual(await readFile(join(destinationRoot, 'runs', runId, 'report.html')), original.report);
  const {runLocalArchiveCli} = require('../../../scripts/dynamodb/archive-local');
  const environment = {DYNAMODB_LOCAL_ENDPOINT: process.env.DYNAMODB_LOCAL_ENDPOINT,
    DYNAMODB_TABLE_NAME: db.tableName, AWS_REGION: 'us-east-1',
    DYNAMODB_LOCAL_OBJECT_ROOT: objectStore.root};
  const cliImport = await runLocalArchiveCli(['import', '--state-root', stateRoot, '--run-id', runId], environment);
  assert.equal(cliImport.acceptedResultCount, 146);
  const cliExport = await runLocalArchiveCli(['export', '--destination-root', join(root, 'cli-export'), '--run-id', runId], environment);
  assert.equal(cliExport.acceptedResultCount, 146);
  // Existing source/evidence directories are never treated as exporter scratch.
  await assert.rejects(exportCompletedRun({journal, runId, destinationRoot: stateRoot, objectStore}), {code: 'EXPORT_CONFLICT'});
  await writeFile(join(destinationRoot, 'runs', runId, 'results.jsonl'), 'corrupt evidence\n');
  await assert.rejects(exportCompletedRun({journal, runId, destinationRoot, objectStore}), {code: 'EXPORT_CONFLICT'});
  assert.equal(await readFile(join(destinationRoot, 'runs', runId, 'results.jsonl'), 'utf8'), 'corrupt evidence\n');
});

test('archive import refuses an unrelated active database run with the same identity', {
  skip: process.env.DYNAMODB_LOCAL_ENDPOINT ? false : 'Set an explicit loopback DYNAMODB_LOCAL_ENDPOINT for integration checks',
  timeout: 30000,
}, async t => {
  const {localDatabase} = require('../../test-support/dynamodb');
  const db = await localDatabase(t);
  const source = await loadCompletedSource({stateRoot, runId});
  const identity = identityFromMetadata(source.input.metadata);
  const journal = db.journal();
  await journal.initialize({identity, roster: source.input.roster, startedAt: source.input.metadata.startedAt});
  const root = await temporary(t);
  const objectStore = new LocalObjectStore({root});
  await assert.rejects(importCompletedRun({journal, stateRoot, runId, objectStore}));
  const run = await journal.readRun({identity});
  assert.equal(run.control.acceptedCount, 0);
  assert.equal(run.control.epoch, 0);
  assert.deepEqual(await journal.listPublications(), []);
});
