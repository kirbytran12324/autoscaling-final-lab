// Deterministic local source analysis only. Never pass --upload-policies here.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const sourceRoot = join(root, 'simulator/src/dynamodb');
const sourceFiles = readdirSync(sourceRoot, {recursive: true})
  .filter(name => name.endsWith('.js'))
  .map(name => join(sourceRoot, name))
  .filter(path => readFileSync(path, 'utf8').includes('@aws-sdk/'))
  .sort();
if (sourceFiles.length === 0) throw new Error('No runtime AWS SDK source files found');

const result = spawnSync('uvx', [
  'iam-policy-autopilot@0.4.0', 'generate-policies', ...sourceFiles,
  '--region', 'ap-southeast-1', '--account', '206690614118',
  '--service-hints', 'dynamodb', 's3', '--tf-files', join(root, 'infra/aws/retained/main.tf'),
  join(root, 'infra/aws/retained/persistence.tf'), '--pretty',
], {
  cwd: root,
  encoding: 'utf8',
  windowsHide: true,
  env: {...process.env, DISABLE_IAM_POLICY_AUTOPILOT_TELEMETRY: 'true',
    UV_CACHE_DIR: process.env.UV_CACHE_DIR || join(tmpdir(), 'metronome-iam-policy-autopilot-cache')},
});
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Local policy generation failed: ${result.stderr}`);
const baseline = JSON.parse(result.stdout);
if (!Array.isArray(baseline.Policies) || baseline.Policies.length === 0) {
  throw new Error('Policy generator returned no baseline policies');
}
baseline.Generator = {
  tool: 'iam-policy-autopilot', version: '0.4.0',
  inputs: sourceFiles.map(path => ({
    path: relative(root, path).replaceAll('\\', '/'),
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
  })),
};
writeFileSync(join(root, 'infra/aws/lab/policies/runtime-baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`);
console.log(`Generated local IAM baseline from ${sourceFiles.length} runtime source files; no policies uploaded.`);
