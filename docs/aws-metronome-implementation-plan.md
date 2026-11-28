# Metronome AWS implementation plan

Planning checkpoint: November 6, 2026.

Status: local implementation started at the user's request on November 6, 2026.
The persistence baseline and contract are recorded. Local Phases 2-4 now include
full tournament persistence, explicit runner/control integration, validated
publication, explorer parity and bounded migration. Phase 5 has reached disabled
Terraform configuration and mocked planning, with cloud verification still open.
This does not authorize provisioning, IAM changes, publishing images, pushing
Git changes, shared deployment, running costly tournaments or deleting data.

Use this as the current implementation sequence alongside the
[architecture decisions](aws-metronome-architecture-decisions.md). The older
dated audit preparation schedule in [the learning lab](aws-metronome-learning-lab.md)
is historical. Existing source configuration is not proof of live AWS resources.

## 1. Target and boundaries

- Build an AWS-first, single-Region learning deployment using Terraform and EKS.
- Redesign tournament persistence for DynamoDB, including active state and
  completed tournament records. Define large artifacts and exports separately.
- Preserve deterministic simulation, singleton runner ownership, durable restart,
  conflict detection, validated completion and verified replay behavior.
- Preserve the existing filesystem backend and Azure infrastructure/reference
  during development. Azure database adaptation is a later project; Cosmos DB
  is a candidate for future evaluation, not an approved dependency.
- Keep shared application logic and explicit storage/authentication integrations.
  Do not create permanently divergent cloud application branches by default.
- Public visitors can browse completed runs and replays without accounts.
  Cognito-protected operator access is separate and explicitly authorized.
- Application deployment, login, probes and Git synchronization never start a
  tournament automatically. Keep `local-app` a local-process adapter.

### Planned request and dependency paths

```text
Browser --DNS lookup--> Route 53
Browser --HTTPS--> CloudFront [WAF association, Shield Standard protection]
                     |-- pinned public assets --> private S3 origin through OAC
                     `-- application/API --> regional ALB --> private web pods
                                                      |-- explorer API
                                                      |     |-- DynamoDB reads
                                                      |     `-- private simulator
                                                      `-- protected control API
                                                            `-- Kubernetes Jobs
Runner Job --> private simulator --> validated result --> DynamoDB
Publisher/finalizer --> validate completed run --> completion/publication record
```

DNS resolution is not a proxy hop. WAF and Shield are associated protections,
not independent application proxy servers. For the internet-facing ALB candidate,
the VPC has an IGW and public ALB subnets in multiple AZs. Workers remain private.
The frontend proxies API requests; the browser fetches replay assets directly
from CloudFront. Frontend, explorer and simulator replicas are not paired.

An NLB, second Region, Aurora, SQS, distributed cache or service mesh is not part
of the baseline without an additional concrete requirement. Argo CD is still a
delivery candidate, not a selected or installed requirement.

## 2. Decisions and unresolved inputs

| Area | Direction | Still to settle |
| --- | --- | --- |
| Application persistence | AWS-first DynamoDB redesign | Keys, partitions/indexes, item sizes, atomic boundaries, query cost and migration format |
| Large artifacts/assets | S3 for pinned assets; object storage for large exports/reports where required | Export publication, retention and download behavior |
| Public entry | Route 53, CloudFront, HTTPS ALB candidate, WAF and Shield Standard | Origin restriction, domain/certificates, exact rules and budget |
| Operators | Cognito login plus server-side approved-subject checks | Integration configuration and end-to-end proof |
| Compute | EKS with EC2 workers across two AZs | Four workers, two per AZ, are a provisional capacity proposal, not measured sizing |
| Scaling | Independent HPA for appropriate stateless workloads | Requests/limits, metrics, replica bounds, replay admission; node autoscaling deferred until measured |
| Monitoring | CloudWatch with Fluent Bit; platform metrics via chosen collection setup | Retention, collectors/add-on ownership, thresholds, notifications and cost |
| Delivery | Adapt verified-image publishing and digest selection from GHCR to ECR | AWS overlay, CI permissions, promotion process and whether to adopt Argo CD |
| Recovery | Test restart, backup restore and AZ loss separately | RPO/RTO, backup policy, retention and operator runbooks |
| Cost | Bound replicas, work, logging and retained data | Spend target, active lab window, estimates and resource ownership |

DynamoDB replaces the proposed EBS/EFS application persistence target only after
the replacement passes migration gates. It does not remove EC2 root volumes or
all filesystem use. Existing PVCs and archives remain untouched. Regional
database durability does not itself prove application recovery or zero data loss.

### Permission and connectivity map to implement

| Identity/component | Intended access | Boundary and reason |
| --- | --- | --- |
| CI image publisher | Push to designated ECR repositories | Publishing images does not require general infrastructure or IAM administration |
| Worker node runtime | Pull required images and perform node operations | Application image pulls are separate from the application's own AWS permissions |
| Runner/finalizer | Required run/result/ownership operations in the chosen database model | Scope to the application data boundary; enforce correctness through conditional operations, not IAM alone |
| Explorer API | Read validated completed data and required report objects | No mutation or run-control authority; scope data access further where the chosen key model permits |
| Control API | Required Kubernetes Job/coordination operations in its namespace | No cluster-admin; also constrain permitted images, ServiceAccounts, volumes and pod security through admission/configuration |
| Simulator and web | No application cloud permissions unless an actual dependency requires them | Computing battles and serving the UI do not require database writes or cloud administration |
| Log collector | Write to intended log destinations | No application-data or log-deletion authority merely for forwarding logs |
| CloudFront | Read designated asset objects through distribution-scoped OAC | Public delivery does not require a public bucket or write access |
| Asset publisher | Publish only intended asset paths | Keep separate from accepted results, operator controls and deployment administration |
| Approved operator | Application start/pause/resume actions | Cognito authentication plus application authorization; no implicit AWS or Kubernetes administrator access |

Protect the ability to change role policies, ServiceAccounts and deployment Git
state as well as the roles themselves. Broad Job creation can indirectly expose
other identities/volumes; namespace scope alone is not a complete safeguard.
Filesystem-mode reads/writes remain governed by mounts/filesystem permissions;
they are not individual EBS IAM calls. Storage-controller permissions are separate.

For the public-NAT design, public route tables contain local VPC routes and an
internet default route to the IGW. Private route tables retain local routes,
selected S3/DynamoDB gateway-endpoint prefix-list routes and an internet default
route to the chosen NAT. Interface endpoints use private ENIs/DNS and appropriate
security groups; they do not require a Transit Gateway-style service route table.
Multiple workloads can share a service endpoint; distinct services generally
need distinct interface endpoints. Gateway endpoints do not have security groups.
Keep exact AWS resource names, ports, endpoint availability and policy actions
subject to verification during implementation.

## 3. Persistence contract to preserve

Use [the runner state contract](runner-state-contract.md),
[completed-run explorer contract](completed-run-explorer.md),
[tournament controls](tournament-controls.md) and
[replay contract](battle-replays.md) as the behavioral baseline. Write an additive
database contract before changing these existing filesystem instructions.

### Data authority

| Data | Required behavior |
| --- | --- |
| Run identity | Freeze run ID, mode, tournament seed, versions and required execution identity; reject conflicting reuse |
| Roster | Preserve the exact selected/shuffled entrant order, seed and integrity checks before accepting a battle |
| Accepted matches | Authoritative, immutable canonical record per run/match; retries do not create another acceptance |
| Checkpoint | Replaceable progress hint; never overrides validated accepted results |
| Standings/bracket/champion | Derived from accepted results and tournament rules, with existing round barriers |
| Completion/publication | Expose only after required records, derived state and validation are complete |
| Failure records | Diagnostic evidence only, separate from accepted results |
| Operational logs/metrics | Best-effort observations; never determine recovery correctness |

### Accepting one result

1. Validate identity, participants, seed, pinned versions, outcome, turns,
   termination, protocol hash and required operational fields against the request.
2. Persist the accepted match durably with immutable-key duplicate protection and
   an atomically enforced current-owner condition.
3. On a duplicate, compare canonical inputs and deterministic result fields.
   Identical retries are harmless; conflicting evidence stops the run. Changes in
   `servedBy` or `durationMs` alone do not constitute deterministic conflicts.
4. Only after confirmed persistence, advance in-memory accepted progress.
5. Persist checkpoint/derived snapshots using the defined ordering and version
   guards. They must not get ahead of authoritative accepted results.

The original flushed append becomes a confirmed database acceptance operation;
temporary-file rename becomes an explicitly designed atomic/conditional database
update. Do not translate files into mutable blobs without preserving authority.
The entire run is not one transaction or one ever-growing database item.

### Failure and recovery rules

- Failure before durable acceptance: retry the same deterministic request.
- Lost write response: read the canonical match key and resolve whether acceptance
  succeeded; do not blindly overwrite, double-count or assume failure.
- Result persisted, checkpoint behind: recover from the accepted match and skip
  its simulation; reconcile the progress hint.
- Invalid identity, roster, schedule or conflicting evidence: stop and preserve
  the evidence. No silent repair by dropping invalid accepted records.
- Read every required page with correctness-appropriate consistency. Do not use
  an eventually consistent secondary index as the authoritative recovery source.
- Recover under exclusive writer ownership; individual strongly consistent reads
  do not create a multi-item snapshot while another writer keeps changing data.
- Preserve terminal-run behavior: completed and terminally failed runs are not
  implicitly resumed or overwritten.
- Preserve group/knockout barriers and finalization order. A result-complete run
  can finish derived writes without simulating its last battle again.

### Ownership and control-plane coordination

Keep one active tournament globally under the current application contract, not
merely one Job per ID. Database access removes the volume-based writer boundary.
Design an ownership generation/fencing mechanism checked atomically on writes,
renewal, handover, pause and finalization. A prior owner must be unable to accept
new results after handover. TTL cleanup is not a locking or fencing mechanism.

The existing control API uses Kubernetes ConfigMaps for admission and registry
records. Decide explicitly which records remain there and which, if any, move to
DynamoDB. Document one authority for each decision, reconciliation after partial
failure and idempotent Job creation. Kubernetes and DynamoDB do not share an
atomic transaction; do not leave two competing admission systems.

## 4. Implementation sequence and gates

### Phase 0 - Establish the baseline

Verified for the persistence slice on November 6: worktree inspected; unrelated
existing changes preserved; graph root matched this checkout and changed-file
coverage was followed by current source reads. The source inventory, complete
explorer query matrix, five committed fixture measurements and validated bounded
fixture fingerprint are in the
[persistence contract](aws-metronome-persistence-contract.md). Existing release
and overlay sources were inspected; no Kubernetes or cloud operations occurred.

- Inspect the active checkout, effective overlays, existing release flow and
  current tests before editing. Verify Docker Desktop/context before Kubernetes
  work; no assumption of a live EKS environment.
- Inventory run artifacts, readers/writers, control admission and publication.
- Capture a small immutable completed fixture and expected deterministic outputs
  for regression testing without modifying the original evidence.
- List explorer access patterns: run discovery, summary, standings, bracket,
  filtered/sorted/paginated matches, individual match/replay inputs and reports.
- Measure representative item sizes, match counts and current query behavior.

Gate: a source-backed inventory and bounded fixtures. Do not choose table keys
solely from example files or start a full tournament to gather basic evidence.

### Phase 1 - Define the database contract and access model

Recorded and reviewed on November 6 in the
[persistence contract](aws-metronome-persistence-contract.md): authority and
operation matrix, immutable initialization, fenced transactional acceptance,
ownership epochs, ambiguous outcomes, bounded strong recovery reads, concrete
fixture keys, exact explorer query behavior, and failure cases. Completion
sealing/publication boundaries are now implemented locally. Production capacity,
retention and real-service recovery still remain subject to later phase gates.

- Specify application operations for run initialization, validated acceptance,
  ownership, recovery, finalization and completed-run reads.
- Separate provider-independent guarantees from AWS SDK and filesystem details.
  Preserve the filesystem implementation while introducing a deliberate boundary.
- Map each access pattern to primary keys, indexes or a bounded read strategy.
  Define ordering, continuation cursors, totals, memory bounds and read costs.
- Address DynamoDB item-size limits, pagination, throttling, retry/backoff and
  ambiguous write outcomes; keep large roster/derived artifacts bounded or split.
- Choose whether acceptance and ownership checks require a transaction; define
  every atomic boundary instead of assuming several API calls act as one.
- Define completion sealing, schema versions, immutable identity and export rules.

Gate: reviewable contract, query matrix, example records and failure-case tests
specified. No silent loss of explorer filters/sorts or weaker recovery guarantees.

### Phase 2 - Implement the storage boundary and DynamoDB backend locally

Local implementation: [Local verification](aws-metronome-local-verification.md).
Initialization, roster/catalog validation, explicit per-run ownership, group and
knockout acceptance, durable round proofs, conflict failure, hints and stable
recovery are implemented and tested under DynamoDB Local. The default 128 MiB
read budget reserves 16 MiB for bounded headers, completion chunks and barriers;
MATCH byte accounting is transactional. Filesystem and Azure remain preserved.
Local gates pass; cloud conditions, capacity and fault behavior remain unproven.

- Refactor only enough to isolate persistence; keep simulator HTTP behavior and
  deterministic computation unchanged.
- Implement conditional immutable acceptance, current-owner fencing, run identity,
  roster validation, progress hints and required recovery reads.
- Handle identical/conflicting retries and lost responses explicitly. Preserve
  exact deterministic comparison rules and operational-field exceptions.
- Test locally with an appropriate DynamoDB-compatible test environment and fault
  injection; distinguish local coverage from later real-service validation.

Gate: filesystem regression tests plus new backend contract tests pass, including
  crashes before/after acceptance, stale checkpoints, partial initialization,
  owner handover, concurrent retries and corrupt/conflicting evidence.

### Phase 3 - Integrate runner, control reconciliation and finalization

Implemented locally: explicit AWS runner/publisher commands and private status,
graceful stop/restart, frozen control Job configuration and workload identity
selection, sealing recovery and independently validated publication. Kubernetes
ConfigMaps remain the single global admission authority; per-run DynamoDB epochs
fence writes. Database Jobs use the standard simulator image and existing Job
commands. The shared runner stage loop selects backend-specific persistence
operations. The image starts the simulator server by default.
Real Job/Pod Identity handoff remains a cloud/cluster integration gate.

- Wire the runner to the selected backend without automatically creating a run.
- Adapt status/progress, pause/resume and generated Job configuration. AWS-mode
  Jobs must receive the intended workload identity and backend configuration.
- Preserve frozen run versions and image selection across restart/resume.
- Adapt publisher/finalizer responsibility to database completion and any object
  exports. Retry finalization without rerunning already accepted battles.
- Test control API restart, ambiguous requests, Job replacement, failed publication
  and stale-owner writes. Keep local process controls outside cloud deployment.

Gate: one small test run completes with restart and finalization failures injected,
  producing identical canonical results and exactly one visible completed run.

### Phase 4 - Integrate completed-run reads and migration tooling

Implemented locally: pure shared strict validator, opt-in database explorer,
existing filter/sort/cursor/total/replay/report projections, one-heavyweight-run
cache admission, immutable report references, and resumed import/export. The
full 146-result sample has API parity and survives interrupted import privately.
Malformed catalog candidates are retained and omitted individually; transport
outages remain failures. Imports with duplicate raw result rows are explicitly
rejected before initialization; full-size performance remains unmeasured.

- Add the database-backed explorer store while preserving browser/API behavior,
  strict validation, query-bound pagination and archive-only access.
- Reuse pure canonical validators or reconstruct bounded validation inputs;
  do not trust a database completion flag alone or bypass integrity checks.
- Verify replay inputs and hashes against database records; retain bounded cache,
  concurrency and timeout behavior and account for multiplication across replicas.
- Preserve report downloads and define where generated reports/JSONL exports live.
- Build an idempotent completed-fixture importer/exporter with counts, hashes,
  schema versions and a final publication boundary. Import partial data invisibly.
- Initially prohibit mid-run backend switching. Preserve the source archives;
  no destructive conversion, dual-writing or automatic fallback on database errors.

Gate: explorer API parity, full-run validation, report/replay checks and migration
  round-trip checks pass. Document the cost/latency of supported searches and sorts.

### Phase 5 - Prepare Terraform, network and workload identities

Planning boundary reached: [Terraform handoff](aws-metronome-terraform-planning.md)
and `infra/aws/lab/persistence.tf`. Resources are disabled by default. The
current design places the table, report bucket, and ECR repositories in the
[retained Terraform state](../infra/aws/retained/README.md) so that temporary
lab infrastructure can be shut down separately. The
prepared table/report bucket are retained, roles are workload scoped, and
DynamoDB/S3 gateway routes preserve the existing NAT topology. Format,
validation, nine mocked plans and ten local guards passed. No real provider
plan, refresh, IAM upload, provisioning or deployment occurred. Review cost,
ownership, retention, recovery targets and intended permissions before any
separately authorized live plan. The Phase 6 archive delivery slice is below.

- Review the existing AWS foundation rather than rebuilding from memory. Define
  table/index configuration, retention/backup settings, IAM, endpoints and tags
  in Terraform; do not apply without explicit authorization.
- Keep workers private across two AZs. Use the regional DynamoDB gateway endpoint
  where appropriate; its route-table path does not replace IAM authorization.
- Separate ALB/node/endpoint security groups, pod NetworkPolicies, AWS IAM and
  Kubernetes RBAC. Include DNS, probes and necessary platform connections.
- Use workload-scoped IAM through EKS Pod Identity where needed. Restrict access
  to node credentials; do not grant all applications a shared broad node role.
- Scope worker ECR pulls, CI publishing, log forwarding, asset publication and
  application database operations to their respective responsibilities.
- Review AWS Load Balancer Controller, storage/platform controllers and monitoring
  dependencies separately from application permissions.
- Compare NAT with selective endpoints: ECR API/registry interface endpoints plus
  S3 gateway access for image layers; logs and Pod Identity endpoints if required.
  GitHub access still requires an internet egress path or an explicit alternative.
- Resolve the existing single-zonal-NAT dependency deliberately against cost and
  availability requirements. Do not label it multi-AZ resilient by implication.

Gate: local Terraform checks, rendered manifests, policy review, route/dependency
  map and cost estimate. Establish authorized resource scope and a build window
  before any real-service verification or provisioning.

### Phase 6 - Adapt image delivery and deployment ownership

The initial AWS delivery slice reuses the existing GHCR verification artifact.
A separate manual workflow copies its simulator, explorer API and web image
digests to immutable ECR repositories. The AWS archive overlay can consume the
verified copy receipt without rebuilding. Keep the existing local, Azure and
GHCR release routes. Live publishing, deployment ownership and operator images
remain follow-ups. See the [AWS archive handoff](../k8s/aws/README.md).

November 10 local checks passed Terraform format and validation, all 16
mocked lab plans, 18 delivery tests, 10 existing development promotion tests,
and workflow lint. A fixture receipt rendered the three expected ECR digests
in the archive overlay with no Jobs or data PVCs. The live GitHub-to-ECR copy
and EKS image pulls remain unverified.

A separate November 10 local rehearsal exported one Linux amd64 simulator image
as a 95.2 MB OCI archive. Docker loaded the archive and matched its manifest and
all ten unpacked layers. The loaded image passed 339 packaged simulator tests
and 52 DynamoDB Local tests. The existing local explorer image passed 40
explorer tests in the same check. A second local process copied the staged
archive into a disposable registry, which served the original manifest digest
by both tag and digest. This verified a simulator-only handoff for the proposed
direct-to-ECR flow. GitHub artifact transfer, the full CI gate, and direct ECR
publishing still need verification.

The follow-up local rehearsal reused the simulator archive and added fresh
explorer API and web exports. All three OCI archives (213.0 MB total) passed
the ZIP handoff checksum check and retained their original registry manifest
digests. The packaged simulator passed 339 tests, the explorer passed 39 with
one DynamoDB-dependent case skipped, and the web image passed its Nginx and
control proxy smoke check. With DynamoDB Local enabled, the exported
simulator and explorer API images passed 52 and 40 tests respectively, with no
skips.

Repository CI now has a pull-request-only dry run. The three AWS image jobs
build one Linux amd64 OCI archive each, verify the digest of the image loaded
for packaged tests, and upload the tested archive and its checksums for one
day. The verifier downloads artifacts from the current run attempt and checks
the archive checksum, OCI index digest, and manifest bytes. It waits for the
entire existing image matrix, which already waits for the other CI jobs.
The current GHCR release and manual ECR-copy workflows keep their existing
delivery paths.

Local workflow lint and all 18 existing delivery tests passed. A local Docker
build confirmed that the digest
reported by Buildx matched the loaded image descriptor. The actual workflow
verification script accepted all three rehearsal archives and rejected a
missing artifact, a changed archive, an unexpected index digest, and altered
manifest bytes with a matching archive checksum.

To verify the hosted behavior, open a test PR and check **Verify OCI handoff
(dry run)** for three matching digest rows. Record the upload durations from
the three matrix logs and the download duration from the verifier log. Then
intentionally fail one prerequisite on the test branch and confirm the
verifier is skipped. Remove the intentional failure afterward. If retrying the
same run, rerun all jobs so the artifacts have the current attempt number.
Both hosted checks and ECR publishing remain unverified.

- Copy the AWS-target images to ECR through scoped GitHub OIDC authentication.
  Validate the release artifact and capture the matching destination digests.
- Build each image once, test that image, publish it and capture its digest.
  Promote those digests without rebuilding; preserve existing Azure/local paths.
- Select ECR digests in an AWS overlay and retain traceable release records.
- Decide Argo CD versus direct controlled deployment. If selected, bootstrap it
  deliberately, assign ownership distinct from Terraform, and scope managed
  namespaces/resources. Do not automatically prune persistent data.
- For Argo CD, CI updates desired manifests; Argo reconciles Git; workers pull
  images from ECR. Polling can keep the Argo UI/webhook private. Design private-repo
  access separately without placing access material in Git or logs.
- Require rollout completion and smoke tests, controlled production-like
  promotion, and release/schema compatibility checks before rollback.

Gate: verified release -> selected Git digest -> successful rollout -> smoke-test
  evidence, plus a documented rollback or forward-recovery path. Reverting an image
  cannot undo accepted results or safely reverse an incompatible schema migration.

### Phase 7 - Configure public entry, assets and operator protection

The [edge Terraform root](../infra/aws/edge/README.md) prepares
`aws.kirbymoto.me` through Route 53 delegation, ACM certificates in
`us-east-1` and `ap-southeast-1`, restricted CloudFront preview, and a
separate public publish. Preview WAF blocks all viewers unless a tester IPv4
address is provided. The `/api/` rate rule stays in place after public publish.
It takes an existing internal HTTPS ALB as input and serves the archive-only
dashboard. The [AWS archive overlay](../k8s/aws/README.md) and controller
configuration prepare that internal ALB locally. Live validation is pending.
The replay S3 origin and operator authentication remain separate work.
Terraform formatting, configuration validation and all seven mocked edge plan
cases passed locally with the locked AWS provider 6.68.0. The checks exercised
the three stages and rejected missing prerequisites, a foreign-account ARN and
a public ALB. No live AWS plan or DNS change ran.

The internal ALB handoff passed all 13 mocked lab plans, including four new
cases for the controller identity and security group rules. The pinned Helm
chart linted and rendered, and all 19 rendered controller objects and all 11
archive overlay objects passed local schema validation. The rendered overlay
contains no Jobs or data PVCs. The existing foundation teardown guards and the
local and Azure overlay renders also passed. No controller or ALB was deployed.

The November 10 preflight rechecked both locked Terraform roots. All 16 lab
and seven edge mocked plans passed. The public edge checks are now part of
Repository CI's offline Terraform job. The pinned controller chart rendered
18 objects with the reviewed service account, image and VPC arguments. The
archive overlay passed schema validation for all 11 objects and contains no
Jobs or persistent volumes. With the packaged images, 52 DynamoDB Local and
40 explorer tests passed, and the web smoke check passed.

Public DNS still points the parent domain to Namecheap and returns NXDOMAIN
for the dashboard hostname. After renewing the lab session, the AWS inventory
found no matching lab VPC, EKS cluster, tournament table, report bucket, archive
image repositories, internal ALB, public hosted zone, ACM certificates or
CloudFront dashboard distribution. The EKS administrator CIDR matched the
current public IPv4, and all four pinned EKS add-on versions were available.

Account-aware Terraform plans proposed 82 creates for the lab with archive
ALB prerequisites and persistence enabled and ECR disabled, one create for
the DNS-only edge stage, and six creates for the edge with certificates from
empty state. All three proposed zero changes or deletions. The ECR-enabled
plan failed because the account-wide GitHub Actions OIDC provider was absent.
The separate [account identity Terraform root](../infra/aws/account-identity/README.md)
owns that provider. Formatting, validation and its mock plan passed.
A live account-aware plan verified one provider create with zero changes or
deletions. After explicit approval, the saved plan created only that provider.
IAM returned the expected GitHub issuer and `sts.amazonaws.com` audience,
and a follow-up identity plan reported no changes. The ECR-enabled lab plan
then passed with 87 creates, zero changes and zero deletions, including three
ECR repositories and the scoped publishing role and policy. The lab plan was
not applied. CloudFront planning still needs the real internal ALB ARN.
The account reported an active Free plan, so check service eligibility and
budget before applying the lab or edge plans.

Public GitHub metadata confirmed the repository uses the default subject
template and was created after GitHub's immutable subject cutoff. The lab role
now matches the public owner and repository IDs plus the exact publishing
environment. All 16 mocked lab plans passed after the change. The public
environment listing did not show `ecr-publish`; configure and protect it
before an approved hosted role-assumption check.

For a short live verification window, a fresh foundation-only plan with
archive ALB, persistence and ECR options disabled proposed 57 creates, zero
changes and zero deletions. The November 10 Singapore Price List quote was
USD 0.27749 per hour before credits for EKS, two workers, their root disks,
one NAT gateway and its public IPv4. This excludes traffic, logs, taxes and
application services. EC2 reported that the pinned `t3.medium` worker size is
ineligible for Free Tier. Confirm Free plan service access and approve the
specific scope and cleanup before creating the foundation. The guarded
foundation teardown has offline coverage and has yet to run against AWS.

Before public cutover, verify the GitHub artifact gate and approved ECR release
receipt. Run the known-fixture smoke check in the restricted preview before enabling the
distribution flag, which also creates the dashboard aliases. Then verify
public DNS, both HTTPS hops, ALB target health and origin restriction, and
browse a reviewed published fixture through the live explorer. The only
apply in this preflight created the shared OIDC provider.

- Configure Route 53 -> CloudFront and the intended application origin, HTTPS,
  WAF rules and Shield Standard baseline. Keep origin bypass prevention explicit;
  permitting CloudFront network addresses alone does not identify one distribution.
- Use private S3 with Block Public Access and distribution-scoped OAC. Public
  replay assets do not require signed URLs/cookies in this design.
- Preserve the pinned asset URL contract, immutable/versioned paths, MIME types,
  audio/range behavior and cache keys. Never package downloaded snapshots in Git
  or application images; no browser dependency on public Showdown asset hosts.
- Keep operator/control and existing no-store API responses uncached. Forward
  required authentication headers/cookies/query parameters deliberately.
- Follow [the ALB/Cognito authentication contract](control-authentication.md):
  approved operators, MFA, no public self-registration, backend signature checks,
  CSRF/logout handling and no bearer-mode fallback in AWS mode.
- Hiding the operator navigation link is presentation only. Protect direct URLs,
  APIs, origin targets and internal Services regardless of link visibility.

Gate: public read-only journey succeeds; missing/invalid identity gets the defined
  page-login/API-401 behavior; verified nonoperators get 403; authorized controls
  work; direct-origin and internal-service bypass attempts fail.

### Phase 8 - Add observability and measured scaling

- Use one deliberate CloudWatch/Fluent Bit collection installation. Set retention,
  filtering, bounded dimensions, log-volume limits and notification destinations.
- Emit lifecycle/progress/persistence/publication/replay/operator events. Start
  progress summaries at 30-60 seconds, adjusting after measuring their volume.
- Track request/error rates, p95/p99 latency, replay generation/cache/busy/mismatch
  metrics, accepted progress, stalls and persistence/publication failures.
- Collect node/pod readiness, CPU/memory, restarts, pending pods and relevant disk
  space. Keep run/match/request IDs in logs, not unbounded metric dimensions.
- Alert first on integrity/persistence failures, unexpected active-run stalls,
  sustained user-visible failures and capacity exhaustion. Detect missing telemetry
  and distinguish paused/completed runs and legitimate long processing stages.
- Exercise a public completed-run/replay journey; Argo resource health alone is
  not proof that the application or tournament is functioning.
- Set requests/limits and independent replica/HPA bounds for stateless workloads.
  Spread replicas by AZ and node; do not require every node to have one of each pod.
- Keep the runner singleton; no HPA for runner Jobs. Measure how replay load and
  tournament load compete for simulator capacity and enforce bounded admission.
- Size the provisional four-worker design using measured density and failure
  capacity. Decide node autoscaling only after observing scheduling constraints.

Gate: bounded load/failure exercises show the bottleneck, useful alerts and HPA
  behavior without changing results. Distinguish one-node survival from AZ loss;
  replacement capacity is not instantaneous. Alerts and budgets are not spend caps.

### Phase 9 - Recovery, cutover and completion

- Define RPO/RTO, backup retention and separate recovery procedures for pod/node
  restart, AZ outage, accidental modification/deletion and database corruption.
- Review DynamoDB backup/PITR options and test an isolated restore. Restoring data
  does not automatically redirect applications, rebuild indexes/permissions or
  establish a valid current runner owner; verify each required dependency.
- Run real DynamoDB integration checks only in an explicitly authorized test
  environment. Validate conditions, consistency, IAM, retries and failure behavior
  that local tests cannot prove.
- Cut over a new test run first. Migrate validated completed fixtures separately;
  do not overwrite original evidence or silently resume an old filesystem run in
  the new backend. Expand migration scope only after a reviewed procedure.
- Record image/schema/config versions, verification evidence, costs, ownership,
  monitoring, recovery and data-preserving cleanup instructions.
- Retain the Azure/filesystem reference. Revisit Azure adaptation after the AWS
  backend is working; do not assume Cosmos DB is a configuration-only substitution.

Gate: deterministic parity, no duplicate/lost acknowledged accepted results in
  tested failure cases, stale-owner rejection, validated completion, API/replay
  parity, operator authorization, restore evidence and a reviewable cutover plan.
  Report measured limits; do not describe untested disaster scenarios as solved.

## 5. Verification and safety rules

| Change | Required proof |
| --- | --- |
| Persistence/runner | Relevant simulator and backend tests; restart, ambiguity, duplicates, fencing, corruption and round/finalization barriers |
| Explorer | API contract tests, filters/sorts/cursors/totals, strict completed-run validation and deterministic replay |
| Controls/authentication | Admission/reconciliation tests, approved/denied identities, CSRF/logout and no bypass or automatic mutation retries |
| Frontend/assets | Tests, type checking, production build, browser asset requests, MIME/cache/range checks and no public Showdown requests |
| Containers | Test exact production image and relevant runtime smoke checks |
| Terraform/Kubernetes | Local validation, rendered overlays and reviewed plan; authorized rollout plus smoke tests before declaring success |
| Broad promotion | Appropriate CI-equivalent checks, release/schema compatibility, observable rollout and data-preserving recovery |

Keep read-only source evidence and unrelated worktree changes intact. Never delete
PVCs, canonical archives, backups or safety copies during migration/rollback.
Use short-lived identities; do not commit or expose credentials. Provisioning,
permission changes, image publication, Git pushes, shared deployment and costly
tournaments still require the repository's explicit authorization gates.

Verified local test results for this implementation are recorded below. No
live-cloud checks, migrations, image publication or deployments are implied.

## 6. Local implementation evidence

### November 9 application consolidation

The original simulator image now packages the DynamoDB and filesystem backends.
The control API uses the existing runner and publisher commands for both modes.
The runner shares the stage loop, acceptance queue and status server. Each
backend owns its storage writes and recovery checks. DynamoDB retains its
transactional ownership, round barriers and sealing. Azure-specific adaptation
is deferred.

The unified simulator image passed 339 filesystem/simulator tests and 52
DynamoDB Local tests. The packaged explorer passed 40 tests and the local
control API passed 34. The DynamoDB Local suite used the original runner and
publisher commands to resume and publish the 146-result sample. Both standard
Job commands passed configuration checks in the image with networking disabled.

### November 9 local application smoke check

The lean simulator and explorer API images ran alongside a fresh production
dashboard build and DynamoDB Local. The archive CLI imported and published the
existing `sample-32-002` fixture with 146 accepted results. A separate filesystem
explorer served the original fixture for comparison.

- The simulator HTTP endpoint matched the known-seed winner, turn count and
  protocol hash.
- Through the dashboard's web proxy, the database-backed explorer returned the
  same standings, bracket, match detail and two filtered, sorted match pages as
  the filesystem explorer. The HTML report matched the original bytes.
- In Edge, the dashboard opened the run, filtered, sorted and paged through
  matches, regenerated a replay verified against the saved result, rendered
  local sprites and downloaded the report. The browser made no requests outside
  the dashboard and local asset origins.
- The published run remained readable after replacing the explorer API container
  while keeping the same database. The disposable stack was stopped afterward.

This check covered archive use and one seeded simulator request.

### November 9 local runner recovery rehearsal

The standard runner command ran one 32-entrant sample with the committed
`sample-32-002` seed, one runner worker and a disposable DynamoDB Local table.
A local proxy held the next simulator request at each interruption, then the
runner container was killed. Fresh runner containers reused the same run ID,
identity and table.

| Check | Observed result |
| --- | --- |
| First hard stop after 12 accepted battles | All 12 records survived. The publisher refused the incomplete run and the explorer returned 404 for its detail and report. |
| Second hard stop at the group-to-knockout transition | All 112 group records and the `r16` barrier were durable before any knockout result was accepted. The first 12 records were unchanged. |
| Resume and finish | Ownership advanced from epoch 1 to 2 to 3. The third runner kept all 112 group records and the original barrier unchanged. Two simulator containers handled knockout requests. All 146 deterministic results matched the committed reference, and each match ID was sent to a simulator once. |
| Publish and open | The completed run stayed private until the standard publisher ran. Repeating publication returned the same receipt. The explorer listed one archive, and Edge opened it and downloaded a report matching the publication hash. |

The database stayed running throughout the rehearsal. This covers runner process
recovery in a local stack. Live DynamoDB, S3, Kubernetes Job replacement and
operator controls remain separate gates. The next checkpoint is review of the
Terraform and workload configuration handoff before any live validation.

### November 6 checkpoint: reached Terraform planning

On the user's continuation through Terraform planning, local implementation
advanced through Phases 2-4 and prepared Phase 5. The repeatable command
`node scripts/dynamodb/check.mjs` uses Node 24 and Docker
Desktop, owns a random-port in-memory DynamoDB Local container, runs persistence
and explorer suites, and stops its own container. It never needs AWS login.

Verified with Node 24.20.0 and DynamoDB Local 3.3.2:

| Check | Actual result |
| --- | --- |
| Combined persistence, runner/status/publisher, migration and S3-adapter tests | 52 passed, 0 failed/skipped; actual DynamoDB Local, injected failures, transport-level S3 doubles |
| Combined explorer regression and database parity on Windows | 39 passed, 0 failed, 1 existing file-symlink privilege skip |
| Rebuilt Linux AWS runtime image | 52 passed, 0 failed/skipped against a disposable DynamoDB Local container |
| Rebuilt Linux explorer API image | 40 passed, 0 failed/skipped; includes the symlink security check skipped on Windows |
| Rebuilt Linux filesystem simulator image | 339 passed, 0 failed/skipped, including pure validator parity |
| Rebuilt Linux control API image | 34 passed, 0 failed/skipped, including AWS Job/configuration/reconciliation |
| Terraform | Format and validate passed; 9 mock-provider plans passed, with no AWS API calls |
| Infrastructure guards | 10 passed, including refusal to delete retained persistence through foundation teardown |
| Delivery verification and workflow lint | 11 Python checks and actionlint passed; an initial pinned-schema network failure was rerun successfully with download access |
| AWS runtime image configuration smoke | Runner and publisher checks passed with networking disabled; neither created a client or run |

The AWS runtime and explorer images were built locally and checked with
`node scripts/dynamodb/check.mjs <runtime-image> <api-image>`.
The AWS image's default simulator startup/readiness also passed with networking
disabled and no tournament configuration. CI configuration now includes
explicit DynamoDB Local contracts and explorer parity; actual GitHub execution
has not run. The AWS-enabled image is not added to registry publication or digest
promotion yet; that belongs to Phase 6. Existing verified-image delivery remains.

The sample tests cover all 146 accepted group/knockout records, validated champion
and artifacts, round barriers, crash during sealing with owner handover, lost
completion/publication responses, late accepted requests, hash/manifest conflicts,
private incomplete imports, ordinary-runner/import separation, report integrity,
operational-field retries, misleading hints and corruption. Telemetry failures
cannot change accepted evidence. No tournament simulations were started; existing
replay tests still exercise a single real deterministic replay.

Remaining gates: real DynamoDB/S3/Pod Identity semantics, denied IAM mutations,
Kubernetes handoff and network isolation, full-size read cost/latency/memory,
backup restore and schema-compatible recovery. Knockout waves reuse a validated
round under the current owner, with full validation at recovery and barriers.
Group acceptance reads the roster. Global admission remains Kubernetes owned,
and stale processes cannot authorize writes or failures after handover.

Material handover limitation: a current owner's deterministic conflict durably
fails the run, but a process deposed before its failure write stops with ownership
loss and does not forward that observation to the new owner. Do not claim that
every cross-handover observation globally stops the run. Recommendation before
cloud execution: settle an immutable conflict-evidence/reconciliation protocol,
or explicitly approve current-owner comparisons as the authority boundary.

### Historical first bounded checkpoint

Verified November 6, 2026, using Node 24.20.0 on Windows:

| Check | Actual result |
| --- | --- |
| New journal against DynamoDB Local 3.3.2 | 30 passed, 0 failed, 0 skipped; real local transactions with injected lost responses, delayed original requests, concurrency and handover |
| Existing simulator/runner/publisher suite | 337 passed, 0 failed, 0 skipped; includes filesystem recovery, knockout barriers and finalization |
| Existing explorer API suite | 32 passed, 0 failed, 1 skipped; Windows file-symlink privilege unavailable, so that security check still requires Linux |
| Strict committed sample validation | 146 unique results; Kyogre champion; roster/deterministic fingerprints recorded in the persistence contract |

The database tests cover immutable identity/roster/catalog, orphan and partial
initialization, ownership claims and stale writes, operational-field retries,
durable current-owner conflicts, before/after-commit ambiguity, unavailable
reconciliation, late requests, stale/ahead hints, paginated changing snapshots,
corrupt evidence, caller mutation, and transactional count/sequence/byte budgets.
All 112 recorded sample group results recover; no battles were simulated.
The tests reject non-loopback endpoints and use fake local signing values.

No real AWS service, IAM, backup/restore, EKS, AZ failure, deployment or image
checks ran. Docker Desktop was stopped; the actual database tests used the
downloaded AWS Java distribution, version 3.3.2, with its published SHA-256
verified, in memory with telemetry disabled. Its official container tag was
checked for the documented alternative but no container build/run is implied.
Frontend and Terraform tests were not run because those areas were unchanged.
The package is not yet included in the existing CI workflow. Local setup and
repeatable test commands are in its README; an unset endpoint explicitly skips
integration tests and must never be reported as backend validation.

Remaining correctness/scope decisions: fencing is per run; the future control
integration must retain one global admission authority. A deposed process stops
and cannot fail the new owner's run; reconciliation of a conflicting observation
across handover remains an integration checkpoint. No database operation can
publish completion yet. Publication/derived-object manifests, production access
policies, performance/read-cost measurements, and real-service checks remain
later gates. Full-run completed explorer parity is specified, not implemented.

The first local session captured the Phase 0 persistence inventory and Phase 1
contract before the group journal. The continued checkpoint above supersedes its
remaining-work list. Work now stops at Terraform planning; live checks and any
later provisioning, publication or deployment need separate authorization.

## References

- [Architecture decisions](aws-metronome-architecture-decisions.md)
- [Runner persistence/recovery](runner-state-contract.md)
- [Completed-run explorer](completed-run-explorer.md)
- [Tournament controls](tournament-controls.md)
- [Operator authentication](control-authentication.md)
- [Replay and pinned assets](battle-replays.md)
- [AWS EKS foundation](aws-eks-foundation.md)
- [DynamoDB conditional writes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/WorkingWithItems.html)
- [DynamoDB read consistency](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html)
- [Large DynamoDB items and S3](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-use-s3-too.html)
- [EKS Pod Identity](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html)
- [ECR private endpoints](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html)
- [CloudWatch EKS collection](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/install-CloudWatch-Observability-EKS-addon.html)
- [CloudWatch embedded metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format.html)
- [Argo CD automated sync](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/)
