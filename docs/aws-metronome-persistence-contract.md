# AWS Metronome persistence contract

Design and implementation checkpoint: November 6, 2026. This is additive to the
existing [filesystem contract](runner-state-contract.md). Local implementation
now covers complete tournament recovery, explicit AWS runner/publisher commands,
validated publication, explorer reads and bounded migration tooling. Filesystem
and Azure remain available, and filesystem remains the deployment default.
Browser and public HTTP contracts are preserved. Infrastructure work stops at
the [Terraform planning handoff](aws-metronome-terraform-planning.md).

## Phase 0: verified current boundaries

The graph project `autoscaling-final-lab-local` points to this checkout. Its
October 15 generation reported changed file metadata for the relied-on paths;
the inventory below was checked against current source, not graph freshness.

| Responsibility | Current source boundary |
| --- | --- |
| Identity, lifecycle, orphan rejection | `simulator/src/state/lifecycle.js`, `state/contracts.js` |
| Immutable roster and hash | `state/roster.js`, `state/contracts.js`, `runner/roster.js` |
| Flushed accepted log, canonical duplicate comparison | `state/result-log.js`, `deterministic-result.js` |
| Serialized acceptance, result before checkpoint | `runner/acceptance.js`, `runner/group-executor.js`, `runner/knockout-executor.js` |
| Schedule validation and barriers | `runner/group-recovery.js`, `runner/knockout-recovery.js`, `runner/orchestrator.js` |
| Strict completed artifact validation | `simulator/src/artifacts/loader.js` and its validators |
| Archive reads and query projections | `explorer-api/src/artifact-store.js`, `src/store/*` |
| Control admission and publication | Existing Kubernetes registry/reservation and staged filesystem publisher, as described in `tournament-controls.md` |

The current runner persists through file helpers, including direct executor
writes. Its injected append/write functions do not constitute a transactional
database interface. Do not implement database mode by pretending a filesystem
path is a table item. RWOP/process controls remain filesystem writer protection;
database ownership requires conditions on the accepted-write transaction itself.

Measured committed evidence, streamed without modification:

| Fixture | Entrants | Unique accepted results | JSONL bytes | Compact roster bytes |
| --- | ---: | ---: | ---: | ---: |
| sample-32-001 | 32 | 144 | 57,537 | 2,877 |
| sample-32-002 | 32 | 146 | 58,383 | 2,875 |
| full-1025-001 | 1,025 | 130,969 | 52,139,358 | 86,485 |
| full-1025-002 | 1,025 | 130,975 | 52,155,227 | 86,483 |
| full-1025-003 | 1,025 | 130,968 | 52,155,714 | 86,485 |

Individual compact result records are 380-414 bytes across these fixtures.
`full-1025-001` standings are 254,354 bytes, bracket 97,769 bytes and report
30,966,540 bytes. These measurements support one bounded roster JSON item, one
item per result, and separate report/export objects. They do not establish
production capacity or permit embedding the whole journal in one item.
Use copied `sample-32-002` inputs for bounded tests; never run a full tournament
to construct this baseline or rewrite committed evidence.

The existing strict validator confirmed `sample-32-002`: 146 unique results,
champion Kyogre, roster hash
`3605d9172fe2e9082af58de7b98cd7796e5ed908bcdaab2ca8c3b448d3a1e27b`,
and sorted deterministic-result SHA-256
`4dadbabd695b6947334ac2e0ef8060208aa16749a7694d07dde60d969fdf9cff`.
The baseline release workflow still builds and tests images before conditional
GHCR publication and digest recording (`.github/workflows/ci.yaml`); Azure and
existing Kubernetes overlays are retained. No workload/backend selection changed.

## Phase 1: operations before keys

| Required operation | Authority and atomic boundary | Consistency |
| --- | --- | --- |
| Initialize run | Create immutable metadata, exact hashed roster and initial control together; all absent or all committed | Transaction; compare existing identity and exact roster on retry |
| Claim/handover ownership | Compare expected epoch, advance epoch and bind a unique process incarnation | Conditional control update; strongly read to resolve a lost response |
| Accept validated scheduled result | Check current owner/epoch, running state and expected journal count; insert absent match and advance count/revision together | Transaction; never upsert a result |
| Repeat acceptance | Return first stored record if deterministic fields match; operational fields may differ | Strong base-table read, validate stored evidence |
| Reject reproducibility conflict | Preserve original result; current owner durably fails control before returning conflict | Fenced conditional control update; ambiguous failure stops caller |
| Read recovery state | Read identity, roster, all results and optional hint; validate hashes, schedule, sequences and counts | Strong base-table reads, control revision before/after entire read; retry changed snapshot |
| Save progress hint | Current owner persists progress at the existing mode cadence and at stage/drain boundaries | Fenced transaction separate from acceptance; recovery derives progress from accepted records |
| Reconstruct/advance round | Revalidate all accepted results and require complete prior round before new assignments | Shared deterministic logic and durable hashed barrier proof |
| Seal completion | Freeze further acceptance, validate complete canonical run, persist immutable manifest, publish only after validation | Fenced state transition then separate immutable publication transaction |
| Read completed run | Require publication manifest, verify canonical records and derived artifacts independently | Immutable sealed snapshot; shared pure strict validators |
| Export/import/report | Versioned counts/hashes, immutable object references; imports invisible until validated publication | No implied transaction between S3 and DynamoDB; partial imports remain private |

Operational logs, metrics, failure diagnostics, cached standings and checkpoint
counts never authorize acceptance, reconstruct results or prove completion.

### Authority, comparison and ownership

Immutable identity includes every existing `RUN_IDENTITY_FIELDS` value: run ID,
mode, tournament seed, rule version, simulator version, simulator image and frozen
runner concurrency. Preserve the roster's exact entrant order, roster seed and
hash; resolve entrants against the pinned catalog. Metadata timestamps from the
first initialization survive identical retries. A changed identity or roster is
an error, not a new initialization. Schema and payload validation fail closed.

The first result stored for a match is authoritative. Reuse the existing
`haveSameDeterministicResult` comparison, including protocol hash; `servedBy` and
`durationMs` may differ on retry. Retain the original operational observations.
New results include a version 1 digest of the spectator transcript. Compare it when both results carry it. Older evidence retains its original fields.
Counts and acceptance sequence are maintained atomically for snapshot integrity;
recovery still validates actual records against the schedule and recomputes
progress. A count or checkpoint alone never proves a match exists.

The group runner advances the contiguous schedule position as gaps close. A
result is durable before the runner emits progress. The stored checkpoint can
lag the live view between writes and remains a recovery hint.

Group acceptance reuses the validated immutable schedule for the same owner
epoch. Each acceptance still strongly reads CONTROL and uses the existing
transaction fence. Recovery and publication read and validate the journal
independently. Exhausted transient simulator retries drain successful in-flight requests and leave the journal `running`. Exit code 75 signals that the same run can resume after the simulator recovers. Terminal request failures still record the match ID and bounded error details using the ownership fence.

After validating a stable journal and its durable round barrier, the runner
can reuse the current knockout round in process. A strongly consistent CONTROL
read checks owner, epoch, round and accepted counters before reuse. The
acceptance transaction still fences the owner and round, checks the expected
count and creates the match conditionally. A confirmed commit advances series
progress in memory. Recovery, round transitions, and uncertain writes rebuild
from the journal. Checkpoint-only revision changes keep the same accepted set.
The first result in a new round triggers reconstruction if the cached round
has no remaining games, including when an archive importer submits results
directly to the journal.

Use explicit monotonically increasing ownership epochs, without a time lease or
TTL. The caller supplies an expected epoch and a new unique incarnation ID for
each handover, reusing that ID when resolving the same request. No clock can
silently authorize takeover. A future control coordinator must serialize
handover, enforce the global singleton reservation across runs, and reconcile
Job termination. This slice fences one run, not global run admission. Every
accepted write checks owner ID and epoch in its transaction, including requests
that began before handover. A successful handover prevents the old epoch from
committing subsequent writes. An old response can report an already durable
result; that observation grants no new write authority.

### Proposed keys and concrete example

One regional table with string `pk` and `sk`, no GSI required for the journal:

| pk | sk | Contents |
| --- | --- | --- |
| `RUN#sample-32-002` | `META` | schema 1; immutable metadata JSON payload |
| `RUN#sample-32-002` | `ROSTER` | schema 1; immutable roster JSON payload |
| `RUN#sample-32-002` | `CONTROL` | schema 1; status, ownerId, epoch, revision, acceptedCount, acceptedBytes |
| `RUN#sample-32-002` | `MATCH#group-A-000001` | schema 1; acceptance sequence and original result JSON payload |
| `RUN#sample-32-002` | `CHECKPOINT` | schema 1; optional progress JSON payload |

JSON strings bound item size explicitly and preserve existing JSON field types;
envelopes remain queryable. Reject payloads over 350 KiB before any write,
leaving headroom below DynamoDB's 400 KiB item limit. Reject oversize identity or
roster rather than truncating it. Split future derived artifacts when needed;
never force a report or unbounded bracket/results array into an item.

CONTROL also maintains the sum of UTF-8 serialized MATCH envelope bytes in
`acceptedBytes`, updated in the same transaction as the record/count. Acceptance
checks the configured recovery byte budget before writing. Reserve 16 MiB for
bounded headers, hints, completion chunks and barriers, including nested JSON
escaping overhead. Default total read budget is 128 MiB.
Recovery independently
recomputes the byte sum. An oversized journal must fail before the next
acceptance, never accept an unreadable result and later silently truncate it.
This budget is a local resource bound, not an AWS capacity or cost estimate.

For a fresh local journal using the copied `sample-32-002` identity and roster,
`group-A-000001` is Snorlax versus Blastoise with seed
`[48906,52980,4687,23748]`. Blastoise wins as `p2` in four turns with natural
termination, simulator `pokemon-showdown@0.11.11`, and protocol hash
`6284259b96419e5536b3bd46db3bdfad37f3830f82975d874a189775019d4d41`.
Owner `process-A`, epoch 1, acceptedCount 0 receives that validated result.
One transaction updates CONTROL to count 1/revision + 1
only if owner/epoch/status/count still match, and puts the match with sequence 1
only if `attribute_not_exists(pk)`. Either both occur or neither occurs.
If its response disappears, strongly read the immutable match. Identical
deterministic data resolves success without incrementing again; a different
protocol hash fails the run without replacing the first result. If no result
is observed, report uncertainty or retry the same conditional operation; an
absence is not proof that an in-flight request cannot commit later. The
absence condition and count compare prevent two late requests from double
counting. Bounded retries handle concurrent count/transaction contention.

After an explicit compare-and-swap handover from epoch 1 to epoch 2 and
`process-B`, a new match from `process-A` fails the CONTROL condition even if
its simulator response is valid. Epoch 1 cannot mark the run failed or write
checkpoints either. Do not use a GSI, telemetry, or a read-then-unconditional
write as the ownership decision.

Fencing takes precedence for stale attempts: only an authorized current-owner
comparison can durably fail a run for a conflict. If handover wins before the
failure update, the old caller stops with ownership loss; it cannot mutate the
new owner's run. Cross-handover reconciliation of an in-flight conflicting
observation remains a runner/control integration requirement. Do not claim this
slice globally propagates every observation made by a deposed process.

`MATCH#` pages sort by match ID, not acceptance order. Recovery sorts by stored
sequence and requires unique contiguous sequences 1..acceptedCount. This retains
the original accepted order required by knockout recovery when that stage is
added. Strong Query pages are not a whole-run snapshot: compare the control
revision on both sides of the read and reject/retry a changed snapshot. Every
mutation advances revision; accepted items themselves are never updated/deleted.

### Completion and publication boundaries implemented locally

1. A current owner conditionally changes CONTROL from `running` to `sealing`,
   comparing its epoch, running state and accepted count. No acceptance condition can
   succeed after this freeze. The accepted set is now stable across pages.
2. Reconstruct the full tournament and all round barriers, validate canonical
   completion with shared strict validators, and compute a versioned fingerprint
   over identity, roster, ordered records and derived artifact hashes. Failure
   leaves no public entry. A sealing retry reads the same immutable results;
   it must not dispatch any battles.
3. Store immutable derived chunks/exports first under content-addressed or
   attempt-specific names. A fenced transaction conditionally changes CONTROL
   to `completed` and creates `RUN#id / COMPLETION` only if absent. The record
   contains schema version 1, frozen identity, counts, ordered result fingerprints,
   completedAt and immutable chunk lengths/hashes. A lost response is resolved
   by exact comparison, not by replacing a different completion manifest.
   Acceptance is rejected while sealing.
4. The publisher independently validates the canonical completed snapshot and
   referenced artifacts. One transaction checks the immutable completion
   fingerprint through the completed CONTROL seal, creates `RUN#id / PUBLICATION`,
   and creates a discovery row under
   `pk=PUBLICATIONS, sk=<frozen-completedAt>#<runId>`. Each create is
   conditional on absence. A publisher retry verifies an existing validated publication and its report before rendering or uploading. No metadata flag,
   uploaded object, partial importer or failed validation creates public
   visibility. S3 upload and this transaction are separate operations; orphan
   objects remain private and need a separate retention procedure.

Completion references six bounded derived documents: metadata, roster,
checkpoint, standings, bracket and failure diagnostics. Each is at most 350 KiB
and is split into immutable chunks of at most 20,000 JavaScript string units.
Results remain in MATCH rows. Ownership handover during sealing can finish the
frozen completion without battles.

For discovery, the explorer checks the catalog and run publication against the
completed CONTROL seal and the immutable completion manifest. It retrieves the
derived documents by key, verifies sizes and fingerprints, and checks the
bracket and summary fields. The seal binds those documents to the canonical
match set validated at completion. Run detail, match, replay, and report loads
validate the complete journal and detect any damage in individual MATCH rows.

### Explorer access matrix (implemented locally, full-size performance pending)

| Access | Required behavior | Database strategy |
| --- | --- | --- |
| Discover runs | Bounded pages of sealed summaries from `/api/runs`, with an opaque continuation cursor | Read the next `PUBLICATIONS` page by key in newest-first order. Validate the matching sealed documents on a cold read and cache exact catalog fingerprints for up to 30 seconds. |
| Run summary | Counts, identity, champion, checkpoint, roster, integrity and operational projections | Load one published immutable run and reuse current pure validators/projections |
| Standings | Selected group (default first), case-insensitive species substring, ranked order, exact filtered total | Bounded full validated run read, existing projection and offset cursor |
| Bracket | Entire validated bracket, complete series and champion | Same validated snapshot; derived chunks/object manifest if necessary |
| Matches | AND of substring q over ID/participants, exact stage, result and hostname | Same complete result set; preserve exact totals, no pre-filter Query-limit approximation |
| Match sorting | matchId, stage, matchup, result, winner, turns; asc/desc; existing en-US numeric collator; ties ascending matchId even for descending | Reuse current in-memory ordering; database lexical order is not API ordering |
| Detail/replay | One canonical result plus frozen versions and schedule/series context | Validate published snapshot; key read may optimize after integrity is established |
| Report download | Existing optional HTML, validated canonical run first; attachment name and no-store preserved | Immutable object reference/hash in publication manifest; no report-based validation |

Current pages default to 25 and cap at 100. Unknown query options/enums remain
errors. Current match cursors bind resource, normalized q, stage, result,
hostname, sort and direction; standings bind resource, group and q. Source
does not currently bind run ID or page size despite the guide's broader wording.
Do not change that behavior in this slice. Future publication-version/run-ID
binding must be an explicit API change with tests.

Preserve the one-heavyweight-run cache/load admission and eight match-query
cache entries. Recovery/explorer reads need explicit item/byte bounds and must
consume every LastEvaluatedKey, even empty pages. Existing rules bound sample
runs to 112 group results plus at most 105 knockout games, and full runs to
130,816 group results plus at most 441 knockout games. A full run currently
requires about 52 MB of result payload plus objects/projections in memory and
all corresponding database reads; record measured latency/memory/cost before
explorer cutover. Do not silently cap results, approximate totals or drop sorts
to fit one Query page. Large exports and reports belong outside table items.

### Failure review and acceptance tests

| Failure | Required outcome / proof |
| --- | --- |
| Crash before initialization commit | No partial metadata/roster/control; identical retry can initialize |
| Partial or corrupt initialization evidence | Stop; preserve orphan evidence; never initialize over it |
| Changed seed/version/roster/catalog entry | Reject before acceptance; preserve original identity and evidence |
| Crash before accepted transaction | Missing request remains eligible with identical deterministic inputs |
| Commit succeeds, response lost | Strong read resolves stored result; count/sequence advance exactly once |
| No response and no observed result | Uncertain outcome; same conditional retry safe; no blind overwrite/fallback |
| Identical concurrent retries / different simulator hostname | One stored result, original observations, one count |
| Conflicting deterministic retry | Preserve first result, fenced failure state, stop further acceptance |
| Ownership changes during write or recovery pages | Reject stale write; retry changed read snapshot; no clock-based takeover |
| Checkpoint absent/stale/ahead | Validate hint shape; reconstruct from accepted records; never skip missing results |
| Corrupt result/key/sequence/count | Fail closed; do not repair or discard evidence automatically |
| Incomplete group or knockout round | Existing deterministic recovery rejects advancing across missing prior work |
| Final game durable but finalization crashes | Freeze and repeat derived validation/publication; never rerun accepted game |
| Invalid or partial publication/export | No public catalog entry; explorer independently validates completed evidence |
| Throttle, transaction contention, unavailable reads | Bounded SDK/application backoff or explicit failure/uncertainty; caller stops; no filesystem fallback |
| Missing/duplicated logs and metrics | No change to recovered records, counts or completion |

Local database tests now cover initialization, fencing, group/knockout acceptance,
round barriers, ambiguity, corruption, hints, sealing recovery and immutable
publication. Filesystem regression tests independently preserve the original
backend. Interrupted imports carry an immutable source marker; ordinary runners
reject them before claiming ownership or requesting battles. The importer
explicitly rejects duplicate raw result rows before initialization, preserving
the archive instead of silently losing duplicate diagnostics.

## Service-specific basis and remaining checkpoints

AWS documents all-or-nothing transactions, a 100-distinct-item/4 MiB limit, and
the prohibition on checking and updating the same item separately in one
transaction. Put ownership conditions on the CONTROL update itself.
[Transaction semantics](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html).
ClientRequestToken idempotency is time-bounded; durable match conditions and
read/compare behavior remain necessary after that window.
[TransactWriteItems](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).
Recovery uses strong base-table reads; GSIs cannot supply strong reads.
[Read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html).
Query pages are at most 1 MiB and require continuation until the key disappears.
[Query pagination](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.Pagination.html).
Items include attribute names in the 400 KiB limit.
[Constraints](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html).

Use the installed AWS database and JavaScript SDK skills; the database card and
official documentation cover this session because the specialized
`amazon-dynamodb` skill/AWS MCP server is unavailable. It can be evaluated
separately from the official `aws/agent-toolkit-for-aws` distribution.

Infrastructure and the permission handoff are documented separately. Archive
readiness uses a one-item catalog query, even for an empty catalog. Journal
queries request up to 1,000 items per page and still follow DynamoDB's 1 MiB
limit and continuation keys. Knockout recovery, round barriers and cold full
archive loads still validate the journal and need a full-size performance and
read-cost measurement. Real-service validation, restore, and cutover remain
separate milestones.
