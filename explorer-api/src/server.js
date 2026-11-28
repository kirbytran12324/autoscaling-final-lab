'use strict';

const {createServer} = require('node:http');
const {access, stat} = require('node:fs/promises');
const {constants} = require('node:fs');
const {createApp} = require('./app');
const {FilesystemArtifactStore} = require('./artifact-store');
const {ReplayService, createReplayClient} = require('./replays');

function requiredStateRoot(environment = process.env) {
  const value = environment.TOURNAMENT_STATE_ROOT;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('TOURNAMENT_STATE_ROOT is required');
  }
  return value;
}

function createArtifactBackend(environment = process.env) {
  const backend = environment.TOURNAMENT_STORAGE_BACKEND || 'filesystem';
  if (backend === 'filesystem') {
    const stateRoot = requiredStateRoot(environment);
    return {store: new FilesystemArtifactStore({stateRoot}), close() {}, readiness: async () => {
      await access(stateRoot, constants.R_OK);
      return (await stat(stateRoot)).isDirectory();
    }};
  }
  if (backend !== 'dynamodb') throw new Error('TOURNAMENT_STORAGE_BACKEND must be filesystem or dynamodb');
  const {createJournalFromEnvironment} = require('../../simulator/src/dynamodb/runtime');
  const {createObjectStoreFromEnvironment} = require('../../simulator/src/dynamodb/object-store');
  const {DynamoArtifactStore} = require('./dynamodb-artifact-store');
  const runtime = createJournalFromEnvironment(environment);
  let objects;
  try { objects = createObjectStoreFromEnvironment(environment); }
  catch (error) { runtime.close(); throw error; }
  return {store: new DynamoArtifactStore({journal: runtime.journal, objectStore: objects.objectStore}),
    readiness: async () => { await runtime.journal.checkPublicationAccess(); return true; },
    close() { runtime.close(); objects.close(); }};
}

function startServer(environment = process.env) {
  const port = Number(environment.PORT || 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const host = environment.HOST || '0.0.0.0';
  const backend = createArtifactBackend(environment);
  const {store} = backend;
  const replays = new ReplayService({store, generate: createReplayClient({
    baseUrl: environment.SIMULATOR_BASE_URL || 'http://127.0.0.1:3000',
  })});
  const server = createServer(createApp({store, replays, readiness: backend.readiness}));
  server.once('close', () => backend.close());
  server.listen(port, host, () => {
    console.log(`Explorer API listening on http://${host}:${port}`);
  });
  return server;
}

if (require.main === module) {
  const server = startServer();
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 25000);
    deadline.unref();
    server.close(() => { clearTimeout(deadline); process.exit(0); });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

module.exports = {requiredStateRoot, createArtifactBackend, startServer};
