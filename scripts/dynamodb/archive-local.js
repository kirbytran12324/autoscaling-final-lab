'use strict';

const {importCompletedRun, exportCompletedRun} = require('../../simulator/src/dynamodb/migration');
const {createJournalFromEnvironment} = require('../../simulator/src/dynamodb/runtime');
const {createObjectStoreFromEnvironment} = require('../../simulator/src/dynamodb/object-store');

const USAGE = 'node scripts/dynamodb/archive-local.js import --state-root <source> --run-id <id>\n' +
  'node scripts/dynamodb/archive-local.js export --destination-root <new-output-root> --run-id <id>\n' +
  'Requires DYNAMODB_LOCAL_ENDPOINT, DYNAMODB_TABLE_NAME, AWS_REGION and optional DYNAMODB_LOCAL_OBJECT_ROOT.\n';

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === '--help') return {help: true};
  const [command, ...rest] = argv;
  if (!['import', 'export'].includes(command)) throw new Error('Choose import or export; use --help for syntax');
  const pathOption = command === 'import' ? '--state-root' : '--destination-root';
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]; const value = rest[index + 1];
    if (![pathOption, '--run-id'].includes(name) || values[name] || !value || value.startsWith('--')) {
      throw new Error('Invalid or duplicate archive argument; use --help for syntax');
    }
    values[name] = value;
  }
  if (!values[pathOption] || !values['--run-id']) throw new Error('Archive path and run ID are required');
  return {command, runId: values['--run-id'],
    ...(command === 'import' ? {stateRoot: values[pathOption]} : {destinationRoot: values[pathOption]})};
}

async function runLocalArchiveCli(argv = process.argv.slice(2), environment = process.env) {
  const options = parseArguments(argv);
  if (options.help) return {help: USAGE};
  const endpoint = new URL(environment.DYNAMODB_LOCAL_ENDPOINT || 'invalid:');
  if (endpoint.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('Archive commands require an explicit HTTP loopback DynamoDB Local endpoint');
  }
  if (environment.TOURNAMENT_REPORT_BUCKET) throw new Error('Local archive commands cannot write to a cloud report bucket');
  const runtime = createJournalFromEnvironment({...environment, TOURNAMENT_STORAGE_BACKEND: 'dynamodb'});
  let objects;
  try {
    objects = createObjectStoreFromEnvironment(environment);
    return await (options.command === 'import' ? importCompletedRun : exportCompletedRun)({
      ...options, journal: runtime.journal, objectStore: objects.objectStore,
    });
  } finally { runtime.close(); objects?.close(); }
}

if (require.main === module) runLocalArchiveCli().then(result => {
  process.stdout.write(result.help || `${JSON.stringify(result)}\n`);
}, error => { process.stderr.write(`${error.code || 'ARCHIVE_ERROR'}: ${error.message}\n`); process.exitCode = 1; });

module.exports = {parseArguments, runLocalArchiveCli};
