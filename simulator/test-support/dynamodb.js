'use strict';

const {randomUUID} = require('node:crypto');
const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const {
  CreateTableCommand, DeleteTableCommand, DynamoDBClient,
  waitUntilTableExists,
} = require('@aws-sdk/client-dynamodb');
const {DynamoDBDocumentClient, GetCommand, PutCommand} = require('@aws-sdk/lib-dynamodb');
const {calculateRosterHash} = require('../src/state/contracts');
const {buildGroupStageRecoveryPlan} = require('../src/runner/group-recovery');
const {DynamoTournamentJournal} = require('../src/dynamodb/journal');

function localEndpoint(value) {
  if (!value) throw new Error('DYNAMODB_LOCAL_ENDPOINT must explicitly identify DynamoDB Local');
  const endpoint = new URL(value);
  if (endpoint.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== '/') {
    throw new Error('DynamoDB tests require a plain HTTP loopback endpoint');
  }
  return endpoint.href;
}

async function localDatabase(t) {
  const rawClient = new DynamoDBClient({
    endpoint: localEndpoint(process.env.DYNAMODB_LOCAL_ENDPOINT),
    region: 'us-east-1',
    // DynamoDB Local needs signing fields, never real account credentials.
    credentials: {accessKeyId: 'LOCALTEST', secretAccessKey: 'LOCALTEST'},
    maxAttempts: 1,
    requestHandler: {connectionTimeout: 1000, requestTimeout: 5000},
  });
  const tableName = `metronome-local-test-${randomUUID()}`;
  const client = DynamoDBDocumentClient.from(rawClient);
  let created = false;
  t.after(async () => {
    try {
      if (created) await rawClient.send(new DeleteTableCommand({TableName: tableName}));
    } finally {
      rawClient.destroy();
    }
  });
  await rawClient.send(new CreateTableCommand({
    TableName: tableName,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [
      {AttributeName: 'pk', KeyType: 'HASH'},
      {AttributeName: 'sk', KeyType: 'RANGE'},
    ],
    AttributeDefinitions: [
      {AttributeName: 'pk', AttributeType: 'S'},
      {AttributeName: 'sk', AttributeType: 'S'},
    ],
  }));
  created = true;
  await waitUntilTableExists({client: rawClient, maxWaitTime: 10, minDelay: 1}, {TableName: tableName});
  return {
    client,
    tableName,
    journal(options = {}) {
      return new DynamoTournamentJournal({client, tableName, sleep: async () => {}, ...options});
    },
    async get(identity, sk) {
      const {Item} = await client.send(new GetCommand({
        TableName: tableName, Key: {pk: `RUN#${identity.runId}`, sk}, ConsistentRead: true,
      }));
      return Item;
    },
    async put(Item) { await client.send(new PutCommand({TableName: tableName, Item})); },
  };
}

let nextFixture = 0;
async function fixture() {
  const source = resolve(__dirname, '../../evidence/tournaments/runs/sample-32-002');
  const [metadataText, rosterText, resultText] = await Promise.all([
    readFile(resolve(source, 'run-metadata.json'), 'utf8'),
    readFile(resolve(source, 'roster.json'), 'utf8'),
    readFile(resolve(source, 'results.jsonl'), 'utf8'),
  ]);
  const metadata = JSON.parse(metadataText);
  const identity = Object.fromEntries([
    'runId', 'mode', 'tournamentSeed', 'rulesVersion', 'simulatorVersion',
    'simulatorImage', 'runnerConcurrency',
  ].map(field => [field, metadata[field]]));
  identity.runId = `sample-db-test-${++nextFixture}`;
  const roster = JSON.parse(rosterText);
  roster.runId = identity.runId;
  roster.rosterHash = calculateRosterHash(roster);
  const startedAt = metadata.startedAt;
  const runState = {
    metadata: {...metadata, runId: identity.runId, status: 'running', completedAt: null},
    roster, acceptedRecords: [], checkpointHint: undefined, terminal: false,
  };
  const schedule = buildGroupStageRecoveryPlan(runState, identity).groupSchedule;
  const results = new Map(resultText.trim().split('\n').map(line => JSON.parse(line))
    .filter(record => record.matchId.startsWith('group-')).map(record => [record.matchId, record]));
  return {
    identity, roster, startedAt, schedule, results,
    initialize(journal) { return journal.initialize({identity, roster, startedAt}); },
    accept(journal, ownership, index = 0, overrides = {}) {
      const request = schedule[index];
      return journal.acceptGroupResult({
        identity, ownership, request,
        result: {...structuredClone(results.get(request.matchId)), ...overrides},
      });
    },
    checkpoint(overrides = {}) {
      return {schemaVersion: 1, stage: 'groups', round: null, schedulePosition: 0,
        acceptedResultCount: 0, updatedAt: startedAt, ...overrides};
    },
  };
}

function intercept(client, handler) {
  return {send(command) { return handler(command, () => client.send(command)); }};
}

function isAcceptance(command) {
  return command.constructor.name === 'TransactWriteCommand' &&
    command.input.TransactItems.some(action => action.Put?.Item?.sk?.startsWith('MATCH#'));
}

module.exports = {localEndpoint, localDatabase, fixture, intercept, isAcceptance};
