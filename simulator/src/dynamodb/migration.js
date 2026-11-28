'use strict';

const {createHash, randomUUID} = require('node:crypto');
const {lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink} = require('node:fs/promises');
const {dirname, resolve, join} = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {loadTournamentArtifacts, validateTournamentArtifacts, REQUIRED_FILES} = require('../report-loader');
const {identityFromMetadata} = require('../artifacts/common');
const {validateRunId} = require('../state/contracts');
const {atomicCreateFile} = require('../state/json-files');
const {verifyObject, MAX_OBJECT_BYTES} = require('./local-objects');

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
function migrationError(code, message, cause) {
  return Object.assign(new Error(message, cause ? {cause} : undefined), {code});
}
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function canonicalInput(artifacts) {
  return {metadata: artifacts.metadata, roster: artifacts.roster,
    rawResults: artifacts.rawResults || artifacts.results, checkpoint: artifacts.checkpoint,
    standings: artifacts.standings, bracket: artifacts.bracket, failures: artifacts.failures || []};
}
function archiveFingerprint(input, report) {
  return sha256(JSON.stringify({schemaVersion: 1, artifacts: input,
    report: report ? {sha256: sha256(report), size: report.length} : null}));
}

async function sourceFiles(stateRoot, runId) {
  const directory = resolve(stateRoot, 'runs', runId);
  for (const path of [resolve(stateRoot), resolve(stateRoot, 'runs'), directory]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw migrationError('UNSAFE_ARCHIVE', 'Archive source must use regular directories');
    }
  }
  const files = {};
  let total = 0;
  for (const name of [...REQUIRED_FILES, 'failures.jsonl', 'report.html']) {
    let info;
    try { info = await lstat(join(directory, name)); }
    catch (error) {
      if (error.code === 'ENOENT' && !REQUIRED_FILES.includes(name)) continue;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink()) throw migrationError('UNSAFE_ARCHIVE', 'Archive artifact must be a regular file');
    total += info.size;
    if (total > MAX_ARCHIVE_BYTES || name === 'report.html' && info.size > MAX_OBJECT_BYTES) {
      throw migrationError('ARCHIVE_TOO_LARGE', 'Archive exceeds the explicit local migration bounds');
    }
    const bytes = await readFile(join(directory, name));
    if (bytes.length !== info.size) throw migrationError('SOURCE_CHANGED', 'Archive changed during inspection');
    files[name] = {size: bytes.length, sha256: sha256(bytes)};
  }
  return files;
}

async function loadCompletedSource({stateRoot, runId}) {
  validateRunId(runId);
  if (typeof stateRoot !== 'string' || stateRoot.trim() === '') throw new TypeError('Source stateRoot is required');
  const before = await sourceFiles(stateRoot, runId);
  const artifacts = await loadTournamentArtifacts({stateRoot, runId});
  if (artifacts.duplicateMatchIdCount !== 0) {
    throw migrationError('UNSUPPORTED_DUPLICATES',
      'This importer requires unique raw result rows; duplicate diagnostics cannot be silently discarded');
  }
  const report = before['report.html'] ? await readFile(resolve(stateRoot, 'runs', runId, 'report.html')) : undefined;
  const after = await sourceFiles(stateRoot, runId);
  if (!isDeepStrictEqual(before, after) || report && sha256(report) !== after['report.html'].sha256) {
    throw migrationError('SOURCE_CHANGED', 'Archive changed during validation');
  }
  const input = canonicalInput(artifacts);
  return {artifacts, input, report, files: after, fingerprint: archiveFingerprint(input, report)};
}

async function importCompletedRun({journal, stateRoot, runId, objectStore, ownerId = `import-${randomUUID()}`}) {
  const source = await loadCompletedSource({stateRoot, runId});
  if (source.report && (!objectStore || typeof objectStore.put !== 'function' || typeof objectStore.get !== 'function')) {
    throw migrationError('REPORT_STORE_REQUIRED', 'A configured object store is required to preserve this archive report');
  }
  const identity = identityFromMetadata(source.input.metadata);
  const importSource = {schemaVersion: 1, sha256: source.fingerprint};
  const run = await journal.initialize({identity, roster: source.input.roster,
    startedAt: source.input.metadata.startedAt, importSource});
  if (!isDeepStrictEqual(run.metadata.importSource, importSource)) {
    throw migrationError('IMPORT_CONFLICT', 'Existing run is not the same explicitly initialized archive import');
  }
  const records = source.input.rawResults;
  if (run.acceptedRecords.some((record, index) => !isDeepStrictEqual(record, records[index]))) {
    throw migrationError('IMPORT_CONFLICT', 'Stored accepted evidence differs from the source archive');
  }
  let ownership;
  if (['running', 'sealing'].includes(run.control.status)) {
    ownership = await journal.claimOwnership({identity, expectedEpoch: run.control.epoch, ownerId});
  }
  if (run.control.status === 'running') {
    for (let index = run.acceptedRecords.length; index < records.length; index++) {
      const record = records[index];
      const request = {matchId: record.matchId, pokemon1: record.pokemon1,
        pokemon2: record.pokemon2, seed: record.seed, maxTurns: 100};
      await journal.acceptResult({identity, ownership, request, result: record});
    }
  }
  const report = source.report ? await objectStore.put(source.report) : undefined;
  if (report) {
    verifyObject(source.report, report);
    verifyObject(await objectStore.get(report), report);
  }
  await journal.finalize({identity, ownership, completedAt: source.input.metadata.completedAt,
    artifacts: source.input});
  const manifest = await journal.publish({identity, report});
  return {schemaVersion: 1, runId, acceptedResultCount: source.artifacts.uniqueResultCount,
    sourceSha256: source.fingerprint, sourceFiles: source.files, manifest};
}

async function statIfPresent(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return undefined;
}

async function writeImmutable(path, body, temporaryDirectory) {
  if (!await statIfPresent(path)) {
    try { return await atomicCreateFile(path, body, {mode: 0o600, temporaryDirectory}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || !Buffer.from(body).equals(await readFile(path))) {
    throw migrationError('EXPORT_CONFLICT', 'Existing export evidence differs; it was preserved');
  }
}

async function reserveExportDirectory(directory, marker, body) {
  if (await statIfPresent(directory)) return;
  // Move a marked directory into place in one step. Any interrupted staging
  // files sit alongside run directories so a retry can still inspect the run.
  const staging = await mkdtemp(join(dirname(directory), '.metronome-export-'));
  const stagedMarker = join(staging, marker);
  let published = false;
  try {
    await atomicCreateFile(stagedMarker, body, {mode: 0o600});
    if (await statIfPresent(directory)) return;
    try {
      await rename(staging, directory);
      published = true;
    } catch (error) {
      if (!await statIfPresent(directory)) throw error;
    }
  } finally {
    if (!published) {
      try { await unlink(stagedMarker); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await rmdir(staging);
    }
  }
}

async function exportCompletedRun({journal, runId, destinationRoot, objectStore}) {
  validateRunId(runId);
  if (typeof destinationRoot !== 'string' || destinationRoot.trim() === '') throw new TypeError('destinationRoot is required');
  const published = await journal.readPublishedRun({runId});
  const input = canonicalInput(published.artifacts);
  const artifacts = validateTournamentArtifacts(input, runId);
  let report;
  if (published.manifest.report) {
    if (!objectStore || typeof objectStore.get !== 'function') {
      throw migrationError('REPORT_STORE_REQUIRED', 'Report object storage is required for a complete export');
    }
    report = verifyObject(await objectStore.get(published.manifest.report), published.manifest.report);
  }
  const files = new Map([
    ['roster.json', `${JSON.stringify(input.roster)}\n`],
    ['results.jsonl', input.rawResults.map(record => JSON.stringify(record)).join('\n') + '\n'],
    ['checkpoint.json', `${JSON.stringify(input.checkpoint)}\n`],
    ['standings.json', `${JSON.stringify(input.standings)}\n`],
    ['bracket.json', `${JSON.stringify(input.bracket)}\n`],
  ]);
  if (input.failures.length) files.set('failures.jsonl', input.failures.map(record => JSON.stringify(record)).join('\n') + '\n');
  if (report) files.set('report.html', report);
  // Completed metadata is the final visibility boundary. Every other artifact
  // is flushed first; interrupted exports remain rejected by normal discovery.
  files.set('run-metadata.json', `${JSON.stringify(input.metadata)}\n`);
  const manifest = {schemaVersion: 1, runId, acceptedResultCount: artifacts.uniqueResultCount,
    sourceSha256: archiveFingerprint(input, report),
    files: Object.fromEntries([...files].map(([name, body]) => [name,
      {sha256: sha256(body), size: Buffer.byteLength(body)}]))};
  const root = resolve(destinationRoot);
  await mkdir(join(root, 'runs'), {recursive: true});
  for (const path of [root, join(root, 'runs')]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw migrationError('UNSAFE_ARCHIVE', 'Export root must use regular directories');
  }
  const runs = join(root, 'runs');
  const directory = join(runs, runId);
  const marker = '.metronome-export.json';
  await reserveExportDirectory(directory, marker, `${JSON.stringify(manifest)}\n`);
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw migrationError('EXPORT_CONFLICT', 'Export destination is unsafe');
  let existing;
  try {
    const markerPath = join(directory, marker);
    const markerInfo = await lstat(markerPath);
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) throw new Error('Export marker must be a regular file');
    existing = JSON.parse(await readFile(markerPath, 'utf8'));
  } catch (cause) {
    throw migrationError('EXPORT_CONFLICT', 'Existing directory is not this export; it was preserved', cause);
  }
  if (!isDeepStrictEqual(existing, manifest)) throw migrationError('EXPORT_CONFLICT', 'Existing export identifies different evidence');
  const unexpected = (await readdir(directory)).some(name => name !== marker && !files.has(name));
  if (unexpected) throw migrationError('EXPORT_CONFLICT', 'Existing export contains unrelated files');
  for (const [name, body] of files) await writeImmutable(join(directory, name), body, runs);
  await loadTournamentArtifacts({stateRoot: root, runId});
  return manifest;
}

module.exports = {importCompletedRun, exportCompletedRun, loadCompletedSource, canonicalInput, archiveFingerprint};
