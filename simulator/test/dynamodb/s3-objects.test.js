'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const {S3ObjectStore} = require('../../src/dynamodb/s3-objects');

function fixture() {
  const objects = new Map();
  const calls = [];
  const client = {async send(command) {
    calls.push(command);
    const {Key, Body, IfNoneMatch} = command.input;
    if (command.constructor.name === 'PutObjectCommand') {
      assert.equal(IfNoneMatch, '*');
      if (objects.has(Key)) throw Object.assign(new Error('Already exists'), {$metadata: {httpStatusCode: 412}});
      objects.set(Key, Buffer.from(Body));
      return {};
    }
    if (!objects.has(Key)) throw new Error('Missing object');
    const body = objects.get(Key);
    return {Body: Readable.from([body]), ContentLength: body.length};
  }};
  return {objects, calls, client, store: new S3ObjectStore({client, bucket: 'local-test-reports'})};
}

test('an account-bound report store verifies the expected S3 bucket owner on writes and reads', async () => {
  const {client, calls} = fixture();
  const bucket = 'local-test-reports';
  const expectedBucketOwner = '123456789012';
  const store = new S3ObjectStore({client, bucket, expectedBucketOwner});
  const bytes = Buffer.from('test report');
  assert.deepEqual(await store.get(await store.put(bytes)), bytes);
  assert.deepEqual(calls.map(command => command.input.ExpectedBucketOwner), [expectedBucketOwner, expectedBucketOwner]);
  assert.throws(() => new S3ObjectStore({client, bucket, expectedBucketOwner: 'other'}));
});

test('S3 adapter conditionally stores content-addressed bytes and checks identical retries', async () => {
  const {store, calls} = fixture();
  const body = Buffer.from('<html>immutable report</html>');
  const ref = await store.put(body);
  assert.equal(ref.kind, 's3');
  assert.equal(ref.key, `artifacts/sha256/${ref.sha256}`);
  assert.deepEqual(await store.get(ref), body);
  assert.deepEqual(await store.put(body), ref);
  assert.equal(calls[0].input.ServerSideEncryption, 'AES256');
  assert.equal(calls[0].input.ChecksumSHA256, Buffer.from(ref.sha256, 'hex').toString('base64'));
});

test('lost S3 write response resolves the existing hash and preserves caller bytes', async () => {
  const {client, objects} = fixture();
  let dropped = false;
  const body = Buffer.from('original');
  const store = new S3ObjectStore({bucket: 'local-test-reports', client: {async send(command) {
    const response = await client.send(command);
    if (command.constructor.name === 'PutObjectCommand' && !dropped) {
      dropped = true;
      body.fill(0);
      throw new Error('Response lost');
    }
    return response;
  }}});
  const ref = await store.put(body);
  assert.deepEqual(objects.get(ref.key), Buffer.from('original'));
  assert.deepEqual(await store.get(ref), Buffer.from('original'));
});

test('S3 adapter rejects corrupt existing objects and unsafe or oversized references', async () => {
  const {store, objects} = fixture();
  const ref = await store.put(Buffer.from('same length'));
  objects.set(ref.key, Buffer.from('bad content'));
  await assert.rejects(store.get(ref), {code: 'OBJECT_INTEGRITY_ERROR'});
  await assert.rejects(store.put(Buffer.from('same length')), {code: 'OBJECT_INTEGRITY_ERROR'});
  await assert.rejects(store.get({...ref, key: '../elsewhere'}), {code: 'INVALID_OBJECT_REFERENCE'});
  await assert.rejects(store.get({...ref, kind: 'local-object'}), {code: 'INVALID_OBJECT_REFERENCE'});
  await assert.rejects(store.get({...ref, size: 65 * 1024 * 1024}), {code: 'INVALID_OBJECT_REFERENCE'});
  const small = new S3ObjectStore({client: {send() { throw new Error('Must not call'); }}, bucket: 'local-test-reports', maxBytes: 2});
  await assert.rejects(small.put(Buffer.from('big')), RangeError);
});

test('S3 stream limits close oversized bodies and unresolved writes stay uncertain', async () => {
  const {store} = fixture();
  const ref = await store.put(Buffer.from('short'));
  let body;
  const oversized = new S3ObjectStore({bucket: 'local-test-reports', client: {async send() {
    body = Readable.from([Buffer.alloc(6)]);
    return {Body: body};
  }}});
  await assert.rejects(oversized.get(ref), {code: 'OBJECT_INTEGRITY_ERROR'});
  assert.equal(body.destroyed, true);
  const unavailable = new S3ObjectStore({bucket: 'local-test-reports', client: {async send() { throw new Error('Unavailable'); }}});
  await assert.rejects(unavailable.put(Buffer.from('report')), {code: 'PERSISTENCE_UNCERTAIN'});
});
