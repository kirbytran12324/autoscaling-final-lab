'use strict';
const {readAuthConfig} = require('./auth');
const {ControlError} = require('./errors');
const NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9./:_-]*$/;
const DIGEST_IMAGE = /^([a-zA-Z0-9][a-zA-Z0-9./:_-]*)@sha256:[a-f0-9]{64}$/;

function validateInput(body, maximum = 16) {
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      Object.keys(body).some(key => !['runId', 'mode', 'seed', 'concurrency'].includes(key)) ||
      typeof body.runId !== 'string' || !NAME.test(body.runId) || body.runId.length > 40 ||
      !['sample', 'full'].includes(body.mode) || typeof body.seed !== 'string' ||
      body.seed.trim() !== body.seed || !body.seed.length || body.seed.length > 128 ||
      /[\x00-\x1f\x7f]/.test(body.seed) || !Number.isInteger(body.concurrency) ||
      body.concurrency < 1 || body.concurrency > maximum) {
    throw new ControlError(400, 'INVALID_RUN',
      `Provide a DNS-style run ID (1–40 characters), sample/full mode, seed (1–128 characters), and concurrency between 1 and ${maximum}.`);
  }
  return {runId: body.runId, mode: body.mode, seed: body.seed, concurrency: body.concurrency};
}

function readConfig(env = process.env) {
  const required = name => {
    if (!env[name]?.trim()) throw new Error(`${name} is required`);
    return env[name].trim();
  };
  const integer = (name, fallback, max = 65535) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} is invalid`);
    return value;
  };
  const name = key => {
    const value = required(key);
    if (!NAME.test(value) || value.length > 63) throw new Error(`${key} must be a DNS label`);
    return value;
  };
  const storageBackend = env.TOURNAMENT_STORAGE_BACKEND || 'filesystem';
  if (!['filesystem', 'dynamodb'].includes(storageBackend)) {
    throw new Error('TOURNAMENT_STORAGE_BACKEND must be filesystem or dynamodb');
  }
  const storage = storageBackend === 'dynamodb' ? {
    storageBackend,
    tableName: required('DYNAMODB_TABLE_NAME'), region: required('AWS_REGION'),
    reportBucket: required('TOURNAMENT_REPORT_BUCKET'),
    runnerServiceAccount: name('RUNNER_SERVICE_ACCOUNT'),
    publisherServiceAccount: name('PUBLISHER_SERVICE_ACCOUNT'),
  } : {};
  if (storageBackend === 'dynamodb' &&
      (!/^[A-Za-z0-9_.-]{3,255}$/.test(storage.tableName) ||
       !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(storage.region) ||
       !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(storage.reportBucket))) {
    throw new Error('Invalid DynamoDB table, AWS Region or report bucket');
  }
  const config = {namespace: name('CONTROL_NAMESPACE'), image: required('RUNNER_IMAGE'),
    stateClaim: storageBackend === 'filesystem' ? name('RUNNER_STATE_CLAIM') : null,
    archiveClaim: storageBackend === 'filesystem' ? name('ARCHIVE_CLAIM') : null,
    ...storage,
    secretName: name('RUNNER_STATUS_SECRET'), simulatorUrl: required('SIMULATOR_BASE_URL'),
    rulesVersion: required('RULES_VERSION'), simulatorVersion: required('SIMULATOR_VERSION'),
    auth: readAuthConfig(env), statusToken: required('RUNNER_STATUS_TOKEN'),
    statusUrl: required('RUNNER_STATUS_URL'), statusPort: integer('RUNNER_STATUS_PORT', 3003),
    maxConcurrency: integer('CONTROL_MAX_CONCURRENCY', 16, 64), port: integer('PORT', 3002),
    host: env.HOST || '0.0.0.0'};
  for (const value of [config.simulatorUrl, config.statusUrl]) {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Service URLs must be HTTP(S) without credentials or query parameters');
    }
  }
  if (config.statusToken.length < 32 || config.auth.token === config.statusToken) {
    throw new Error('Use two distinct tokens, each at least 32 characters long');
  }
  const allowMutable = env.CONTROL_ALLOW_MUTABLE_RUNNER_IMAGE;
  if (allowMutable !== undefined && !['true', 'false'].includes(allowMutable)) {
    throw new Error('CONTROL_ALLOW_MUTABLE_RUNNER_IMAGE must be true or false');
  }
  if (allowMutable === 'true' && (config.auth.mode !== 'bearer' || storageBackend !== 'filesystem')) {
    throw new Error('Mutable runner images are limited to local bearer-mode filesystem controls');
  }
  if (!DIGEST_IMAGE.test(config.image) && !(allowMutable === 'true' && IMAGE.test(config.image))) {
    throw new Error('RUNNER_IMAGE must be pinned to a sha256 digest');
  }
  return config;
}

module.exports = {readConfig, validateInput};
