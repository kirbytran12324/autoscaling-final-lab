'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {resolve} = require('node:path');
const {loadTournamentArtifacts, validateTournamentArtifacts} = require('../src/report-loader');

const runId = 'sample-32-002';
const stateRoot = resolve(__dirname, '../../evidence/tournaments');
function input(artifacts) {
  return {metadata: artifacts.metadata, roster: artifacts.roster, rawResults: artifacts.results,
    checkpoint: artifacts.checkpoint, standings: artifacts.standings,
    bracket: artifacts.bracket, failures: artifacts.failures};
}

test('pure completed validation matches the filesystem loader without temporary files', async () => {
  const loaded = await loadTournamentArtifacts({stateRoot, runId});
  const {runDirectory, ...expected} = loaded;
  assert.deepEqual(validateTournamentArtifacts(input(loaded), runId), expected);
  assert.equal(expected.uniqueResultCount, 146);
});

test('pure completed validation rejects incomplete, mismatched and diagnostic evidence', async () => {
  const loaded = await loadTournamentArtifacts({stateRoot, runId});
  for (const mutate of [
    data => { data.metadata.status = 'running'; data.metadata.completedAt = null; },
    data => data.rawResults.pop(),
    data => { data.rawResults[0].seed[0] ^= 1; },
    data => { data.checkpoint.acceptedResultCount--; },
    data => { data.roster.rosterHash = '0'.repeat(64); },
    data => { data.failures = [{schemaVersion: 1, runId: 'wrong'}]; },
  ]) {
    const data = structuredClone(input(loaded));
    mutate(data);
    assert.throws(() => validateTournamentArtifacts(data, runId));
  }
  assert.throws(() => validateTournamentArtifacts(input(loaded), 'wrong-run'));
});
