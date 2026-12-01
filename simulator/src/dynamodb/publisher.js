'use strict';

const {isDeepStrictEqual} = require('node:util');
const {renderReport} = require('../report-renderer');
const {validateRunMetadata, validateRunIdentity} = require('../state/contracts');
const {verifyObject} = require('./local-objects');

async function publishRun({journal, identity, objectStore}) {
  if (!objectStore || typeof objectStore.put !== 'function' || typeof objectStore.get !== 'function') {
    throw new TypeError('Publication requires an explicit report object store');
  }
  identity = structuredClone(identity);
  validateRunIdentity(identity);
  const {runId} = identity;
  async function readPublished(verifiedReport) {
    const {manifest, artifacts} = await journal.readPublishedRun({runId});
    validateRunMetadata(artifacts.metadata, identity);
    if (!manifest.report) throw new Error('Existing publication has no immutable report');
    if (!isDeepStrictEqual(manifest.report, verifiedReport)) {
      verifyObject(await objectStore.get(manifest.report), manifest.report);
    }
    return {runId, archived: true, manifest, acceptedResultCount: artifacts.uniqueResultCount,
      checkpoint: artifacts.checkpoint};
  }

  // A completed publication owns its original renderer output. A new version
  // may verify those bytes, but it must never prepare a replacement on retry.
  if (await journal.readPublication({runId})) return readPublished();

  const state = await journal.readRun({identity});
  if (state.control.status !== 'completed') throw new Error('Publication requires canonical completed state');
  const bytes = Buffer.from(renderReport(state.artifacts, {generatedAt: state.artifacts.metadata.completedAt}), 'utf8');
  const report = await objectStore.put(bytes);
  verifyObject(bytes, report);
  verifyObject(await objectStore.get(report), report);
  try { await journal.publish({identity, report}); }
  catch (error) {
    // A concurrent publisher may have sealed a verified report from another
    // renderer before our transaction. Honor its immutable publication.
    if (error.code !== 'PUBLICATION_CONFLICT') throw error;
    return readPublished();
  }
  return readPublished(report);
}

module.exports = {publishRun};
