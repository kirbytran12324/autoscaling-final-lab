'use strict';

const {DynamoDBClient} = require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient} = require('@aws-sdk/lib-dynamodb');
const {DynamoTournamentJournal} = require('./journal');

function parseBackendConfiguration(env = process.env) {
  if (env.TOURNAMENT_STORAGE_BACKEND !== 'dynamodb') throw new TypeError('TOURNAMENT_STORAGE_BACKEND must explicitly select dynamodb');
  if (typeof env.DYNAMODB_TABLE_NAME !== 'string' || !/^[A-Za-z0-9_.-]{3,255}$/.test(env.DYNAMODB_TABLE_NAME)) {
    throw new TypeError('DYNAMODB_TABLE_NAME must identify an explicit table');
  }
  if (typeof env.AWS_REGION !== 'string' || !/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(env.AWS_REGION)) {
    throw new TypeError('AWS_REGION is required');
  }
  let endpoint;
  if (env.DYNAMODB_LOCAL_ENDPOINT !== undefined) {
    endpoint = new URL(env.DYNAMODB_LOCAL_ENDPOINT);
    if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
        endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
      throw new TypeError('DYNAMODB_LOCAL_ENDPOINT must be an explicit HTTP loopback test endpoint');
    }
  }
  return {tableName: env.DYNAMODB_TABLE_NAME, region: env.AWS_REGION,
    ...(endpoint ? {endpoint: endpoint.href} : {})};
}

function createJournalFromEnvironment(env = process.env, {accountId} = {}) {
  const configuration = parseBackendConfiguration(env);
  if (accountId !== undefined && (typeof accountId !== 'string' || !/^[0-9]{12}$/.test(accountId) || configuration.endpoint)) {
    throw new TypeError('An account-bound table requires a 12-digit account ID and an AWS endpoint');
  }
  const tableName = accountId === undefined ? configuration.tableName :
    `arn:aws:dynamodb:${configuration.region}:${accountId}:table/${configuration.tableName}`;
  const raw = new DynamoDBClient({region: configuration.region,
    maxAttempts: 3, requestHandler: {connectionTimeout: 5000, requestTimeout: 30000},
    ...(accountId === undefined ? {} : {ignoreConfiguredEndpointUrls: true}),
    ...(configuration.endpoint ? {endpoint: configuration.endpoint,
      credentials: {accessKeyId: 'LOCALDEV', secretAccessKey: 'LOCALDEV'}} : {})});
  const client = DynamoDBDocumentClient.from(raw);
  return {journal: new DynamoTournamentJournal({client, tableName}),
    close() { raw.destroy(); }};
}

module.exports = {parseBackendConfiguration, createJournalFromEnvironment};
