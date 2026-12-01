// Run the production replay smoke against three already tested local images.
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const images = process.argv.slice(2);
if (images.length !== 3 || images.some(ref => ref.startsWith('-'))) {
  throw new Error('Usage: node scripts/check-replay-images.mjs SIMULATOR_IMAGE API_IMAGE WEB_IMAGE');
}
const network = `metronome-replay-check-${randomUUID()}`;
const containers = [];
let networkCreated = false;
const docker = async (...args) => (await exec('docker', args, {windowsHide: true, timeout: 60000})).stdout.trim();
async function start(alias, image, options = []) {
  const name = `${network}-${alias}`;
  await docker('run', '--detach', '--name', name, '--network', network, '--network-alias', alias,
    '--read-only', '--tmpfs', '/tmp', ...options, image);
  containers.push(name);
  return name;
}

try {
  await docker('network', 'create', network);
  networkCreated = true;
  await start('metronome-simulator', images[0]);
  await start('metronome-explorer-api', images[1], [
    '--mount', `type=bind,source=${root}evidence/tournaments/runs/sample-32-002,target=/archive/runs/sample-32-002,readonly`,
    '--env', 'TOURNAMENT_STATE_ROOT=/archive', '--env', 'SIMULATOR_BASE_URL=http://metronome-simulator:3000',
  ]);
  const web = await start('metronome-explorer-web', images[2], ['--publish', '127.0.0.1::8080']);
  const address = await docker('port', web, '8080/tcp');
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Web smoke port must bind loopback only');
  const url = `http://${address}`;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${url}/api/runs/sample-32-002`, {signal: AbortSignal.timeout(2000)}).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) break;
    if (attempt >= 29) throw new Error('Packaged explorer fixture did not become ready');
    await delay(500);
  }
  const check = fileURLToPath(new URL('../explorer-web/scripts/check-replays.mjs', import.meta.url));
  const result = await exec(process.execPath, [check], {windowsHide: true, timeout: 120000,
    env: {...process.env, REPLAY_CHECK_URL: url}});
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
} catch (error) {
  if (error.stdout) process.stdout.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  const cleanup = await Promise.allSettled(containers.reverse().map(name => docker('rm', '--force', name)));
  if (networkCreated) cleanup.push(...await Promise.allSettled([docker('network', 'rm', network)]));
  const failures = cleanup.filter(item => item.status === 'rejected');
  if (failures.length) throw new AggregateError(failures.map(item => item.reason), 'Replay smoke cleanup failed');
}
