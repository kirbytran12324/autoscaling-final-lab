// Verify the production Nginx image. The control backend uses in-memory
// Kubernetes fixtures; no cluster, credentials, host ports or tournament data.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {auth: albAuth, signed, kid, keys} = require('../control-api/test/alb-fixture.js');

const execute = promisify(execFile);
const image = process.argv[2];
assert.ok(image && !image.startsWith('-'), 'Provide the web image tag or digest');
const root = fileURLToPath(new URL('../', import.meta.url));
const suffix = randomUUID();
const network = `metronome-web-check-${suffix}`;
const backend = `metronome-proxy-check-${suffix}`;
const archiveWeb = `metronome-archive-check-${suffix}`;
const controlWeb = `metronome-control-web-check-${suffix}`;
const containers = [];
let networkCreated = false;

async function docker(args, allowFailure = false) {
  try { return await execute('docker', args, {timeout: 60000, maxBuffer: 8 * 1024 * 1024}); }
  catch (error) {
    if (allowFailure && typeof error.code === 'number') return error;
    throw error;
  }
}

async function start(name, args) {
  // Keep exited containers available for failure logs; finally removes them.
  await docker(['run', '--detach', '--name', name, ...args]);
  containers.push(name);
}

async function request(name, route, headers = [], body) {
  const args = ['exec', name, 'wget', '-S', '-O', '-'];
  for (const header of headers) args.push('--header', header);
  if (body !== undefined) args.push('--post-data', body);
  args.push(`http://127.0.0.1:8080${route}`);
  const result = await docker(args, true);
  const status = Number(result.stderr.match(/HTTP\/1\.[01] (\d{3})/)?.[1]);
  return {status, body: result.stdout, headers: result.stderr};
}

async function ready(name) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const running = await docker(['inspect', '--format', '{{.State.Running}}', name]);
    assert.equal(running.stdout.trim(), 'true', `Nginx exited before readiness: ${name}`);
    if ((await request(name, '/health/ready')).status === 200) return;
    await delay(250);
  }
  throw new Error(`Nginx did not become ready: ${name}`);
}

const fixture = `
  const {createServer} = require('node:http');
  const {createApp} = require('/fixture/control-api/src/app');
  const {RunManager} = require('/fixture/control-api/src/manager');
  const {FakeKube, config} = require('/fixture/control-api/test/helpers');
  const {createAlbVerifier} = require('/fixture/control-api/src/auth');
  const {AlbJwksCache} = require('node:module').createRequire('/fixture/control-api/package.json')('aws-jwt-verify/alb-cache');
  const manager = new RunManager(new FakeKube(), config,
    {fetchImpl: async () => { throw new Error('Isolated fixture'); }});
  const bearer = createApp({manager, token: 'proxy-fixture-token-0000000000000000', maxConcurrency: 16});
  const auth = ${JSON.stringify(albAuth)};
  const cache = new AlbJwksCache();
  cache.addJwks(auth.jwksUri, ${JSON.stringify({keys: [{...keys.publicKey.export({format: 'jwk'}), kid, alg: 'ES256', use: 'sig'}]})});
  const managed = createApp({manager, auth, verifier: createAlbVerifier(auth, {jwksCache: cache}), maxConcurrency: 16});
  createServer((request, response) => {
    if (request.headers['x-fixture-mode'] !== 'alb') return bearer(request, response);
    response.setHeader('X-Fixture-Proto', request.headers['x-forwarded-proto'] || 'missing');
    response.setHeader('X-Fixture-Host', request.headers['x-forwarded-host'] || 'missing');
    response.setHeader('X-Fixture-Uri', request.headers['x-original-uri'] || 'missing');
    response.setHeader('X-Fixture-Unsigned', request.headers['x-amzn-oidc-identity'] || request.headers['x-amzn-oidc-accesstoken'] ? 'present' : 'removed');
    return managed(request, response);
  }).listen(3002, '0.0.0.0');
`;

try {
  // The default image must start without a control Service or proxy mount.
  await start(archiveWeb, ['--read-only', '--tmpfs', '/tmp', '--network', 'none',
    '--add-host', 'metronome-explorer-api:127.0.0.1', image]);
  await ready(archiveWeb);
  await docker(['exec', archiveWeb, 'nginx', '-t']);
  const index = await request(archiveWeb, '/');
  assert.equal(index.status, 200);
  assert.match(index.body, /id="root"/);
  assert.equal((await request(archiveWeb, '/operate')).body, index.body);
  const assets = [...index.body.matchAll(/(?:src|href)="(\/assets\/[^"\s]+)"/g)]
    .map(match => match[1]);
  assert.ok(assets.some(asset => asset.endsWith('.js')));
  assert.ok(assets.some(asset => asset.endsWith('.css')));
  for (const asset of assets) {
    const response = await request(archiveWeb, asset);
    assert.equal(response.status, 200, asset);
    assert.ok(response.body.length > 0, asset);
  }
  const runtime = await request(archiveWeb, '/runtime-config.js');
  assert.equal(runtime.status, 200);
  assert.match(runtime.body, /METRONOME_CONFIG/);
  assert.match(runtime.headers, /cache-control:\s*no-store/i);
  const player = await request(archiveWeb, '/showdown/player.html');
  assert.equal(player.status, 200);
  assert.match(player.headers, /content-security-policy:.*frame-ancestors 'self'/i);
  const playerAssets = [...player.body.matchAll(/(?:src|href)="([^"\s]+\.(?:js|css))"/g)]
    .map(match => `/showdown/${match[1]}`);
  assert.ok(playerAssets.includes('/showdown/vendor/engine.js'));
  for (const asset of playerAssets) assert.equal((await request(archiveWeb, asset)).status, 200, asset);

  // A private Docker network connects only this fixture and the web image.
  await docker(['network', 'create', '--internal', network]);
  networkCreated = true;
  await start(backend, ['--read-only', '--tmpfs', '/tmp', '--network', network,
    '--network-alias', 'metronome-control-api', '--mount',
    `type=bind,source=${path.join(root, 'control-api')},target=/fixture/control-api,readonly`,
    'node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530',
    'node', '-e', fixture]);
  await start(controlWeb, ['--read-only', '--tmpfs', '/tmp', '--network', network,
    '--add-host', 'metronome-explorer-api:127.0.0.1', '--mount',
    `type=bind,source=${path.join(root, 'explorer-web/control-proxy.conf')},target=/etc/nginx/control.d/control.conf,readonly`,
    image]);
  await ready(controlWeb);
  const auth = 'Authorization: Bearer proxy-fixture-token-0000000000000000';
  // Nginx readiness does not imply that the separate Node fixture is listening.
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await request(controlWeb, '/api/control/runs')).status === 401) break;
    await delay(250);
  }
  assert.equal((await request(controlWeb, '/api/control/runs')).status, 401);
  assert.equal((await request(controlWeb, '/api/control/runs',
    [auth, 'Origin: http://attacker.invalid'])).status, 403);
  const created = await request(controlWeb, '/api/control/runs',
    [auth, 'Origin: http://127.0.0.1:8080', 'Content-Type: application/json'],
    JSON.stringify({runId: 'proxy-check', mode: 'sample', seed: 'proxy-fixture', concurrency: 1}));
  assert.equal(created.status, 202, created.body);
  assert.equal(JSON.parse(created.body).run.runId, 'proxy-check');
  const managedHeaders = ['X-Fixture-Mode: alb', `X-Amzn-Oidc-Data: ${signed()}`,
    'X-Amzn-Oidc-Identity: forged-unsigned', 'X-Amzn-Oidc-Accesstoken: unused',
    'X-Forwarded-Proto: https', 'Host: lab.example'];
  const session = await request(controlWeb, '/api/control/session', managedHeaders);
  assert.equal(session.status, 200, session.body);
  assert.equal(JSON.parse(session.body).mode, 'alb');
  assert.match(session.headers, /x-fixture-proto:\s*https/i);
  assert.match(session.headers, /x-fixture-host:\s*lab.example/i);
  assert.match(session.headers, /x-fixture-uri:\s*\/api\/control\/session/i);
  assert.match(session.headers, /x-fixture-unsigned:\s*removed/i);
  assert.equal((await request(controlWeb, '/api/control', ['X-Fixture-Mode: alb'])).status, 401);
  assert.equal((await request(controlWeb, '/api/control/runs', managedHeaders, '{}')).status, 403);
  const accepted = await request(controlWeb, '/api/control/runs', [...managedHeaders,
    'Origin: https://lab.example', 'X-Control-CSRF: 1', 'Content-Type: application/json'],
    JSON.stringify({runId: 'proxy-check', mode: 'sample', seed: 'proxy-fixture', concurrency: 1}));
  assert.equal(accepted.status, 202, accepted.body);
  const forbidden = await request(controlWeb, '/api/control/session', ['X-Fixture-Mode: alb',
    `X-Amzn-Oidc-Data: ${signed({}, {sub: 'unapproved'})}`]);
  assert.equal(forbidden.status, 403);
  const logout = await request(controlWeb, '/auth/logout', ['X-Fixture-Mode: alb',
    'Origin: https://lab.example', 'X-Control-CSRF: 1'], '');
  assert.equal(logout.status, 200, logout.body);
  assert.match(logout.headers, /set-cookie:.*AWSELBAuthSessionCookie-3=;.*Max-Age=0/i);
  assert.equal(JSON.parse(logout.body).logoutUrl, albAuth.logoutUrl);
  console.log(JSON.stringify({verified: true, nginx: true, readOnly: true,
    frontendAssets: assets.length, playerAssets: playerAssets.length,
    controlProxy: true, missingAuth: 401, foreignOrigin: 403, sameOriginWithPort: 202,
    signedAlbIdentity: true, originalHttps: true, csrf: true, managedLogout: true,
    kubernetes: 'simulated'}));
} catch (error) {
  for (const name of containers) {
    const logs = await docker(['logs', name], true).catch(() => null);
    if (logs) console.error(`${name}:\n${logs.stdout}${logs.stderr}`);
  }
  throw error;
} finally {
  const failures = [];
  for (const name of containers.reverse()) {
    try { await docker(['rm', '--force', name]); }
    catch (error) { failures.push(error); }
  }
  if (networkCreated) {
    try { await docker(['network', 'rm', network]); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Verification cleanup failed');
}
