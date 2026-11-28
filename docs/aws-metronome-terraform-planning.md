# Metronome persistence: Terraform planning handoff

Checkpoint: November 6, 2026. This is local Phase 5 preparation. No AWS account
was queried, no real provider plan/refresh was run, and no resources, roles,
associations or workloads were created. Existing Azure and filesystem resources
remain outside this change. Continue using the
[implementation plan](aws-metronome-implementation-plan.md) and
[application persistence contract](aws-metronome-persistence-contract.md).

## Prepared configuration

The [retained root](../infra/aws/retained/README.md) owns the journal and report
bucket. The [lab root](../infra/aws/lab/README.md) looks up those resources and
owns the workload roles, Pod Identity associations and gateway routes. Each root
independently defaults `enable_dynamodb_persistence` to `false`. Review the
retained plan first and use the same journal name in both roots. Infrastructure
and application backend changes each have their own rollout step.

| Resource | Proposed configuration and boundary |
| --- | --- |
| Tournament table | Single Region, on-demand, string `pk`/`sk`, no GSI/TTL/stream/replica; existing journal key contract |
| Table protection | Deletion protection, Terraform `prevent_destroy`, PITR with 35-day window; no automatic accepted-data expiry |
| Table encryption | Default AWS-owned encryption, which DynamoDB always applies; no additional customer-managed key or application KMS permissions |
| Report objects | Separate private bucket, prefix `artifacts/sha256/`; content-addressed hash/size references preserve existing large report downloads |
| Bucket protection | Block Public Access, BucketOwnerEnforced, versioning, SSE-S3 AES256, TLS-only policy, conditional object creation, `force_destroy = false`, `prevent_destroy` |
| Pod Identity | Separate runner, publisher/finalizer and explorer roles/ServiceAccount associations, restricted by cluster ARN, namespace and ServiceAccount request tags |
| DynamoDB endpoint | Regional gateway endpoint associated with the existing private route table; policy limits application actions to the table and workload roles |
| S3 endpoint | Regional gateway endpoint on the same private route table, standard full endpoint policy; scoped workload IAM and private bucket policy still authorize access |

AWS-owned DynamoDB encryption avoids extra key administration and KMS request
costs in this learning baseline. Encryption remains active when no KMS key is
selected. A later customer-managed-key requirement needs a separate permission,
cost and recovery review.
[DynamoDB encryption choices](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/encryption.howitworks.html).
PITR provides up to 35 days of recoverable history and restores into another
table; it is not proof of application recovery or an agreed RPO/RTO.
[PITR behavior](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Point-in-time-recovery.html).

Reports use a different bucket from any future pinned replay-asset origin.
Nothing uploads the ignored replay snapshot, changes its browser URL, or creates
public S3 access. Report/export object retention has no expiry policy yet;
versioned storage growth must be costed before enabling it. No application role
can delete objects or table items. Conditional PutObject is enforced on the
artifact prefix; the current adapter uses single PutObject with If-None-Match.
Multipart, copy and cleanup operations require an explicit later contract.
[Conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html),
[enforcement](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html).

## Identity, permission and route ownership

| Component/owner | Intended authority | Required path |
| --- | --- | --- |
| Terraform operator/delivery identity | Separately authorized infrastructure changes; no runtime use | AWS control APIs; deployment permissions are not generated or granted here |
| Worker node | Existing node/bootstrap and ECR-pull permissions, Pod Identity Agent's EKS Auth call | Existing NAT for ECR/API/bootstrap, S3 gateway for regional S3 layers |
| Runner | Frozen run state, conditional accepted writes, ownership and completion operations; exact table, no S3 permissions | Simulator Service, DynamoDB gateway, Pod Identity Agent and DNS |
| Publisher/finalizer | Independent canonical validation, report access and immutable publication operations; its own role | Same table/report paths; no process-control or IAM administration |
| Explorer | GetItem/Query on the table, GetObject on the report prefix; no mutation | Published-run validation, report download and private simulator replay path |
| Control API | Existing Kubernetes reservation/ConfigMap/Job reconciliation; no application DynamoDB/S3 grant | Private Kubernetes API, runner status and DNS |
| Simulator and web | No application AWS role or data permissions | Their documented private service/API/asset paths only |
| Future monitoring collectors | Separate collection permissions and configuration | Not attached to these application roles |

The table contains active and completed data together. Explorer IAM read access
therefore includes active `RUN#` records needed to independently reconstruct a
published run. The application publication/validation gate enforces archive-only
HTTP behavior; this single-table layout does not provide an IAM partition that
contains only completed data. Runner/publisher roles are separate identities,
but both currently need the shared journal's write operations. Only the publisher
receives report-object write access; the runner receives no object statement. IAM does not
replace conditional immutability, ownership fencing or canonical validation.

`policies/runtime-baseline.json` was generated locally with IAM Policy Autopilot
0.4.0 from runtime SDK call files and the Terraform directory. Its conservative
extras are filtered through explicit reviewed operation allowlists; its broad
resource patterns are replaced by the exact table and object prefix. Never
attach the raw generated baseline. Underlying GetItem, PutItem, UpdateItem and
ConditionCheckItem permissions authorize the corresponding transaction actions;
there is no separate invented TransactWriteItems IAM grant.
[Transaction IAM](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html).

The default ServiceAccounts are `metronome-runner`, `metronome-publisher`, and
`metronome-explorer-api` in `autoscaling-lab`. Terraform creates only EKS
associations, not Kubernetes ServiceAccounts or application manifests. Future
generated Jobs must use `RUNNER_SERVICE_ACCOUNT` and `PUBLISHER_SERVICE_ACCOUNT`
matching these associations; the explorer Deployment must select its own
ServiceAccount. Do not reuse the control API or node identity.
Pod Identity associations require no ServiceAccount role annotation.
[Association behavior](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-association.html).

AWS-mode clients use the SDK's default credential chain with an explicit Region,
not static credentials or local-test signing values. Credentials earlier in that
chain can override Pod Identity, so cloud manifests must omit local test
credential/endpoint configuration. Pod Identity support requires a sufficiently
recent SDK; the repository's pinned v3 SDK must remain above AWS's documented
minimum. The existing foundation retains IMDSv2/hop-limit isolation and the
Pod Identity Agent add-on. Agent reachability, projected identity injection and
actual role isolation still require authorized EKS integration proof.
[SDK flow](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-minimum-sdk.html),
[trust policy tags](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-role.html).

The existing VPC has two private subnets sharing one private route table and
one zonal NAT in `ap-southeast-1a`. This preparation does not resize workers,
add a second NAT, change subnets or claim AZ-loss resilience. DynamoDB/S3 gateway
prefix-list routes handle those regional services without NAT. ECR APIs, EKS
Auth, logging, GitHub and other internet/control-plane dependencies still need
their intended egress paths. The Pod Identity Agent must reach EKS Auth; if
internet egress is removed, an `eks-auth` interface endpoint is required.
That endpoint's ENIs/private DNS/security group and cost belong in the reviewed
endpoint-versus-NAT decision before applying an isolated-cluster design.
[Private-cluster dependencies](https://docs.aws.amazon.com/eks/latest/userguide/private-clusters.html).

Gateway endpoints have no security groups. Worker security groups, NACLs and
NetworkPolicies must still permit the required service traffic and DNS. Test
Pod-to-Agent traffic as well as the agent-to-EKS-Auth path; an application policy
must not block its identity provider. A service endpoint route is not IAM
authorization. S3's route captures **all** regional S3 traffic, including ECR
layers and bootstrap resources. Its standard endpoint policy preserves those
dependencies; it does not grant applications access beyond their own IAM and
bucket policies. Creating an endpoint can interrupt existing connections, so
future rollout must test SDK reconnection without active accepted-write work.
[DynamoDB gateway](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-ddb.html),
[S3 gateway](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html),
[ECR layer dependency](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html).

## Local checks and application handoff

Safe local checks do not require AWS login or credentials:

```powershell
terraform -chdir=infra/aws/lab init -backend=false -lockfile=readonly
terraform -chdir=infra/aws/lab fmt -check -recursive
terraform -chdir=infra/aws/lab validate
terraform -chdir=infra/aws/lab test
terraform -chdir=infra/aws/retained init -backend=false -lockfile=readonly
terraform -chdir=infra/aws/retained fmt -check -recursive
terraform -chdir=infra/aws/retained validate
terraform -chdir=infra/aws/retained test
node --test infra/aws/tools/foundation-guards.test.mjs infra/aws/tools/persistence-guards.test.mjs
```

The test files use `mock_provider "aws"` and `command = plan`. Their state is
isolated from deployment state and all provider/data reads are mocked. Do not
replace this with an ordinary `terraform plan`, `refresh`, `apply`, `aws-lab
check`, login or IAM upload during local implementation. The existing lab README
also describes later live commands; those remain outside this session's scope.
[Terraform provider mocks](https://developer.hashicorp.com/terraform/language/tests/mocking).

To refresh the deterministic permission baseline after SDK-operation changes:

```powershell
node infra/aws/tools/generate-runtime-policy-baseline.mjs
```

The underlying command is `uvx iam-policy-autopilot@0.4.0 generate-policies`
with absolute runtime source paths, `--region ap-southeast-1 --account
206690614118 --service-hints dynamodb s3 --tf-dir <absolute infra/aws/lab>
--pretty`. To evaluate a newer generator, the installed AWS IAM skill's proposed
entry point is `uvx iam-policy-autopilot@latest generate-policies --help`; review
and pin its output before updating the baseline. No `--upload-policies` option
is used. This analysis may download tooling/service metadata and never creates
an IAM identity or queries the account.

The lab root's `tournament_persistence` output supplies the deployment handoff: backend, Region,
table name, report bucket/prefix, namespace, ServiceAccounts and role ARNs.
After separately authorized provisioning, map it to
`TOURNAMENT_STORAGE_BACKEND=dynamodb`, `DYNAMODB_TABLE_NAME`, `AWS_REGION`,
`TOURNAMENT_REPORT_BUCKET`, and the Job/Deployment ServiceAccount fields. Keep
filesystem/Azure settings in their existing deployments. Changing application
configuration must not start a tournament or switch an existing active run's
backend. No ECR image is published or selected by this Terraform change.

Actual local results on this checkpoint: Terraform 1.16.5 with the existing
locked AWS provider 6.68.0 passed format checking, configuration validation and
all nine mocked plan runs (three existing foundation cases and six persistence
cases). Ten Node guard tests passed, including rejection of the new persistence
resources by the foundation teardown path. IAM baseline generation completed
locally; it is not an IAM simulator, cloud access test or real-service validation.

## November 9 workload and public entry review

Local format checking, Terraform validation, all nine mocked plan cases and
14 guard and DynamoDB Job wiring tests passed. The existing local explorer,
GitOps development and production, and Azure application overlays rendered.
The local and Azure explorers still select filesystem storage. The GitOps
development overlay still selects a GHCR simulator digest. No live provider
plan ran.

The [AWS archive overlay](../k8s/aws/README.md) now maps the explorer's table,
bucket and ServiceAccount to the lab configuration and points an internal
HTTPS Ingress at the dashboard. The controller owns the ALB. Lab Terraform
optionally provides the controller's Pod Identity and security groups. Use
reviewed ECR image digests for a live rollout. The archive overlay has no
operator controls, tournament or publication Job. A later operator slice must
wire the control API to the runner and publisher ServiceAccounts and verify
namespace RBAC, the runner status Service, NetworkPolicies and private paths.

Route 53 and CloudFront are in Phase 7. The separate
[edge Terraform root](../infra/aws/edge/README.md) now defines the delegated zone,
two regional certificates, a private CloudFront origin and dashboard aliases.
The controller and ALB are prepared locally. Replay asset delivery, WAF and
Cognito remain future slices. The edge root has separate state from persistence.

| Public entry component | Recommended starting design |
| --- | --- |
| Domain and TLS | Use a Route 53 alias from the chosen app hostname to CloudFront. Confirm who owns the hosted zone before planning records. Put the viewer ACM certificate in `us-east-1` and the HTTPS ALB certificate in the workload Region. |
| Application origin | The edge root uses a CloudFront VPC origin with an internal ALB in Singapore. The AWS Load Balancer Controller owns the ALB, listener and targets from the archive Ingress. Prove origin TLS before public use, then validate the Cognito callback and ALB IPv4 egress when adding operator access. |
| Cache and auth | Cache versioned frontend assets. Keep `/api/*`, `/operate*`, `/oauth2/idpresponse` and `/auth/logout` uncached, preserving required methods, query strings, cookies, `Host` and `Origin`. Verify status codes and error caching separately, including unauthenticated requests and a run becoming visible after publication. |
| Replay origin | Serve the pinned replay snapshot from a separate private S3 bucket through distribution-scoped OAC. Keep the report bucket behind the explorer API. Preserve the configured versioned asset base, keep it distinct from the frontend `/assets/` path, and verify sandbox headers, CORS, MIME types and audio range responses. |

Use the [operator authentication contract](control-authentication.md) for
listener rules, canonical hostname, MFA and bypass tests. Confirm the app
hostname, DNS ownership, origin choice and cost envelope before a live plan.
[Route 53 aliases](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/routing-to-cloudfront-distribution.html),
[CloudFront certificates](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html),
[VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html),
[public ALB restrictions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/restrict-access-to-load-balancer.html),
[ALB authentication](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html),
[error caching](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/custom-error-pages-expiration.html),
[S3 OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html).

## November 10 replay origin design

Use the existing CloudFront hostname and reserve
`/replay-assets/c0f6bfc-2026-10-05/` for the pinned release. An ordered
`/replay-assets/*` behavior should route to a separate private S3 REST origin.
Keep objects under the corresponding key prefix so no rewrite is needed.
Use an always-signing OAC and a bucket policy that grants `s3:GetObject` on that
asset prefix to the CloudFront service principal only for this distribution
ARN. Keep S3 Block Public Access enabled. Reports remain behind the explorer.

Use long-lived caching on immutable versioned paths. Preserve asset MIME types,
and test the opaque replay iframe's requests before changing CORS or CSP. Check
sprites, effects, audio playback and byte ranges (`206` with `Content-Range`),
missing-object behavior, and denial for direct anonymous S3 requests. In the
browser, verify a saved replay and confirm that all asset requests use the
approved origin. Set the dashboard asset base only after those checks. The
archive overlay currently leaves the replay asset base empty.

This is an implementation design. The bucket, behavior, asset upload and live
checks are still pending.
[CloudFront OAC](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html),
[CloudFront range requests](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/RangeGETs.html).

## Recovery, rollback and approval gates

Application rollback selects a compatible tested image/configuration and leaves
the table, object bucket, PITR and historical evidence in place. Reverting code
cannot undo accepted results or safely reverse an incompatible schema. Disabling
the Terraform flag after provisioning would request removal; the destruction
guards intentionally block that. Do not remove `prevent_destroy`, disable table
deletion protection, force bucket cleanup, run destroy, or manipulate state to
bypass retention without a separately reviewed data-preserving procedure.

The existing foundation teardown tool deliberately rejects all new storage,
application roles, Pod Identity associations and endpoint resources. Its
allowlist has not been expanded into an application cleanup tool. This prevents
the old empty-foundation workflow from silently deleting tournament evidence.
Do not try to "fix" its refusal by adding storage to the destructive allowlist.

Before any real provider plan or apply, settle resource ownership/import for any
console-created foundation, account/Region/domain scope, funding/lab window,
workload capacity, NAT/endpoint availability choice, data retention and RPO/RTO.
Review the exact role policies and Kubernetes admission restrictions on who can
create Pods/Jobs with those ServiceAccounts. Then obtain explicit authorization
for the intended cloud resources and IAM changes. Provisioning authority does
not imply image publication, shared deployment or starting a tournament.

Remaining proof includes real DynamoDB conditions/consistency/throttling,
S3 conditional-write/hash/range behavior, role-denied mutations, Pod Identity
and node isolation, gateway/NetworkPolicy connectivity, retry/finalization and
independent explorer validation across Jobs, isolated backup restore and
schema-compatible rollback. Configure and cost CloudWatch operational metrics,
S3 access logging/CloudTrail data events and their encrypted restricted log
destinations in the observability phase; no collector or log destination is
silently installed here. Public ALB/CloudFront/WAF/Cognito/replay-origin work and
delivery promotion remain later phases.
