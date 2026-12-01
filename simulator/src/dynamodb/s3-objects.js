'use strict';

const {createHash} = require('node:crypto');
const {S3Client, PutObjectCommand, GetObjectCommand} = require('@aws-sdk/client-s3');
const {MAX_OBJECT_BYTES, validateObjectReference, verifyObject} = require('./local-objects');

function isBucketName(bucket) {
  return typeof bucket === 'string' && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket);
}

class S3ObjectStore {
  constructor({client, bucket, expectedBucketOwner, maxBytes = MAX_OBJECT_BYTES}) {
    if (!client || typeof client.send !== 'function' ||
        !isBucketName(bucket) ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OBJECT_BYTES ||
        (expectedBucketOwner !== undefined && (typeof expectedBucketOwner !== 'string' ||
          !/^[0-9]{12}$/.test(expectedBucketOwner)))) {
      throw new TypeError('An explicit S3 client, bucket and bounded maxBytes are required');
    }
    Object.assign(this, {client, bucket, expectedBucketOwner, maxBytes});
  }

  async put(content) {
    if (!Buffer.isBuffer(content) && !(content instanceof Uint8Array)) throw new TypeError('Object content must be bytes');
    const body = Buffer.from(content);
    if (body.length > this.maxBytes) throw new RangeError('Object exceeds the configured size bound');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const reference = {schemaVersion: 1, kind: 's3', sha256, size: body.length, key: `artifacts/sha256/${sha256}`};
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.client.send(new PutObjectCommand({Bucket: this.bucket, Key: reference.key,
          ExpectedBucketOwner: this.expectedBucketOwner,
          Body: body, IfNoneMatch: '*', ContentType: 'text/html; charset=utf-8',
          ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
          ServerSideEncryption: 'AES256'}));
        return reference;
      } catch (cause) {
        // Reads resolve both an existing immutable object and a lost success
        // response. A missing read never permits an unconditional replacement.
        try { await this.get(reference); return reference; }
        catch (error) {
          if (['OBJECT_INTEGRITY_ERROR', 'INVALID_OBJECT_REFERENCE'].includes(error.code)) throw error;
          if (cause.$metadata?.httpStatusCode === 409 && attempt < 2) continue;
          throw Object.assign(new Error('Immutable object write outcome is unresolved', {cause}), {code: 'PERSISTENCE_UNCERTAIN'});
        }
      }
    }
  }

  async get(reference) {
    reference = structuredClone(reference);
    validateObjectReference(reference, 's3', this.maxBytes);
    if (reference.key !== `artifacts/sha256/${reference.sha256}`) {
      throw Object.assign(new Error('S3 object key does not match its hash'), {code: 'INVALID_OBJECT_REFERENCE'});
    }
    const output = await this.client.send(new GetObjectCommand({Bucket: this.bucket, Key: reference.key,
      ExpectedBucketOwner: this.expectedBucketOwner}));
    const chunks = [];
    let size = 0;
    try {
      if (output.ContentLength !== undefined && output.ContentLength !== reference.size) {
        throw Object.assign(new Error('S3 object size differs from its reference'), {code: 'OBJECT_INTEGRITY_ERROR'});
      }
      if (!output.Body?.[Symbol.asyncIterator]) throw new Error('S3 response has no readable body');
      for await (const chunk of output.Body) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > reference.size || size > this.maxBytes) {
          throw Object.assign(new Error('S3 response exceeds the immutable size bound'), {code: 'OBJECT_INTEGRITY_ERROR'});
        }
        chunks.push(bytes);
      }
      return verifyObject(Buffer.concat(chunks, size), reference);
    } finally { output.Body?.destroy?.(); }
  }
}

function parseS3ObjectStoreConfiguration(env) {
  if (!env.AWS_REGION || !isBucketName(env.TOURNAMENT_REPORT_BUCKET)) {
    throw new Error('AWS_REGION and a valid TOURNAMENT_REPORT_BUCKET are required');
  }
  return {region: env.AWS_REGION, bucket: env.TOURNAMENT_REPORT_BUCKET};
}

function createS3ObjectStoreFromEnvironment(env = process.env, {expectedBucketOwner} = {}) {
  const {region, bucket} = parseS3ObjectStoreConfiguration(env);
  const client = new S3Client({region, maxAttempts: 3,
    ...(expectedBucketOwner === undefined ? {} : {ignoreConfiguredEndpointUrls: true}),
    requestHandler: {connectionTimeout: 3000, requestTimeout: 30000}});
  return {objectStore: new S3ObjectStore({client, bucket, expectedBucketOwner}),
    close: () => client.destroy()};
}

module.exports = {S3ObjectStore, createS3ObjectStoreFromEnvironment, parseS3ObjectStoreConfiguration};
