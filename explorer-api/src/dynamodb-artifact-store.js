'use strict';

const {isDeepStrictEqual} = require('node:util');
const {validateTournamentArtifacts} = require('../../simulator/src/report-loader');
const {ArtifactStoreError} = require('./errors');
const {validateRunId} = require('./store/contracts');
const {buildMatchContext} = require('./store/context');
const {toSummary, toRunDetail} = require('./store/projections');
const standings = require('./store/standings');
const matches = require('./store/matches');
const {verifyObject} = require('../../simulator/src/dynamodb/local-objects');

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
  constructor({journal, objectStore} = {}) {
    if (!journal || !['readPublication', 'readPublishedRun', 'listPublications'].every(
      name => typeof journal[name] === 'function')) {
      throw new TypeError('A publication-capable tournament journal is required');
    }
    this.journal = journal;
    this.objectStore = objectStore;
    this.cachedRun = null;
    this.pendingLoads = new Map();
    this.loadTail = Promise.resolve();
    this.summaryCache = new Map();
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
    const manifest = await this._manifest(runId);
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

  async listRuns() {
    let publications;
    try { publications = await this.journal.listPublications(); }
    catch (error) { throw storageError(error); }
    const summaries = [];
    for (const publication of publications) {
      try {
        const manifest = await this._manifest(publication.runId);
        if (!isDeepStrictEqual(publication, manifest)) {
          throw new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament publication catalog conflicts with its run.');
        }
        const signature = JSON.stringify(manifest);
        const cached = this.summaryCache.get(publication.runId);
        if (cached?.signature === signature) {
          if (!cached.invalid) summaries.push(cached.summary);
        } else if (typeof this.journal.readPublishedSummary === 'function') {
          let loaded;
          try { loaded = await this.journal.readPublishedSummary({runId: publication.runId}); }
          catch (error) { throw storageError(error); }
          if (!isDeepStrictEqual(loaded?.manifest, manifest)) {
            throw new ArtifactStoreError(422, 'INVALID_RUN', 'Tournament run publication changed during validation.');
          }
          // Detail validation also inspects match rows, which the keyed summary omits.
          const latest = this.summaryCache.get(publication.runId);
          if (latest?.signature === signature && latest.invalid) continue;
          const summary = toSummary(loaded.artifacts);
          this.summaryCache.set(publication.runId, {signature, summary});
          summaries.push(summary);
        } else {
          summaries.push(toSummary(await this.loadCompletedRun(publication.runId)));
        }
      } catch (error) {
        if (!(error instanceof ArtifactStoreError) || error.status >= 500) throw error;
      }
    }
    return summaries.sort((left, right) => right.completedAt.localeCompare(left.completedAt) ||
      left.runId.localeCompare(right.runId));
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
