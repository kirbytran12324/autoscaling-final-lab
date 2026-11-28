'use strict';

const {createHash} = require('node:crypto');
const {renderReport} = require('../report-renderer');

async function publishRun({journal, identity, objectStore}) {
  if (!objectStore || typeof objectStore.put !== 'function' || typeof objectStore.get !== 'function') {
    throw new TypeError('Publication requires an explicit report object store');
  }
  const state = await journal.readRun({identity});
  if (state.control.status !== 'completed') throw new Error('Publication requires canonical completed state');
  const bytes = Buffer.from(renderReport(state.artifacts, {generatedAt: state.artifacts.metadata.completedAt}), 'utf8');
  const report = await objectStore.put(bytes);
  const stored = await objectStore.get(report);
  if (!Buffer.isBuffer(stored) || stored.length !== bytes.length ||
      createHash('sha256').update(stored).digest('hex') !== createHash('sha256').update(bytes).digest('hex')) {
    throw new Error('Report object failed verification');
  }
  const manifest = await journal.publish({identity, report});
  const published = await journal.readPublishedRun({runId: identity.runId});
  return {runId: identity.runId, archived: true, manifest,
    acceptedResultCount: published.artifacts.uniqueResultCount,
    checkpoint: published.artifacts.checkpoint};
}

module.exports = {publishRun};
