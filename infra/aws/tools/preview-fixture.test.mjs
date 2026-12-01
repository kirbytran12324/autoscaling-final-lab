import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {account, region} from './foundation-guards.mjs';
import {fixtureRunId} from './preview-fixture.mjs';
import {guardNamespace} from './preview-kubernetes.mjs';

const name = `metronome-import-${fixtureRunId}`;
const fixtureDir = `evidence/tournaments/runs/${fixtureRunId}`;
const blob = file => execFileSync('git', ['show', `HEAD:${fixtureDir}/${file}`]);
const manifest = blob('SHA256SUMS');
const files = manifest.toString('ascii').trimEnd().split('\n').map(line => line.split('  ')[1]);
const binaryData = Object.fromEntries(['SHA256SUMS', ...files].map(file => [file, blob(file).toString('base64')]));

function inventory() {
  const pod = {
    restartPolicy: 'Never', serviceAccountName: 'metronome-publisher', automountServiceAccountToken: false,
    containers: [{name: 'import', image: `${account}.dkr.ecr.${region}.amazonaws.com/metronome-simulator@sha256:${'a'.repeat(64)}`,
      command: ['node'], args: ['src/import-aws-fixture-cli.js', '--fixture-dir', '/fixture', '--account', account,
        '--region', region, '--table', 'test-journal', '--report-bucket', `metronome-lab-reports-${account}-${region}`]}],
    volumes: [{name: 'fixture', configMap: {name}}, {name: 'tmp', emptyDir: {sizeLimit: '32Mi'}}],
  };
  return [
    {kind: 'ServiceAccount', metadata: {name: 'metronome-publisher'}, automountServiceAccountToken: false},
    {kind: 'ConfigMap', metadata: {name}, immutable: true, binaryData: {...binaryData}},
    {kind: 'Job', metadata: {name, uid: 'fixture-job'}, spec: {backoffLimit: 0, activeDeadlineSeconds: 600,
      template: {spec: pod}}, status: {succeeded: 1, conditions: [{type: 'Complete', status: 'True'}]}},
    {kind: 'Pod', metadata: {name: `${name}-abc`, ownerReferences: [{kind: 'Job', name, uid: 'fixture-job', controller: true}]},
      spec: pod, status: {phase: 'Succeeded'}},
  ];
}

test('the archive teardown inventory accepts only the reviewed completed fixture objects', () => {
  const guard = (items, publisher = 'metronome-publisher') => guardNamespace(items, new Set(), publisher);
  const completed = inventory();
  assert.doesNotThrow(() => guard(completed));
  assert.throws(() => guard(completed, 'unreviewed-publisher'), /Unreviewed Kubernetes object ServiceAccount/);
  assert.throws(() => guard([...completed, {kind: 'PersistentVolumeClaim', metadata: {name: 'unexpected'}}]),
    /Unreviewed Kubernetes object PersistentVolumeClaim/);

  const running = inventory();
  running[2].status = {active: 1};
  assert.throws(() => guard(running), /Job has not completed/);

  const foreignPod = inventory();
  foreignPod[3].metadata.ownerReferences[0].uid = 'other-job';
  assert.throws(() => guard(foreignPod), /Unreviewed Kubernetes object Pod/);

  const altered = inventory();
  altered[1].binaryData['report.html'] = Buffer.from('unreviewed report').toString('base64');
  assert.throws(() => guard(altered), /Unreviewed Kubernetes object/);
});
