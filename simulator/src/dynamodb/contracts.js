'use strict';

const {isDeepStrictEqual} = require('node:util');
const {
  validateRunIdentity, validateRunMetadata, validateRunRoster, validateCheckpoint, requireIsoTimestamp,
} = require('../state/contracts');
const {RUN_IDENTITY_FIELDS} = require('../state/constants');
const {loadRosterSpecies} = require('../runner/roster');
const {buildGroupStageRecoveryPlan} = require('../runner/group-recovery');

const MAX_PAYLOAD_BYTES = 350 * 1024;
const GROUP_RESULT_LIMIT = Object.freeze({sample: 112, full: 130816});
const RESULT_LIMIT = Object.freeze({sample: 217, full: 131257});
// Bounded immutable completion chunks, barriers, headers and progress hints
// fit below this reservation. MATCH envelopes consume the exact remainder.
const HEADER_RESERVE_BYTES = 16 * 1024 * 1024;

function journalError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : {cause});
  error.code = code;
  return error;
}

function key(runId, sk) { return {pk: `RUN#${runId}`, sk}; }

function payloadItem(runId, sk, value, extra = {}) {
  const payload = JSON.stringify(value);
  if (typeof payload !== 'string' ||
      !isDeepStrictEqual(JSON.parse(payload), value)) {
    throw new TypeError('Persistence payload must contain exact JSON values');
  }
  if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new RangeError('Persistence payload exceeds 350 KiB');
  }
  return {...key(runId, sk), schemaVersion: 1, payload, ...extra};
}

function validateEnvelope(item, runId, sk) {
  if (!item || item.pk !== `RUN#${runId}` || item.sk !== sk ||
      item.schemaVersion !== 1) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid persistence item envelope');
  }
  return item;
}

function parsePayload(item, runId, sk) {
  validateEnvelope(item, runId, sk);
  if (typeof item.payload !== 'string' ||
      Buffer.byteLength(item.payload, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid persistence payload size/type');
  }
  try { return JSON.parse(item.payload); }
  catch (cause) { throw journalError('CORRUPT_EVIDENCE', 'Malformed persistence JSON', cause); }
}

function validateFailureDiagnostic(failure) {
  if (!failure || typeof failure !== 'object' || Array.isArray(failure) || Object.keys(failure).length !== 6 ||
      typeof failure.matchId !== 'string' || !failure.matchId || failure.matchId.length > 128 ||
      typeof failure.name !== 'string' || !failure.name || failure.name.length > 128 ||
      (failure.code !== null && (typeof failure.code !== 'string' || failure.code.length > 128)) ||
      (failure.status !== null && (!Number.isInteger(failure.status) || failure.status < 100 || failure.status > 599)) ||
      typeof failure.message !== 'string' || failure.message.length > 512) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid simulator failure diagnostic');
  }
  try { requireIsoTimestamp(failure.failedAt, 'Simulator failure time'); }
  catch (cause) { throw journalError('CORRUPT_EVIDENCE', 'Invalid simulator failure time', cause); }
}

function validateControl(item, identity) {
  validateEnvelope(item, identity.runId, 'CONTROL');
  if (!['running', 'sealing', 'completed', 'failed'].includes(item.status) ||
      !Number.isSafeInteger(item.epoch) || item.epoch < 0 ||
      !Number.isSafeInteger(item.revision) || item.revision < 0 ||
      !Number.isSafeInteger(item.acceptedCount) || item.acceptedCount < 0 ||
      !Number.isSafeInteger(item.acceptedBytes) || item.acceptedBytes < 0 ||
      (item.acceptedCount === 0 && item.acceptedBytes !== 0) ||
      item.acceptedCount > RESULT_LIMIT[identity.mode] ||
      item.revision - item.epoch < item.acceptedCount ||
      (item.epoch === 0 && (item.acceptedCount !== 0 || item.status !== 'running')) ||
      (item.epoch === 0 ? item.ownerId !== null :
        (typeof item.ownerId !== 'string' || item.ownerId.trim() === '' ||
          item.ownerId.length > 128))) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid journal control record');
  }
  if (!['groups', 'knockout'].includes(item.stage) ||
      (item.stage === 'groups' ? item.round !== null :
        !['r64', 'r32', 'r16', 'r8', 'r4', 'r2'].includes(item.round))) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid durable round barrier');
  }
  if (['sealing', 'completed'].includes(item.status) &&
      (typeof item.sealHash !== 'string' || !/^[0-9a-f]{64}$/.test(item.sealHash) ||
        typeof item.sealingCompletedAt !== 'string')) {
    throw journalError('CORRUPT_EVIDENCE', 'Missing completion seal identity');
  }
  if (['sealing', 'completed'].includes(item.status)) {
    try { requireIsoTimestamp(item.sealingCompletedAt, 'Completion seal time'); }
    catch (cause) { throw journalError('CORRUPT_EVIDENCE', 'Invalid completion seal time', cause); }
  }
  if (item.failure !== undefined) {
    if (item.status !== 'failed') throw journalError('CORRUPT_EVIDENCE', 'Simulator failure requires a failed run');
    validateFailureDiagnostic(item.failure);
  }
  return item;
}

function validateHeader(items, identity) {
  validateRunIdentity(identity);
  const [metaItem, rosterItem, controlItem] = items;
  if (!metaItem || !rosterItem || !controlItem) {
    throw journalError('CORRUPT_EVIDENCE', 'Partial journal initialization');
  }
  const metadata = parsePayload(metaItem, identity.runId, 'META');
  const roster = parsePayload(rosterItem, identity.runId, 'ROSTER');
  try {
    validateRunMetadata(metadata, metadata);
    if (metadata.status !== 'running') throw new Error('Immutable metadata must originate running');
  } catch (cause) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid immutable run metadata', cause);
  }
  if (RUN_IDENTITY_FIELDS.some(field => !isDeepStrictEqual(metadata[field], identity[field]))) {
    throw journalError('IDENTITY_CONFLICT', 'Immutable run identity differs');
  }
  try {
    validateRunRoster(roster, identity);
    loadRosterSpecies(roster, identity);
  } catch (cause) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid immutable roster', cause);
  }
  const control = validateControl(controlItem, identity);
  return {metadata, roster, control};
}

function validateOwner(ownership) {
  if (!ownership || typeof ownership.ownerId !== 'string' ||
      ownership.ownerId.trim() === '' || ownership.ownerId.length > 128 ||
      !Number.isSafeInteger(ownership.epoch) || ownership.epoch < 1) {
    throw new TypeError('Ownership requires ownerId and positive safe epoch');
  }
}

function assertOwner(control, ownership, statuses = ['running']) {
  validateOwner(ownership);
  if (control.ownerId !== ownership.ownerId || control.epoch !== ownership.epoch) {
    throw journalError('OWNERSHIP_LOST', 'Runner ownership is no longer current');
  }
  if (!statuses.includes(control.status)) {
    throw journalError('RUN_TERMINAL', 'The journal is terminal and read-only');
  }
}

function groupPlan(header, identity, acceptedRecords = [], checkpointHint) {
  try {
    return buildGroupStageRecoveryPlan({
      metadata: header.metadata, roster: header.roster, acceptedRecords,
      checkpointHint, terminal: false, resumed: true,
    }, identity);
  } catch (cause) {
    throw journalError('CORRUPT_EVIDENCE', 'Journal conflicts with deterministic group schedule', cause);
  }
}

function parseCheckpoint(item, identity) {
  if (item === undefined) return undefined;
  const checkpoint = parsePayload(item, identity.runId, 'CHECKPOINT');
  try {
    validateCheckpoint(checkpoint);
  } catch (cause) {
    throw journalError('CORRUPT_EVIDENCE', 'Invalid journal checkpoint', cause);
  }
  return checkpoint;
}

module.exports = {
  MAX_PAYLOAD_BYTES, GROUP_RESULT_LIMIT, RESULT_LIMIT, HEADER_RESERVE_BYTES, journalError, key, payloadItem,
  parsePayload, validateEnvelope, validateControl, validateHeader, validateFailureDiagnostic,
  validateOwner, assertOwner, groupPlan, parseCheckpoint,
};
