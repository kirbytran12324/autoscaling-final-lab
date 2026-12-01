'use strict';

function parseObjectStoreConfiguration(environment = process.env) {
  const localRoot = environment.DYNAMODB_LOCAL_OBJECT_ROOT;
  const bucket = environment.TOURNAMENT_REPORT_BUCKET;
  if (localRoot && bucket) throw new Error('Choose one explicit report object backend');
  if (localRoot) {
    // Local object files cannot be shared by separate cloud runner/API pods.
    const endpoint = new URL(environment.DYNAMODB_LOCAL_ENDPOINT || 'invalid:');
    if (endpoint.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
      throw new Error('Local report objects require an explicit loopback DynamoDB Local endpoint');
    }
    if (typeof localRoot !== 'string' || localRoot.trim() === '') {
      throw new TypeError('An explicit object root is required');
    }
    return {kind: 'local', root: localRoot};
  }
  if (bucket) return {kind: 's3', ...require('./s3-objects').parseS3ObjectStoreConfiguration(environment)};
}

function createObjectStoreFromEnvironment(environment = process.env) {
  const configuration = parseObjectStoreConfiguration(environment);
  if (configuration?.kind === 'local') {
    const {LocalObjectStore} = require('./local-objects');
    return {objectStore: new LocalObjectStore({root: configuration.root}), close() {}};
  }
  if (configuration?.kind === 's3') return require('./s3-objects').createS3ObjectStoreFromEnvironment(environment);
  return {objectStore: undefined, close() {}};
}

module.exports = {createObjectStoreFromEnvironment, parseObjectStoreConfiguration};
