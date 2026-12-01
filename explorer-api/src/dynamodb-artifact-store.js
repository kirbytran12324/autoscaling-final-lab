'use strict';

const {isDeepStrictEqual} = require('node:util');
const {validateTournamentArtifacts} = require('../../simulator/src/report-loader');
const {ArtifactStoreError} = require('./errors');
const {validateRunId} = require('./store/contracts');
const {buildMatchContext} = require('./store/context');
const {toSummary, toRunDetail} = require('./store/projections');
const {SummaryCache} = require('./store/summary-cache');
const {decodeCatalogCursor, encodeCatalogCursor} = require('./store/cursors');
const {orderSummaries} = require('./store/catalog');
const standings = require('./store/standings');
const matches = require('./store/matches');
const {verifyObject} = require('../../simulator/src/dynamodb/local-objects');

const backend = 'dynamodb';
const publicationKey = ({completedAt, runId}) => `${completedAt || ''}#${runId}`;

function storageError(error) {
  if (error instanceof ArtifactStoreError) return error;
  if (['RUN_NOT_FOUND', 'RUN_NOT_PUBLISHED'].includes(error.code)) {
    return new ArtifactStoreError(404, 'RUN_NOT_FOUND', 'Tournament run was not found.', {cause: error});
  }
  if (['CORRUPT_EVIDENCE', 'IDENTITY_CONFLICT', 'INVALID_PUBLICATION', 'INVALID_COMPLETION'].includes(error.code)) {
    return new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament run is invalid or incomplete.', {cause: error});
  }
  return new ArtifactStoreError(500, 'ARTIFACT_STORE_UNAVAILABLE',
    'Tournament artifacts are temporarily unavailable.', {cause: error});
}

class DynamoArtifactStore {
  constructor({journal, objectStore, now = Date.now} = {}) {
    if (!journal || !['readPublication', 'readPublishedRun', 'listPublications'].every(
      name => typeof journal[name] === 'function')) {
      throw new TypeError('A publication-capable tournament journal is required');
    }
    this.journal = journal;
    this.objectStore = objectStore;
    this.cachedRun = null;
    this.pendingLoads = new Map();
    this.loadTail = Promise.resolve();
    this.summaryCache = new SummaryCache(256, 30000, now);
  }

  async _manifest(runId) {
    validateRunId(runId);
    let manifest;
    try { manifest = await this.journal.readPublication({runId}); }
    catch (error) { throw storageError(error); }
    if (!manifest) throw new ArtifactStoreError(404, 'RUN_NOT_FOUND', 'Tournament run was not found.');
    if (manifest.schemaVersion !== 1 || manifest.runId !== runId) {
      throw new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament run is invalid or incomplete.');
    }
    return manifest;
  }

  async loadCompletedRun(runId) {
    let manifest;
    try { manifest = await this._manifest(runId); }
    catch (error) {
      if (error.status === 404 || error.status === 422) this.summaryCache.delete(runId);
      throw error;
    }
    const signature = JSON.stringify(manifest);
    if (this.cachedRun?.runId === runId && this.cachedRun.signature === signature) {
      return this.cachedRun.artifacts;
    }
    const key = `${runId}\0${signature}`;
    if (this.pendingLoads.has(key)) return this.pendingLoads.get(key);
    const promise = this.loadTail.then(async () => {
      this.cachedRun = null;
      let loaded;
      try { loaded = await this.journal.readPublishedRun({runId}); }
      catch (error) { throw storageError(error); }
      if (!loaded || !isDeepStrictEqual(loaded.manifest, manifest)) {
        throw new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament run publication changed during validation.');
      }
      let artifacts;
      try {
        const source = loaded.artifacts;
        artifacts = validateTournamentArtifacts({...source,
          rawResults: source.rawResults || source.results}, runId);
      } catch (error) {
        throw new ArtifactStoreError(422, 'INVALID_RUN',
          'Tournament run is invalid or incomplete.', {cause: error});
      }
      artifacts.hasReport = manifest.report !== undefined && manifest.report !== null;
      artifacts.publicationManifest = manifest;
      artifacts.matchContext = buildMatchContext(artifacts);
      this.cachedRun = {runId, signature, artifacts};
      this.summaryCache.set(runId, {signature, summary: toSummary(artifacts)});
      return artifacts;
    });
    this.pendingLoads.set(key, promise);
    this.loadTail = promise.then(() => undefined, () => undefined);
    try { return await promise; }
    catch (error) {
      if (error instanceof ArtifactStoreError && error.status === 422) {
        this.summaryCache.set(runId, {signature, invalid: true});
      }
      throw error;
    }
    finally { if (this.pendingLoads.get(key) === promise) this.pendingLoads.delete(key); }
  }

  async _publicationPage(after, limit) {
    if (typeof this.journal.listPublicationPage === 'function') return this.journal.listPublicationPage({after, limit});
    // Compatibility with injected adapters that expose only full discovery.
    const candidates = (await this.journal.listPublications()).map(row => [publicationKey(row), row])
      .filter(([key]) => after == null || key < after)
      .sort(([left], [right]) => left < right ? 1 : left > right ? -1 : 0).slice(0, limit + 1);
    const hasNext = candidates.length > limit;
    if (hasNext) candidates.pop();
    return {publications: candidates.map(([, row]) => row), nextKey: hasNext ? candidates.at(-1)[0] : null};
  }

  async _publicationSummary(publication) {
    const {runId} = publication;
    const signature = JSON.stringify(publication);
    const cached = this.summaryCache.get(runId);
    if (cached?.signature === signature) return cached.invalid ? null : cached.summary;

    let summary;
    if (typeof this.journal.readPublishedSummary === 'function') {
      const loaded = await this.journal.readPublishedSummary({runId});
      if (isDeepStrictEqual(loaded?.manifest, publication)) summary = toSummary(loaded.artifacts);
    } else {
      const loaded = await this.loadCompletedRun(runId);
      if (isDeepStrictEqual(loaded.publicationManifest, publication)) summary = toSummary(loaded);
    }
    if (!summary) throw new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament publication catalog conflicts with its run.');

    // A concurrent detail validation can reject match rows omitted by the
    // summary. Preserve that result for this manifest's current cache window.
    const latest = this.summaryCache.get(runId);
    if (latest?.signature === signature && latest.invalid) return null;
    this.summaryCache.set(runId, {signature, summary});
    return summary;
  }

  async listRunPage({cursor, limit}) {
    const after = decodeCatalogCursor(cursor, backend, key => typeof key === 'string' && key.length > 0 && Buffer.byteLength(key) <= 1024);
    let publications;
    let nextKey;
    try { ({publications, nextKey} = await this._publicationPage(after, limit)); }
    catch (error) { throw storageError(error); }
    const runs = [];
    for (const publication of publications) {
      try {
        const summary = await this._publicationSummary(publication);
        if (summary) runs.push(summary);
      } catch (error) {
        const safe = storageError(error);
        if (safe.status >= 500) throw safe;
        this.summaryCache.set(publication.runId, {signature: JSON.stringify(publication), invalid: true});
      }
    }
    return {runs: runs.sort(orderSummaries), nextCursor: nextKey == null ? null : encodeCatalogCursor(backend, nextKey)};
  }

  async listRuns() {
    const runs = [];
    let cursor;
    do {
      const page = await this.listRunPage({cursor, limit: 100});
      runs.push(...page.runs);
      cursor = page.nextCursor;
    } while (cursor);
    return runs.sort(orderSummaries);
  }

  async getRun(runId) { return toRunDetail(await this.loadCompletedRun(runId)); }
  async getBracket(runId) { return (await this.loadCompletedRun(runId)).bracket; }
  async getStandings(...args) { return standings.getStandings.apply(this, args); }
  async listMatches(...args) { return matches.listMatches.apply(this, args); }
  async getMatch(...args) { return matches.getMatch.apply(this, args); }
  async getReplayContext(...args) { return matches.getReplayContext.apply(this, args); }

  async getReport(runId) {
    const artifacts = await this.loadCompletedRun(runId);
    if (!artifacts.hasReport) {
      throw new ArtifactStoreError(404, 'REPORT_NOT_FOUND', 'Offline report is not available.');
    }
    if (!this.objectStore || typeof this.objectStore.get !== 'function') {
      throw new ArtifactStoreError(503, 'ARTIFACT_STORE_UNAVAILABLE', 'Report storage is not configured.');
    }
    let body;
    try {
      const reference = artifacts.publicationManifest.report;
      body = verifyObject(await this.objectStore.get(reference), reference);
    } catch (error) { throw storageError(error); }
    return {body, size: body.length, fileName: `${runId}-report.html`, contentType: 'text/html; charset=utf-8'};
  }
}

module.exports = {DynamoArtifactStore, storageError};
