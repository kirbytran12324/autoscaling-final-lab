'use strict';

const assert = require('node:assert/strict');
const {appendFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const test = require('node:test');
const {runFixtureImport} = require('../../src/import-aws-fixture-cli');
const {createJournalFromEnvironment} = require('../../src/dynamodb/runtime');
const {LocalObjectStore} = require('../../src/dynamodb/local-objects');
const {localDatabase} = require('../../test-support/dynamodb');

const REGION = 'ap-southeast-1';
const ACCOUNT = '123456789012';
const BUCKET = `metronome-lab-reports-${ACCOUNT}-${REGION}`;
const TABLE = 'metronome-lab-tournaments';
const REPORT_SHA256 = '0e7b96ebf8b0e10e089b10e4ad6fa9399887010c9d006d44ffe822b193a43652';
const RUN_ID = 'sample-32-002';
const SAMPLE = resolve(__dirname, '../../../evidence/tournaments/runs', RUN_ID);

function argumentsFor(fixtureDir, table = TABLE) {
  return ['--fixture-dir', fixtureDir, '--account', ACCOUNT, '--region', REGION,
    '--table', table, '--report-bucket', BUCKET];
}

async function fixtureCopy(t, {projected = false} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'metronome-test-aws-fixture-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const snapshot = projected ? join(root, '..snapshot') : root;
  await mkdir(snapshot, {recursive: true});
  for (const name of await readdir(SAMPLE)) {
    const text = await readFile(join(SAMPLE, name), 'utf8');
    // Tests reconstruct the canonical LF bytes even in a CRLF test checkout.
    await writeFile(join(snapshot, name), text.replaceAll('\r\n', '\n'));
    if (projected) await symlink(join('..snapshot', name), join(root, name));
  }
  return root;
}

const cannotConnect = () => assert.fail('AWS clients must not be created');
const offline = {createJournal: cannotConnect, createObjectStore: cannotConnect};

test('the AWS fixture command checks canonical bytes and reports the exact destination without AWS', async t => {
  const root = await fixtureCopy(t, {projected: process.platform !== 'win32'});
  assert.deepEqual(await runFixtureImport([...argumentsFor(root), '--check'], offline), {
    runId: RUN_ID, reportSha256: REPORT_SHA256, account: ACCOUNT, region: REGION,
    tableArn: `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE}`, reportBucket: BUCKET, checked: true,
  });
});

test('an unapproved destination, changed report or changed manifest fails before clients exist', async t => {
  const root = await fixtureCopy(t);
  const argv = argumentsFor(root);
  for (const [name, incorrectValue] of [['--account', '111111111111'], ['--table', 'not/an/arn'],
    ['--region', 'us-east-1'], ['--report-bucket', 'wrong-bucket']]) {
    const incorrect = [...argv];
    incorrect[incorrect.indexOf(name) + 1] = incorrectValue;
    await assert.rejects(runFixtureImport(incorrect, offline), /approved Singapore account/);
  }
  await assert.rejects(runFixtureImport([...argv, '--region', REGION], offline), /specified once/);
  await appendFile(join(root, 'report.html'), 'changed bytes');
  await assert.rejects(runFixtureImport(argv, offline), /checksum mismatch for report.html/);
  await appendFile(join(root, 'SHA256SUMS'), '\n');
  await assert.rejects(runFixtureImport(argv, offline), /checksum mismatch for SHA256SUMS/);
});

test('the account-bound journal uses a resource ARN and refuses a local endpoint', t => {
  const environment = {TOURNAMENT_STORAGE_BACKEND: 'dynamodb', AWS_REGION: REGION, DYNAMODB_TABLE_NAME: TABLE};
  const runtime = createJournalFromEnvironment(environment, {accountId: ACCOUNT});
  t.after(() => runtime.close());
  assert.equal(runtime.journal.tableName, `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE}`);
  assert.throws(() => createJournalFromEnvironment({...environment, DYNAMODB_LOCAL_ENDPOINT: 'http://127.0.0.1:8000'},
    {accountId: ACCOUNT}), /requires.*AWS endpoint/);
});

test('the AWS fixture command publishes immutable data twice through the local journal and report adapter', {
  skip: !process.env.DYNAMODB_LOCAL_ENDPOINT && 'Set an explicit loopback DYNAMODB_LOCAL_ENDPOINT', timeout: 120000,
}, async t => {
  const root = await fixtureCopy(t);
  const db = await localDatabase(t);
  const reportDirectory = await mkdtemp(join(tmpdir(), 'metronome-test-aws-report-'));
  t.after(() => rm(reportDirectory, {recursive: true, force: true}));
  const reportStore = new LocalObjectStore({root: reportDirectory});
  const journal = db.journal();
  let closed = 0;
  const adapters = {
    createJournal(environment, options) {
      assert.equal(environment.DYNAMODB_TABLE_NAME, db.tableName);
      assert.equal(environment.DYNAMODB_LOCAL_ENDPOINT, undefined);
      assert.deepEqual(options, {accountId: ACCOUNT});
      return {journal, close: () => { closed++; }};
    },
    createObjectStore(environment, options) {
      assert.equal(environment.TOURNAMENT_REPORT_BUCKET, BUCKET);
      assert.deepEqual(options, {expectedBucketOwner: ACCOUNT});
      return {objectStore: reportStore, close: () => { closed++; }};
    },
  };
  const argv = argumentsFor(root, db.tableName);
  const first = await runFixtureImport(argv, adapters);
  assert.equal(first.acceptedResultCount, 146);
  assert.equal(first.reportSha256, REPORT_SHA256);
  assert.deepEqual(await runFixtureImport(argv, adapters), first);
  assert.equal(closed, 4);
  const published = await journal.readPublishedRun({runId: RUN_ID});
  assert.equal(published.manifest.publicationHash, first.publicationHash);
  assert.deepEqual(await reportStore.get(published.manifest.report), await readFile(join(root, 'report.html')));
});
