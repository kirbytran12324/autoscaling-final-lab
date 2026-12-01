'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {RunManager, SLOT} = require('../src/manager');
const {buildJob, jobName} = require('../src/jobs');
const {readConfig} = require('../src/config');
const {FakeKube, config, input} = require('./helpers');
const offline = {fetchImpl: async () => { throw new Error('Unavailable'); }};
const database = {...config, storageBackend: 'dynamodb', tableName: 'metronome-runs',
  region: 'ap-southeast-1', reportBucket: 'metronome-private-reports',
  runnerServiceAccount: 'metronome-runner', publisherServiceAccount: 'metronome-publisher',
  stateClaim: null, archiveClaim: null};

test('database control configuration requires explicit table, Region, reports and workload identities', () => {
  const environment = {CONTROL_AUTH_MODE: 'bearer', CONTROL_NAMESPACE: 'lab', RUNNER_IMAGE: config.image,
    RUNNER_STATUS_SECRET: 'status', SIMULATOR_BASE_URL: 'http://simulator', RULES_VERSION: 'rules',
    SIMULATOR_VERSION: 'version', CONTROL_OPERATOR_TOKEN: 'o'.repeat(32), RUNNER_STATUS_TOKEN: 's'.repeat(32),
    RUNNER_STATUS_URL: 'http://runner-status:3003', TOURNAMENT_STORAGE_BACKEND: 'dynamodb',
    DYNAMODB_TABLE_NAME: database.tableName, AWS_REGION: database.region,
    TOURNAMENT_REPORT_BUCKET: database.reportBucket, RUNNER_SERVICE_ACCOUNT: database.runnerServiceAccount,
    PUBLISHER_SERVICE_ACCOUNT: database.publisherServiceAccount};
  const value = readConfig(environment);
  assert.equal(value.stateClaim, null);
  assert.equal(value.archiveClaim, null);
  assert.equal(value.storageBackend, 'dynamodb');
  for (const name of ['DYNAMODB_TABLE_NAME', 'AWS_REGION', 'TOURNAMENT_REPORT_BUCKET', 'RUNNER_SERVICE_ACCOUNT', 'PUBLISHER_SERVICE_ACCOUNT']) {
    assert.throws(() => readConfig({...environment, [name]: undefined}), /required/);
  }
  assert.throws(() => readConfig({...environment, TOURNAMENT_STORAGE_BACKEND: 'unknown'}), /STORAGE_BACKEND/);
  assert.throws(() => readConfig({...environment, CONTROL_ALLOW_MUTABLE_RUNNER_IMAGE: 'true'}), /local bearer-mode/);
});

test('database Jobs use explicit workload identities and backend configuration without a data PVC', () => {
  for (const kind of ['runner', 'publish']) {
    const job = buildJob(input, database, kind);
    const spec = job.spec.template.spec;
    const container = spec.containers[0];
    const env = Object.fromEntries(container.env.filter(e => e.value !== undefined).map(e => [e.name, e.value]));
    assert.equal(spec.serviceAccountName, kind === 'runner' ? database.runnerServiceAccount : database.publisherServiceAccount);
    assert.equal(spec.automountServiceAccountToken, false);
    assert.deepEqual(spec.volumes, []);
    assert.deepEqual(container.volumeMounts, []);
    assert.equal(env.TOURNAMENT_STORAGE_BACKEND, 'dynamodb');
    assert.equal(env.DYNAMODB_TABLE_NAME, database.tableName);
    assert.equal(env.AWS_REGION, database.region);
    assert.equal(env.TOURNAMENT_REPORT_BUCKET, database.reportBucket);
    assert.equal(env.TOURNAMENT_STATE_ROOT, undefined);
    assert.equal(env.TOURNAMENT_ARCHIVE_ROOT, undefined);
    assert.equal(container.args[0], `src/${kind === 'publish' ? 'publish' : 'runner'}-cli.js`);
    if (kind === 'runner') assert.equal(container.env.find(e => e.name === 'POD_UID').valueFrom.fieldRef.fieldPath, 'metadata.uid');
  }
});

test('database mode retains one global admission reservation and freezes storage settings on API restart', async () => {
  const kube = new FakeKube();
  const manager = new RunManager(kube, database, offline);
  await manager.create(input);
  await assert.rejects(manager.create({...input, runId: 'another'}), {code: 'RUNNER_BUSY'});
  const first = await kube.get('jobs', jobName(input.runId));
  await kube.delete('jobs', first.metadata.name, first.metadata);
  await new RunManager(kube, {...database, tableName: 'different-table', region: 'eu-west-1',
    runnerServiceAccount: 'different-account', storageBackend: 'filesystem'}, offline).reconcile();
  const next = await kube.get('jobs', jobName(input.runId));
  const env = next.spec.template.spec.containers[0].env;
  assert.equal(env.find(e => e.name === 'DYNAMODB_TABLE_NAME').value, database.tableName);
  assert.equal(env.find(e => e.name === 'AWS_REGION').value, database.region);
  assert.equal(next.spec.template.spec.serviceAccountName, database.runnerServiceAccount);
  assert.ok(await kube.get('configmaps', SLOT));
});

test('database pause/resume and publication retry preserve identity and never recreate a successful runner', async () => {
  const kube = new FakeKube();
  const manager = new RunManager(kube, database, offline);
  await manager.create(input);
  await manager.action(input.runId, 'pause');
  assert.equal((await manager.status(input.runId)).phase, 'paused');
  await manager.action(input.runId, 'resume');
  await kube.condition(jobName(input.runId), 'Complete');
  await manager.reconcile();
  await manager.reconcile();
  const publisher = await kube.get('jobs', jobName(input.runId, 'publish'));
  assert.equal(publisher.spec.template.spec.serviceAccountName, database.publisherServiceAccount);
  await kube.condition(jobName(input.runId, 'publish'), 'Failed');
  await manager.reconcile();
  await assert.rejects(manager.action(input.runId, 'retry-publication'), {code: 'PUBLICATION_DRAINING'});
  await manager.action(input.runId, 'retry-publication');
  assert.ok(await kube.get('jobs', jobName(input.runId, 'publish', 2)));
  assert.equal(kube.calls.filter(([verb, key]) => verb === 'create' && key === 'jobs/' + jobName(input.runId)).length, 1);
});
