// Run against one disposable database with an explicit loopback endpoint.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const images = process.argv.slice(2);
const container = `metronome-check-${randomUUID()}`;
const testPattern = 'test/dynamodb/*.test.js';
let started = false;

function run(command, args, {capture = false, cwd = root, env = process.env} = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, {cwd, env, windowsHide: true,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'});
    let output = '';
    if (capture) {
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
    }
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolveResult(output.trim()) :
      reject(new Error(`${command} exited with ${code}${output ? `: ${output}` : ''}`)));
  });
}

async function waitForDatabase(endpoint) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await fetch(endpoint, {signal: AbortSignal.timeout(1000)});
      return;
    } catch {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
    }
  }
  throw new Error('DynamoDB Local did not become ready.');
}

const mount = path => ['--mount', `type=bind,source=${resolve(root, path)},target=/app/${path},readonly`];

async function checkImages([simulatorImage, explorerImage]) {
  const common = ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '--network', `container:${container}`,
    '-e', 'DYNAMODB_LOCAL_ENDPOINT=http://127.0.0.1:8000', '-e', 'AWS_EC2_METADATA_DISABLED=true',
    ...mount('evidence'), ...mount('simulator/test-support/dynamodb.js')];
  await run('docker', [...common, ...mount('simulator/test/dynamodb'), ...mount('scripts/dynamodb/archive-local.js'),
    '--workdir', '/app/simulator', simulatorImage, 'node', '--test', testPattern]);
  await run('docker', [...common, ...mount('explorer-api/test'),
    '--workdir', '/app/explorer-api', explorerImage, 'node', '--test']);
}

try {
  if (images.length !== 0 && images.length !== 2) {
    throw new Error('Usage: node scripts/dynamodb/check.mjs [simulator-image explorer-image]');
  }
  if (process.versions.node.split('.')[0] !== '24') throw new Error('Use Node.js 24.');
  await run('docker', ['run', '--detach', '--rm', '--name', container,
    '--memory=1g', '-p', '127.0.0.1::8000', 'amazon/dynamodb-local:3.3.2',
    '-jar', 'DynamoDBLocal.jar', '-inMemory', '-sharedDb', '-disableTelemetry'], {capture: true});
  started = true;
  const published = await run('docker', ['port', container, '8000/tcp'], {capture: true});
  if (!/^127\.0\.0\.1:\d+$/.test(published)) throw new Error('Test database did not bind a loopback port.');
  const endpoint = `http://${published}`;
  await waitForDatabase(endpoint);
  if (images.length) {
    await checkImages(images);
  } else {
    const env = {...process.env, DYNAMODB_LOCAL_ENDPOINT: endpoint, AWS_EC2_METADATA_DISABLED: 'true'};
    await run(process.execPath, ['--test', testPattern], {cwd: resolve(root, 'simulator'), env});
    await run(process.execPath, ['--test'], {cwd: resolve(root, 'explorer-api'), env});
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (started) {
    try { await run('docker', ['stop', container], {capture: true}); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
