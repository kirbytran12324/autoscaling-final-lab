'use strict';

const {createHash} = require('node:crypto');
const {createReadStream} = require('node:fs');
const {lstat, mkdir} = require('node:fs/promises');
const {resolve, join} = require('node:path');
const {atomicCreateFile} = require('../state/json-files');

const MAX_OBJECT_BYTES = 64 * 1024 * 1024;
function objectError(code, message, cause) {
  return Object.assign(new Error(message, cause ? {cause} : undefined), {code});
}
function validateObjectReference(reference, kind = reference?.kind, maximum = MAX_OBJECT_BYTES) {
  if (!reference || reference.schemaVersion !== 1 || reference.kind !== kind ||
      !['local-object', 's3'].includes(kind) ||
      typeof reference.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reference.sha256) ||
      !Number.isSafeInteger(reference.size) || reference.size < 0 || reference.size > maximum ||
      typeof reference.key !== 'string' || reference.key === '') {
    throw objectError('INVALID_OBJECT_REFERENCE', 'Object reference is invalid');
  }
  return reference;
}
function verifyObject(body, reference) {
  validateObjectReference(reference);
  const bytes = Buffer.from(body);
  if (bytes.length !== reference.size ||
      createHash('sha256').update(bytes).digest('hex') !== reference.sha256) {
    throw objectError('OBJECT_INTEGRITY_ERROR', 'Object does not match its immutable reference');
  }
  return bytes;
}
async function readBoundedFile(path, maximum) {
  const stream = createReadStream(path);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > maximum) throw objectError('OBJECT_INTEGRITY_ERROR', 'Object exceeds its immutable size bound');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally { stream.destroy(); }
}

// Local development only. Cloud workloads use a separately configured object
// adapter; these files are never a fallback when database/object reads fail.
class LocalObjectStore {
  constructor({root, maxBytes = MAX_OBJECT_BYTES}) {
    if (typeof root !== 'string' || root.trim() === '' ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OBJECT_BYTES) {
      throw new TypeError('An explicit object root and bounded maxBytes are required');
    }
    this.root = resolve(root);
    this.maxBytes = maxBytes;
  }

  async _directory(create) {
    if (create) await mkdir(this.root, {recursive: true});
    for (const directory of [this.root, join(this.root, 'sha256')]) {
      if (create && directory !== this.root) {
        try { await mkdir(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw objectError('UNSAFE_OBJECT_PATH', 'Object root must contain regular directories');
      }
    }
  }

  async put(content) {
    if (!Buffer.isBuffer(content) && !(content instanceof Uint8Array)) {
      throw new TypeError('Object content must be bytes');
    }
    const body = Buffer.from(content);
    if (body.length > this.maxBytes) throw new RangeError('Object exceeds the configured size bound');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const reference = {schemaVersion: 1, kind: 'local-object', sha256,
      size: body.length, key: `sha256/${sha256}`};
    await this._directory(true);
    const path = join(this.root, 'sha256', sha256);
    try {
      await this.get(reference);
      return reference;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try { await atomicCreateFile(path, body, {mode: 0o600}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    // A partial/corrupt existing object is evidence: never overwrite it.
    await this.get(reference);
    return reference;
  }

  async get(reference) {
    reference = structuredClone(reference);
    validateObjectReference(reference, 'local-object', this.maxBytes);
    if (reference.key !== `sha256/${reference.sha256}`) {
      throw objectError('INVALID_OBJECT_REFERENCE', 'Local object key does not match its hash');
    }
    await this._directory(false);
    const path = join(this.root, 'sha256', reference.sha256);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== reference.size) {
      throw objectError('OBJECT_INTEGRITY_ERROR', 'Local object type or size differs from its reference');
    }
    return verifyObject(await readBoundedFile(path, reference.size), reference);
  }
}

module.exports = {LocalObjectStore, MAX_OBJECT_BYTES, validateObjectReference, verifyObject, readBoundedFile};
