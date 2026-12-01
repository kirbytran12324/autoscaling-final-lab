'use strict';

const {createHash} = require('node:crypto');

const SPECTATOR_LOG_HASH_VERSION = 1;

function hashSpectatorLog(log) {
  return createHash('sha256').update(log, 'utf8').digest('hex');
}

function validateSpectatorLogDigest(record) {
  if (!Object.hasOwn(record, 'spectatorLogHashVersion') && !Object.hasOwn(record, 'spectatorLogHash')) return;
  if (record.spectatorLogHashVersion !== SPECTATOR_LOG_HASH_VERSION ||
      typeof record.spectatorLogHash !== 'string' || !/^[0-9a-f]{64}$/.test(record.spectatorLogHash)) {
    throw new TypeError('Invalid spectator log digest version or hash');
  }
}

module.exports = {SPECTATOR_LOG_HASH_VERSION, hashSpectatorLog, validateSpectatorLogDigest};
