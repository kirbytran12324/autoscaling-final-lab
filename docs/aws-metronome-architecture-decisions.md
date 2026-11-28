# Metronome AWS architecture decisions

Status: architecture direction and remaining proposals, November 6, 2026.
Local persistence implementation has started; this is not a completed migration
or evidence of live AWS state.

The [implementation plan](aws-metronome-implementation-plan.md) consolidates the
current decisions, unresolved choices and verification gates. The additive
[persistence contract](aws-metronome-persistence-contract.md) records the verified
baseline and first locally tested group-journal slice. Application backend
selection and Azure persistence remain unchanged.

## Design objective

Define the target architecture as well as the existing request flow. Evaluate
functionality, security, failure behavior, operational effort and cost together.
Start from the current application contracts, while allowing explicit, justified
refactors where their benefits warrant the implementation and migration work.

Working assumptions: a learning deployment, public viewing of completed results
and replay assets, a small operator audience, and one Region initially. Traffic,
spending limit, required uptime, and acceptable recovery time/data loss are not
yet defined. Those inputs can change the choices below.

## Access and abuse boundaries

Public archive viewing does not require user accounts. Starting, pausing or
resuming tournaments is a privileged operation. The existing separate control
API and operator-authentication contract must be considered when exposing those
routes. Removing public login must not accidentally make run controls public.

Selected by the user on November 6: a public operator page protected by Cognito
login. Ordinary archive viewers remain anonymous. Private administration remains
an alternative, not the chosen application access path. Identity Center federation
was discussed but is not selected or required for this first design.

The operator link should be omitted from normal viewer navigation. This is a
presentation preference, not an access-control mechanism. Currently App.tsx shows
the link whenever the deployment-wide controlEnabled flag is true; that is not a
per-user operator check. The desired navigation behavior is not implemented here.

Use the existing ALB/Cognito authentication contract for /operate* and
/api/control*: a page request without a valid session starts login, API access
without valid identity is rejected, and the control API separately validates
identity and checks its approved operator subjects. Cognito authentication alone
does not authorize operating a tournament. Public registration should be disabled
for an operator-only user pool; apply the existing MFA requirement.

Protect direct URL/API access and prevent origin/backend bypass. CloudFront must
not cache protected operator content, and must pass the headers, cookies and
query parameters required by the login flow. Actual login, 401/403 behavior,
logout and bypass resistance remain integration tests, not completed outcomes.

Read-only public replay requests also consume compute. Bound work at the edge
and in the application; keep simulator and control/status Services internal.
Rate limiting does not replace authorization. Network reachability does not
grant permission to alter data or operate tournaments.

## Decision register

| Area | Proposed direction | Benefit | Trade-off or alternative |
| --- | --- | --- | --- |
| Domain | Route 53 public DNS pointing at CloudFront | Stable application name and centralized AWS DNS configuration | Hosted-zone/query charges; another DNS provider could perform public name resolution |
| Public delivery | CloudFront with HTTPS; separate application and pinned-asset behaviors/origins | Cache eligible static content and provide a common public entry | Cache/header/origin configuration and request/transfer costs; API caching must be intentional |
| Public origin protection | For the internet-facing ALB candidate, restrict origin access to the intended CloudFront path | Prevent bypass of edge filtering | Compare origin restrictions with a CloudFront VPC origin before implementation; a CloudFront-only network rule alone does not identify one distribution |
| Request filtering | Basic WAF managed rules and a scoped replay/API rate rule; baseline Shield protection | Reduce common HTTP attacks and excessive request volume | WAF charges, tuning and false positives; not a guarantee against abuse or an exact compute quota |
| Internal isolation | Private workers/services, restricted security groups, enforced NetworkPolicies and separate workload permissions | Limit who can reach workloads and what each can access | Policies must include legitimate DNS/platform/storage paths and be tested |
| Active runner state | Updated target: AWS-first DynamoDB persistence redesign; retain the filesystem implementation during development | Explore managed persistence without binding active application state to one EBS volume | Requires explicit acceptance, ownership, read-consistency and recovery semantics; no migration or new recovery guarantee exists yet |
| Completed archives | Include completed tournament records in the DynamoDB redesign; retain a deliberate artifact/export contract | Key-based access to immutable completed records | Explorer queries, validation and completion visibility require redesign; large artifacts remain an object-storage concern; EFS was a candidate, not a selected deployment |
| Replay assets | Private S3 bucket delivered through CloudFront OAC | Object delivery suits pinned sprites/effects/audio; bucket need not be public | Bucket permissions, response headers, asset URL and range behavior need validation |
| Structured data | Selected direction: design and validate DynamoDB on AWS first; defer Azure adaptation | Learn AWS managed persistence while keeping tournament logic shared where practical | A future Azure backend needs its own implementation and integration tests; Cosmos DB is not selected and is not interchangeable with DynamoDB |
| Caching | CloudFront for eligible static content and the existing bounded per-process replay cache initially | Reuse current behavior and reduce repeated work | Cache duplication across API replicas; distributed cache requires a measured reason and adds a dependency |
| Operations | Application/edge/platform logs, useful metrics, alarms and a synthetic replay journey | Diagnose the failing layer and distinguish component health from user-visible success | Ingestion/storage/query costs; retention and sensitive fields need deliberate settings |
| Recovery | Backups with isolated restore checks; define RPO/RTO before a second Region | Establish what data and behavior can actually be recovered | Restore time, backup cost and ongoing drills; replication alone does not protect against every deletion or corruption |

## Storage and cache constraints

Updated decision on November 6: pursue the AWS-first DynamoDB persistence
redesign, accepting that adapting Azure persistence is a separate later project.
This supersedes EBS as the target application persistence direction, not as an
immediate change to existing workloads. Preserve the existing filesystem and
Azure implementations while the new backend is designed and validated. No cloud
resources, application storage code or data have been migrated by this decision.

Define the persistence contract before the table layout: immutable run identity,
accepted-result idempotency/conflict rejection, ownership fencing, restart reads,
derived progress, validated completion and explorer access patterns. An adapter
organizes provider-specific differences but cannot erase them. Azure Cosmos DB
remains a possible future evaluation, not an approved dependency. Prefer shared
application logic and separate cloud integrations over permanently diverging
cloud application branches; no branch change has been made.

Before migration, prove deterministic results, durable restart, safe retries,
single-writer enforcement and completed-run integrity through contract and
backend integration tests. Decide migration/export and recovery procedures
explicitly. The earlier EBS approach remains AZ-bound; scheduled snapshots alone
do not preserve every run started after the latest recovery point. No recovery
target or accepted amount of lost progress has been agreed for either design.

Treat active runner state, immutable completed archives, and pinned replay assets
as separate data classes. A DynamoDB proposal must specify exactly which class
or index it owns, the required queries, and how recovery/publication integrity
is preserved. Large artifacts can remain objects even when an index uses a table.
Do not silently replace the filesystem-backed completed-run contract.

The current explorer JSON responses use `Cache-Control: no-store`. The replay
service already caches verified successes in each API process. CloudFront API
caching therefore requires an explicit endpoint/cache-key/freshness decision;
do not override those headers with a positive minimum TTL by accident. Keep
operator responses uncached. Evaluate a distributed cache only after measuring
duplicate regeneration, hit rate, latency and simulator pressure across replicas.

## Monitoring baseline agreed for implementation

Agreed on November 6: use CloudWatch for central monitoring and log storage,
with Fluent Bit collecting Kubernetes container logs. Evaluate one installation
method for the CloudWatch agent and Fluent Bit to avoid duplicate collection.
This baseline is a design agreement, not installed collectors or live alarms.

Emit structured lifecycle, progress, persistence, publication, replay and operator
control events. Include timestamp, severity, service, event and application
version, plus relevant runId, matchId, requestId, durationMs and errorCode fields.
Keep authentication secrets and routine full battle/replay payloads out of logs.
Start with periodic progress summaries every 30-60 seconds, subject to volume
measurement; emit failures and lifecycle changes as they occur.

Measure request counts/error rates and latency by bounded route templates;
replay generation duration, cache hits/misses, busy rejections and verification
failures; accepted-battle progress/rate and time since last accepted result;
and persistence/publication failures. Collect platform CPU, memory, node
readiness, pod restarts, unschedulable pods and filesystem free space separately.

Prioritize alerts for integrity failures, result/checkpoint write failures,
unexpectedly stalled active runs, sustained user-visible failures and capacity
exhaustion. Progress monitoring must account for paused/completed runs, expected
long operations and missing telemetry. Choose thresholds from measured behavior;
no production thresholds or log-retention period have been selected yet.

Consider CloudWatch Embedded Metric Format for selected application events.
Keep dimensions bounded, such as environment, service and stage; retain unique
run/match/request identifiers as searchable log fields instead of dimensions.
Operational telemetry may be delayed, missing or duplicated and never replaces
validated durable results/checkpoints or determines recovery correctness.
Monitoring failures must not change deterministic acceptance behavior.

## AWS delivery work to implement later

Added to the implementation list on November 6: adapt the existing GitHub Actions
image publishing and digest-promotion flow from GHCR to ECR for the AWS target.
No workflow, registry, IAM role or deployment has been changed by this decision.

- Use GitHub Actions OIDC with scoped AWS publishing permissions and ECR login.
- Configure the ECR repositories and replace AWS-target image destinations.
- Preserve build-once, test-the-exact-image, commit tags and recorded digests.
- Update release validation and promotion tooling that currently requires GHCR
  references; select ECR digests in an AWS deployment overlay while preserving
  existing local and Azure references.
- If Argo CD is selected, have it reconcile the selected Git manifests; workers
  pull application images from ECR. Publishing an image alone is not a deployment.
- Include outbound GitHub access for a private Argo CD installation. ECR private
  endpoints do not provide GitHub access. Git polling is sufficient initially;
  public webhook exposure is not required for polling.
- Require rollout and smoke-test verification, controlled production-like
  promotion and a documented recovery path that preserves persistent data.

Argo CD remains a proposed delivery component. Its installation, repository
access setup and sync policies still require implementation design.

## Review order

1. Decide public viewing versus operator access and resource-exhaustion controls.
2. Place DNS, CloudFront, ALB, TLS and internal network boundaries on the diagram.
3. Decide data ownership, filesystem/object/table interfaces and recovery needs.
4. Choose cache behavior, replica placement and workload limits.
5. Complete monitoring, delivery, backup and verification paths.

For each choice, record the requirement, mechanism, rejected alternative,
failure behavior, cost implications and proof that would validate it. Keep
unresolved choices visibly marked in the diagram.

## Sources

- Current application contracts: [operator access](control-authentication.md),
  [completed archives](completed-run-explorer.md), [replays](battle-replays.md).
- [CloudFront ALB origin restrictions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/restrict-access-to-load-balancer.html)
  and [S3 OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html).
- [WAF rate rules](https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based.html)
  and [baseline DDoS protection](https://docs.aws.amazon.com/waf/latest/developerguide/shield-chapter.html).
- [EBS AZ constraints](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volumes.html),
  [Regional EFS](https://docs.aws.amazon.com/efs/latest/ug/creating-using-create-fs.html),
  and [DynamoDB with large artifacts in S3](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-use-s3-too.html).
- Pricing inputs for a later workload estimate: [EBS](https://aws.amazon.com/ebs/pricing/),
  [EFS](https://aws.amazon.com/efs/pricing/), [S3](https://aws.amazon.com/s3/pricing/),
  [CloudFront](https://aws.amazon.com/cloudfront/pricing/), [WAF](https://aws.amazon.com/waf/pricing/).
