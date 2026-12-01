'use strict';

const {ArtifactStoreError} = require('../errors');
function normalizedCursorState(state) {
  return Object.fromEntries(Object.entries(state).sort(([left], [right]) =>
    left.localeCompare(right)
  ));
}

function encodeCursor(offset, state) {
  return Buffer.from(JSON.stringify({offset, state: normalizedCursorState(state)}), 'utf8')
    .toString('base64url');
}

function decodeCursor(cursor, state, description = 'Match') {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0 ||
        JSON.stringify(parsed.state) !== JSON.stringify(normalizedCursorState(state))) {
      throw new Error('invalid cursor');
    }
    return parsed.offset;
  } catch {
    throw new ArtifactStoreError(400, 'INVALID_CURSOR', `${description} cursor is invalid.`);
  }
}
function encodeCatalogCursor(backend, key) {
  return Buffer.from(JSON.stringify([backend, key])).toString('base64url');
}

function decodeCatalogCursor(cursor, backend, validKey) {
  if (cursor == null || cursor === '') return null;
  try {
    if (cursor.length > 4096 || !/^[a-zA-Z0-9_-]+$/.test(cursor)) throw new Error('invalid cursor');
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== backend ||
        !validKey(parsed[1]) || encodeCatalogCursor(...parsed) !== cursor) throw new Error('invalid cursor');
    return parsed[1];
  } catch {
    throw new ArtifactStoreError(400, 'INVALID_CURSOR', 'Run catalog cursor is invalid.');
  }
}

module.exports = {encodeCursor, decodeCursor, encodeCatalogCursor, decodeCatalogCursor};
