import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {account, region} from './foundation-guards.mjs';

export const fixtureRunId = 'sample-32-002';
export const fixtureReportHash = '0e7b96ebf8b0e10e089b10e4ad6fa9399887010c9d006d44ffe822b193a43652';
const fixtureManifestHash = 'f9a5f9fb8082db47a9410de41d0d0d50db1ce61ebb07050efdb3216432e4adc8';
const fixtureName = `metronome-import-${fixtureRunId}`;
const digest = data => createHash('sha256').update(data).digest('hex');

function isFixtureConfig(item) {
  if (item?.immutable !== true || Object.keys(item.data ?? {}).length || !item.binaryData?.SHA256SUMS) return false;
  const manifest = Buffer.from(item.binaryData.SHA256SUMS, 'base64');
  if (digest(manifest) !== fixtureManifestHash) return false;
  const entries = manifest.toString('ascii').trimEnd().split('\n').map(line => line.split('  '));
  return Object.keys(item.binaryData).length === entries.length + 1 && entries.every(([hash, name]) =>
    typeof item.binaryData[name] === 'string' && digest(Buffer.from(item.binaryData[name], 'base64')) === hash);
}

function isFixtureJob(job, publisher) {
  const pod = job?.spec?.template?.spec;
  const container = pod?.containers?.[0];
  const table = container?.args?.[8];
  const args = ['src/import-aws-fixture-cli.js', '--fixture-dir', '/fixture', '--account', account,
    '--region', region, '--table', table, '--report-bucket', `metronome-lab-reports-${account}-${region}`];
  return job?.spec?.backoffLimit === 0 && job.spec.activeDeadlineSeconds === 600 &&
    (job.spec.parallelism ?? 1) === 1 && (job.spec.completions ?? 1) === 1 &&
    pod?.serviceAccountName === publisher && pod.automountServiceAccountToken === false &&
    pod.restartPolicy === 'Never' && !pod.initContainers?.length && !pod.ephemeralContainers?.length &&
    pod.containers?.length === 1 && container?.name === 'import' &&
    new RegExp(`^${account}\\.dkr\\.ecr\\.${region}\\.amazonaws\\.com/metronome-simulator@sha256:[0-9a-f]{64}$`).test(container.image) &&
    typeof table === 'string' && /^[A-Za-z0-9_.-]{3,255}$/.test(table) &&
    isDeepStrictEqual(container.command, ['node']) && isDeepStrictEqual(container.args, args) &&
    pod.volumes?.length === 2 && pod.volumes.some(volume => volume.name === 'fixture' && volume.configMap?.name === fixtureName) &&
    pod.volumes.some(volume => volume.name === 'tmp' && volume.emptyDir?.sizeLimit === '32Mi');
}

export function completedFixtureObjects(items, publisher) {
  if (!publisher) return new Set();
  const matching = (kind, name) => items.find(item => item.kind === kind && item.metadata.name === name);
  const job = matching('Job', fixtureName);
  const config = matching('ConfigMap', fixtureName);
  const identity = matching('ServiceAccount', publisher);
  if (!job || !isFixtureConfig(config) || !isFixtureJob(job, publisher) || !job.metadata.uid ||
    identity?.automountServiceAccountToken !== false || identity.secrets?.length || identity.imagePullSecrets?.length) return new Set();
  if (job.status?.active || !job.status?.conditions?.some(condition => condition.type === 'Complete' && condition.status === 'True')) {
    throw new Error(`The ${fixtureName} Job has not completed. Preserve its logs and finish or explicitly clean up the reviewed fixture before shutting down.`);
  }
  const pods = items.filter(item => item.kind === 'Pod' && item.metadata.ownerReferences?.some(owner =>
    owner.kind === 'Job' && owner.name === fixtureName && owner.uid === job.metadata.uid && owner.controller === true));
  if (pods.some(pod => pod.status?.phase !== 'Succeeded')) {
    throw new Error(`The ${fixtureName} Pod has not succeeded. Review it before shutting down.`);
  }
  return new Set([job, config, identity, ...pods]);
}
