# AWS tournament persistence and local verification

The application backend in `simulator/src/dynamodb` implements immutable initialization, per-run ownership epochs,
group/knockout acceptance, durable round barriers, resumable completion and
validated publication. It reuses the existing catalog, tournament planners,
deterministic comparison and strict completed-run validators. The standard
simulator image provides the runner and publisher commands for both backends.
The explorer and control API select database mode through explicit configuration.
Filesystem mode is the default.
There is no automatic fallback, dual writing or mid-run backend switching.

Read the [storage contract](aws-metronome-persistence-contract.md)
for the access matrix, authority, atomic boundaries, concrete keys and failure
review. The [Terraform planning handoff](aws-metronome-terraform-planning.md)
contains disabled infrastructure preparation and the remaining cloud gates.

## Run the local contract tests

Use Node.js 24 and install the simulator dependencies.

```powershell
npm ci --prefix simulator --omit=optional --ignore-scripts
```

With Docker Desktop running and Node 24 active, this command owns a disposable
in-memory database on a random loopback port, runs persistence/migration and
explorer checks, then stops only its own database container:

```powershell
node scripts/dynamodb/check.mjs
```

To check the packaged runtime, pass the two locally built image tags:

```powershell
node scripts/dynamodb/check.mjs metronome-simulator:local metronome-explorer:local
```

The checks use recorded sample outputs instead of starting a tournament. Review
the test output for platform-specific security skips. For a manually managed
database, use the commands below instead.

Run AWS DynamoDB Local on this computer, without persistent data. For example,
after checking that Docker Desktop is running:

```powershell
docker run --rm --name metronome-dynamodb-local -p 127.0.0.1:18765:8000 amazon/dynamodb-local:3.3.2 -jar DynamoDBLocal.jar -inMemory -sharedDb -disableTelemetry
```

Alternatively, download the local distribution using
[AWS's instructions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.DownloadingAndRunning.html),
verify its published checksum, and run it with Java 17 or newer:

```powershell
java '-Djava.library.path=./DynamoDBLocal_lib' -jar DynamoDBLocal.jar -inMemory -sharedDb -port 18765 -disableTelemetry
```

Keep downloaded runtimes outside tracked source, for example in ignored
`.validation/`. In a second terminal, from the repository root:

```powershell
$env:DYNAMODB_LOCAL_ENDPOINT = 'http://127.0.0.1:18765'
node --test 'simulator/test/dynamodb/*.test.js'
Remove-Item Env:DYNAMODB_LOCAL_ENDPOINT
```

Tests reject non-loopback endpoints, use fixed fake signing values rather than
account credentials, create a randomly named local test table, and remove only
that test-created table. They copy bounded fixture inputs in memory and perform
no battle simulations. Fault injection wraps the actual local database client;
it does not substitute a mock transaction engine. A missing endpoint explicitly
skips the integration suite; that output is not database validation. An explicit
but unavailable endpoint fails the suite.

## Internal API

`simulator/src/dynamodb/journal.js` exports `DynamoTournamentJournal`. Supply an explicit table name
and an AWS SDK v3 `DynamoDBDocumentClient` with bounded request timeouts and SDK
retry policy. The package never discovers a table, creates a production client,
provisions a resource by itself. `runtime.js` separately creates an explicit
SDK client. Cloud mode uses the default short-lived workload identity chain;
an explicit loopback test endpoint uses fixed fake signing values.

- `initialize({identity, roster, startedAt})` validates and atomically creates
  metadata, roster and control, or compares an existing immutable initialization.
- `claimOwnership({identity, expectedEpoch, ownerId})` compares an epoch and
  grants a new process incarnation; repeat the same claim to resolve uncertainty.
- `acceptGroupResult({identity, ownership, request, result})` checks the frozen
  deterministic schedule and commits an absent result with its fenced counter.
  It returns the original record and `accepted` or `existing` disposition.
- `readRun({identity})` returns validated metadata, roster, accepted records in
  acceptance order, optional checkpoint hint, control and terminal status.
- `saveCheckpoint({identity, ownership, checkpoint})` saves a fenced progress hint;
  it cannot create accepted work or authorize advancement.
- `acceptResult(...)` additionally validates knockout order and series progress.
- `planKnockoutWave(...)` reuses a previously validated round while CONTROL
  still matches the ownership and accepted-result state. The runner rebuilds
  from the durable journal on recovery and round transitions.
- `advanceBarrier(...)` commits validated prior-round evidence before new-round
  acceptance can succeed.
- `finalize(...)` freezes acceptance, writes immutable derived chunks and
  validates canonical completion before the completed transition.
- `publish(...)`, `readPublishedRun(...)` and `listPublications()` implement
  immutable visibility and independently validated archive reads.
- `readPublishedSummary(...)` checks the completed seal and the hashed
  documents used by discovery through keyed reads. Full archive loads validate
  the accepted match records as well.

`PERSISTENCE_UNCERTAIN` requires stopping scheduling and resolving/repeating the
same operation. `OWNERSHIP_LOST` requires the old process to stop.
`DETERMINISM_CONFLICT` means a current owner preserved the original accepted
result and durably failed the run. Corrupt evidence is preserved and rejected.
Completion alone does not make a run public. Publication and the explorer's
independent validation must both succeed.

`JOURNAL_CAPACITY_EXCEEDED` rejects a new result before it exceeds the configured
recovery read budget. Default budget: 128 MiB, including a 16 MiB header/artifact
reservation. The accepted-byte charge is maintained atomically with each result
and independently checked on recovery; no records are truncated to meet a bound.

Verification uses Node 24.20.0 and DynamoDB Local 3.3.2, including all 146 sample
group/knockout records and injected failures without running simulations. See the
[implementation plan](aws-metronome-implementation-plan.md) for the
filesystem regression results and remaining validation gates.

Local tests exercise transaction/condition semantics and injected application
failures. Real DynamoDB durability, IAM, throughput, service retries, backups,
network behavior and recovery across availability zones remain unverified.

The local Linux image builds measured 592 to 463 MB for the simulator and 670
to 463 MB for the explorer using Docker's image size. Both omit optional npm
packages and Pokémon Showdown JavaScript source maps. The explorer now copies
installed dependencies from a separate stage, leaving the npm cache behind.
Stack traces from Showdown in these images point to the compiled JavaScript.
The resulting images passed 339 simulator and filesystem tests, 52 DynamoDB
tests, and all 40 explorer tests. The host-side Windows check also passed all
52 DynamoDB tests and 39 explorer tests, with one symbolic-link test skipped.

## Explicit runtime and migration commands

Cloud configuration uses `TOURNAMENT_STORAGE_BACKEND=dynamodb`,
`DYNAMODB_TABLE_NAME`, `AWS_REGION` and `TOURNAMENT_REPORT_BUCKET`. The generated
Jobs also retain the frozen run identity, simulator URL and concurrency. Use the
separate runner/publisher ServiceAccounts described in
[tournament controls](tournament-controls.md).

Build the standard simulator image from the simulator context.

```powershell
docker build -t metronome-simulator:local simulator
```

Its default command serves the simulator. Jobs invoke `node src/runner-cli.js`
or `node src/publish-cli.js`. In DynamoDB mode both support `--check-config`
without accessing the database or starting a run. The runner uses the shared
stage loop and acceptance queue. The selected backend handles durable writes,
recovery checks and finalization.

Local archive import/export requires an explicit loopback database and
`DYNAMODB_LOCAL_OBJECT_ROOT` when preserving HTML. For an already-running local
database, configure its endpoint, table name and Region, then use:

```powershell
node scripts/dynamodb/archive-local.js import --state-root evidence/tournaments --run-id sample-32-002
node scripts/dynamodb/archive-local.js export --destination-root .validation/exported-tournaments --run-id sample-32-002
```

The table must already exist. Import validates and fingerprints the source,
preserves it, and keeps partial imports private. An immutable import marker
prevents ordinary runners from taking over an interrupted import. Export first
creates a run directory with a complete manifest, then stages and flushes each
file before publishing its final name. The completed metadata is published
last. Retry against the same destination to fill missing files. Conflicting
existing bytes are preserved, including partial final files from older exports.
The destination filesystem must support hard links within the export root.
Archives with duplicate raw result rows are rejected before initialization.

Full-size migration and read performance still need measurement. Recovery and
round barriers validate the full journal, and group writes read the immutable
roster.
