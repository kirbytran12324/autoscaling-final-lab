'use strict';

const {createHash} = require('node:crypto');
const {mkdir, mkdtemp, readFile, rm, stat, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {parseArgs} = require('node:util');
const {importCompletedRun, loadCompletedSource} = require('./dynamodb/migration');
const {createJournalFromEnvironment} = require('./dynamodb/runtime');
const {createS3ObjectStoreFromEnvironment} = require('./dynamodb/s3-objects');

const RUN_ID = 'sample-32-002';
const REGION = 'ap-southeast-1';
const MANIFEST_SHA256 = 'f9a5f9fb8082db47a9410de41d0d0d50db1ce61ebb07050efdb3216432e4adc8';
const MAX_FIXTURE_FILE_BYTES = 256 * 1024;
const USAGE = 'node src/import-aws-fixture-cli.js --fixture-dir <directory> --account <id> ' +
  '--region ap-southeast-1 --table <name> --report-bucket <name> [--check]\n';

function parseConfiguration(argv) {
  const {values, tokens} = parseArgs({args: argv, tokens: true, options: {
    'fixture-dir': {type: 'string'}, account: {type: 'string'}, region: {type: 'string'},
    table: {type: 'string'}, 'report-bucket': {type: 'string'}, check: {type: 'boolean'},
  }});
  if (tokens.length !== new Set(tokens.map(token => token.name)).size) {
    throw new Error('Each argument must be specified once');
  }
  const {account, region, table, 'fixture-dir': fixtureDir, 'report-bucket': reportBucket, check} = values;
  if (!fixtureDir?.trim() || !/^[0-9]{12}$/.test(account || '') || region !== REGION ||
      !/^[A-Za-z0-9_.-]{3,255}$/.test(table || '') || reportBucket !== `metronome-lab-reports-${account}-${region}`) {
    throw new Error('Specify a fixture directory and the approved Singapore account, journal and report bucket');
  }
  return {fixtureDir, account, region, table, reportBucket, check};
}

async function verifiedFile(directory, name, expectedSha256) {
  const path = join(directory, name);
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_FIXTURE_FILE_BYTES) throw new Error(`Invalid fixture file ${name}`);
  const bytes = await readFile(path);
  if (bytes.length !== info.size || createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error(`Fixture checksum mismatch for ${name}; use committed Git bytes`);
  }
  return bytes;
}

async function stageFixture(fixtureDir, stateRoot) {
  const manifest = await verifiedFile(fixtureDir, 'SHA256SUMS', MANIFEST_SHA256);
  const runDirectory = join(stateRoot, 'runs', RUN_ID);
  await mkdir(runDirectory, {recursive: true});
  const checksums = Object.fromEntries(manifest.toString('utf8').trimEnd().split('\n').map(line => {
    const [hash, name] = line.split('  ');
    return [name, hash];
  }));
  for (const [name, hash] of Object.entries(checksums)) {
    const bytes = await verifiedFile(fixtureDir, name, hash);
    await writeFile(join(runDirectory, name), bytes, {mode: 0o600});
  }
  return checksums['report.html'];
}

async function runFixtureImport(argv, {createJournal = createJournalFromEnvironment,
  createObjectStore = createS3ObjectStoreFromEnvironment} = {}) {
  if (argv.length === 1 && argv[0] === '--help') return {help: USAGE};
  const {fixtureDir, account, region, table, reportBucket, check} = parseConfiguration(argv);
  const stateRoot = await mkdtemp(join(tmpdir(), 'metronome-aws-fixture-'));
  try {
    // Projected ConfigMap files may be symlinks. Import only verified bytes
    // from the process-owned copy, never directly from the mounted directory.
    const reportSha256 = await stageFixture(fixtureDir, stateRoot);
    const summary = {runId: RUN_ID, reportSha256, account, region,
      tableArn: `arn:aws:dynamodb:${region}:${account}:table/${table}`, reportBucket};
    if (check) {
      await loadCompletedSource({stateRoot, runId: RUN_ID});
      return {...summary, checked: true};
    }

    // A fresh allowlist supplies the AWS targets. Local endpoints and report
    // paths from a developer's environment cannot redirect this import.
    const environment = {TOURNAMENT_STORAGE_BACKEND: 'dynamodb', AWS_REGION: region,
      DYNAMODB_TABLE_NAME: table, TOURNAMENT_REPORT_BUCKET: reportBucket};
    const runtime = createJournal(environment, {accountId: account});
    let objects;
    try {
      objects = createObjectStore(environment, {expectedBucketOwner: account});
      const result = await importCompletedRun({stateRoot, runId: RUN_ID,
        journal: runtime.journal, objectStore: objects.objectStore});
      return {...summary, acceptedResultCount: result.acceptedResultCount,
        publicationHash: result.manifest.publicationHash};
    } finally { objects?.close(); runtime.close(); }
  } finally { await rm(stateRoot, {recursive: true, force: true}); }
}

if (require.main === module) runFixtureImport(process.argv.slice(2)).then(result => {
  process.stdout.write(result.help || `${JSON.stringify(result)}\n`);
}, error => {
  process.stderr.write(`AWS fixture import refused: ${error.message}\n`);
  process.exitCode = 1;
});

module.exports = {runFixtureImport};
