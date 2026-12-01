'use strict';

const {lstat, open, readdir} = require('node:fs/promises');
const {join} = require('node:path');
const {requireIsoTimestamp} = require('../../../simulator/src/state/contracts');
const {ArtifactStoreError} = require('../errors');
const {RUN_ID_PATTERN} = require('./contracts');
const {toSummary, toRunDetail} = require('./projections');
const {decodeCatalogCursor, encodeCatalogCursor} = require('./cursors');

const backend = 'filesystem';
const METADATA = 'run-metadata.json';
const MAX_METADATA_BYTES = 64 * 1024;
const ORDER_TTL_MS = 5000;
const orderSummaries = (left, right) => right.completedAt.localeCompare(left.completedAt) ||
  left.runId.localeCompare(right.runId);

function parseKey(value) {
  if (typeof value !== 'string') return null;
  const [completedAt, runId, extra] = value.split('#');
  if (!runId || extra !== undefined || !RUN_ID_PATTERN.test(runId)) return null;
  try { requireIsoTimestamp(completedAt, 'Completed time'); }
  catch { return null; }
  return {completedAt, runId};
}

async function readCandidate(store, runId) {
  const directory = await store.assertSafeRunDirectory(runId);
  if ((await store.assertSafeFile(directory, METADATA)).size > MAX_METADATA_BYTES) return null;
  const file = await open(join(directory, METADATA), 'r');
  try {
    const {buffer, bytesRead} = await file.read(Buffer.alloc(MAX_METADATA_BYTES + 1));
    if (bytesRead > MAX_METADATA_BYTES) return null;
    let metadata;
    try { metadata = JSON.parse(buffer.toString('utf8', 0, bytesRead)); }
    catch { return null; }
    if (metadata?.runId !== runId || metadata.status !== 'completed') return null;
    return parseKey(`${metadata.completedAt}#${runId}`);
  } finally { await file.close(); }
}

async function scanCatalog(store) {
  const candidates = [];
  const entries = await readdir(store.runsRoot, {withFileTypes: true});
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
    try {
      const candidate = await readCandidate(store, entry.name);
      if (candidate) candidates.push(candidate);
    } catch (error) {
      if (error.code === 'ENOENT' || (error instanceof ArtifactStoreError && error.status < 500)) continue;
      throw error;
    }
  }
  return candidates.sort(orderSummaries);
}

async function catalogOrder(store) {
  try {
    const root = await lstat(store.runsRoot);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Run catalog root is not a directory');
    const signature = `${root.ino}:${root.mtimeMs}`;
    if (store.catalogOrder?.signature === signature && store.catalogOrder.expires > Date.now()) {
      return await store.catalogOrder.promise;
    }
    const snapshot = {signature, expires: Infinity, promise: scanCatalog(store).then(candidates => {
      snapshot.expires = Date.now() + ORDER_TTL_MS;
      return candidates;
    })};
    store.catalogOrder = snapshot;
    try { return await snapshot.promise; }
    catch (error) {
      if (store.catalogOrder === snapshot) store.catalogOrder = null;
      throw error;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new ArtifactStoreError(500, 'ARTIFACT_STORE_UNAVAILABLE', 'Tournament artifacts are temporarily unavailable.', {cause: error});
  }
}

async function listRunPage({cursor, limit}) {
  const key = decodeCatalogCursor(cursor, backend, value => parseKey(value) !== null);
  const after = key === null ? null : parseKey(key);
  // The ordering snapshot reads only metadata. Validate full evidence only
  // for the requested page, including candidates that ultimately fail.
  const candidates = (await catalogOrder(this))
    .filter(candidate => !after || orderSummaries(candidate, after) > 0).slice(0, limit + 1);
  const hasNext = candidates.length > limit;
  if (hasNext) candidates.pop();
  const runs = [];
  for (const {runId, completedAt} of candidates) {
    try {
      const runDirectory = await this.assertSafeRunDirectory(runId);
      const signature = await this.canonicalSignature(runDirectory);
      const cached = this.summaryCache.get(runId);
      if (cached?.signature === signature) {
        if (!cached.invalid && cached.summary.completedAt === completedAt) runs.push(cached.summary);
        continue;
      }
      try {
        const summary = toSummary(await this.loadCompletedRun(runId));
        if (summary.completedAt === completedAt) runs.push(summary);
      } catch (error) {
        if (error instanceof ArtifactStoreError && error.status === 422) this.summaryCache.set(runId, {signature, invalid: true});
        throw error;
      }
    } catch (error) {
      if (!(error instanceof ArtifactStoreError) || error.status >= 500) throw error;
    }
  }
  const last = candidates.at(-1);
  return {runs, nextCursor: hasNext ? encodeCatalogCursor(backend, `${last.completedAt}#${last.runId}`) : null};
}

async function listRuns() {
  const runs = [];
  let cursor;
  do {
    const page = await listRunPage.call(this, {cursor, limit: 100});
    runs.push(...page.runs);
    cursor = page.nextCursor;
  } while (cursor);
  return runs.sort(orderSummaries);
  }

async function getRun(runId) {
    return toRunDetail(await this.loadCompletedRun(runId));
  }

async function getBracket(runId) {
    return (await this.loadCompletedRun(runId)).bracket;
  }
module.exports = {listRunPage, listRuns, getRun, getBracket, orderSummaries};
