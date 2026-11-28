# Metronome as an AWS reasoning lab

## Post-audit rework direction - November 6, 2026

The user wants to apply the audit lessons to Metronome. This is the active
direction for discovery and local rework planning. The dated preparation window
below is historical. Use the actual application requirements to decide changes;
the generic two-Region web application remains a separate audit exercise.

Current handoff: the [implementation plan](aws-metronome-implementation-plan.md)
consolidates the November 6 decisions. The user selected an AWS-first DynamoDB
persistence redesign, preserving the existing behavioral guarantees and keeping
the filesystem/Azure implementation as a reference. Azure database adaptation
is deferred. Implementation is explicitly for a later session, beginning with
the baseline inventory, query matrix and additive persistence contract.

The user clarified that the rework must choose a secure target architecture,
not only document the current flow. Evaluate Route 53, CloudFront, access and
abuse controls, storage alternatives including DynamoDB, and caching with their
benefits and costs. Use the [architecture decision register](aws-metronome-architecture-decisions.md)
as a proposal to work through together. Public viewing without login does not
authorize exposing privileged tournament controls without protection. Storage
implementation still requires an explicit contract, migration design and proof.

Start with a single-Region application baseline and prove its behavior before
deciding regional recovery infrastructure. Retain the existing Azure reference
and Terraform AWS foundation. Cloud provisioning and shared deployment still
require explicit authorization. The earlier console-first requirement is recorded
below; the transition into an implementation session needs its execution order
settled rather than silently assuming Terraform apply is authorized.

### Findings verified from current files

- The base explorer web and API Deployments each specify one replica
  (`k8s/explorer/web-deployment.yaml`, `api-deployment.yaml`). This is a base
  manifest observation, not a finding about effective overlays or live workloads.
- NGINX proxies `/api/` to `metronome-explorer-api:3001`; its own readiness
  endpoint returns 200 without testing the API (`explorer-web/nginx.conf`).
- API readiness checks that the archive root is a readable directory
  (`explorer-api/src/server.js`). This does not prove that a selected run can be
  loaded or a replay generated. Narrow component readiness is not inherently a
  defect; do not couple every pod probe to all downstream services by default.
- The explorer contract remains filesystem-backed and validates completed-run
  artifacts (`docs/completed-run-explorer.md`). Increasing replicas requires
  checking storage access, replay concurrency and resource requirements first.
- The current Terraform network has two private subnet associations sharing a
  route table whose default route targets one zonal NAT in public subnet a
  (`infra/aws/lab/network.tf`). Record this egress dependency separately from
  application availability; it is not evidence that a second NAT is required
  for the learning baseline.
- Optional Kubernetes-native tournament controls are already documented in
  `docs/tournament-controls.md`. Include that boundary in the inventory when
  enabled; do not assume the only control option is the local-process adapter.

The knowledge graph points to this checkout but reports changed file metadata;
NGINX coverage is unusable. Findings above were checked against current files.
No live cluster was inspected, manifests applied, or failure experiment run.

### Rework sequence and proof

| Stage | Decision or change | Completion evidence |
| --- | --- | --- |
| 1. Current behavior | Inventory effective deployment overlays, request paths, optional control routes, storage owners and failure responses | A component map distinguishing existing behavior from proposals; a bounded 503 investigation path |
| 2. Service availability | Choose replica placement and capacity for web, API and simulator independently, after checking shared storage and per-replica limits | Rendered configuration and an authorized bounded test showing what happens when one pod becomes unavailable |
| 3. Durable recovery | Preserve singleton runner ownership and coordinated state; separate completed archives and replay assets | Restart and isolated restore evidence, with no loss/duplication of accepted results or mutation of completed archives |
| 4. AWS integration | Complete the chosen entry, identity, storage and outbound paths against actual application needs | Explained route/security/authorization paths and approved end-to-end checks; resource presence alone is insufficient |
| 5. Delivery and diagnosis | Reuse tested immutable image digests, verify rollouts and smoke tests, correlate failures across web/API/simulator | A traceable release, a deliberate bounded failure with an explained symptom, and a demonstrated safe recovery path |
| 6. Regional recovery decision | Define acceptable data loss, recovery time and which state must move before selecting a second Region | A justified recovery design and later a measured drill; Kubernetes manifests alone do not replicate application state |

Begin stage 1 with a user journey: open a completed run and replay a battle.
Trace browser -> web proxy -> explorer API -> archive and simulator -> replay
assets. Distinguish a web failure, an API failure, missing/invalid artifacts,
simulator failure and asset-delivery failure. Use these observations to choose
the first implementation change. Do not add Aurora, SQS, Argo CD or a second
cluster simply because they appeared in the generic audit diagram.

This original sequence predates the detailed November 6 decisions. Use the linked
implementation plan for current selections and unresolved capacity/configuration
choices. Validate proportional to each actual change.

## Earlier pre-audit proposal

Planning checkpoint: November 2, 2026, Asia/Saigon.

The mentor mock knowledge audit is Tuesday, November 3. The main knowledge
audit is Wednesday, November 4. These are AWS course assessments; using
Metronome as a learning example does not change their confirmed scope.

This is a proposed bounded practical-learning sequence. It is not a claim of
deployment, live AWS inventory, measured performance, or completed course labs.
No cloud resources or permissions were changed while preparing it.

## Why this project

The application supplies concrete requirements and observable boundaries:

- Simulator: stateless HTTP battle computation; safe replica replacement must
  preserve deterministic results for the same accepted inputs and versions.
- Runner: singleton orchestration with coordinated durable recovery artifacts.
  Additional simulator replicas do not justify additional active runners.
- Explorer: read-only HTTP access to validated completed-run artifacts. Its
  current storage contract is filesystem-backed.
- Replay assets: pinned self-hosted assets, with delivery requirements including
  MIME types, caching and range responses.

Use these needs to explain AWS choices. RDS, DynamoDB, SQS, SNS, NLB and other
course services are comparison exercises unless an actual requirement warrants
their introduction. Do not redesign the application just to demonstrate them.

## Starting evidence

The [existing EKS foundation](aws-eks-foundation.md) is prepared locally; its
documented validation and read-only plan are historical, not evidence that it
is deployed now. The current source describes VPC `10.30.0.0/16`, two public
and two private subnets, an IGW, one zonal NAT, and a two-worker EKS node group.
Both private subnets use the same private route table and NAT in AZ a.

The foundation does not itself deploy Metronome or complete its load balancing,
persistent application storage, asset delivery or application scaling.
Re-check readiness, versions, identity, permissions, current pricing and account
eligibility before an approved build window.

The mentor's console-first requirement remains the recorded execution order.
Use Terraform as an explanation/reference during that phase, not as an
unreviewed apply shortcut. Console-created resources are not automatically
owned by the existing Terraform state or teardown tool. Later adoption/import
or rebuild requires an explicit ownership decision.

## Learning loop for every change

1. State the requirement and predict the behavior in plain language.
2. Identify the smallest setting/resource that affects it.
3. Make one deliberate change during an authorized lab session.
4. Observe a relevant signal, such as a route association, HTTP result, health
   transition, AWS authorization result or durable artifact.
5. Explain the outcome and one tradeoff without referring to the instructions.
6. Record resource ownership, evidence and the restoration/cleanup step.

Do not equate a console setting with a successful end-to-end test. Route-table
inspection proves configuration; actual packet/application behavior requires
a running workload and an appropriate test.

## Milestones

| Milestone | Bounded result | Reasoning to practise | Evidence |
| --- | --- | --- | --- |
| 1. Network foundation | Explain and, in an authorized session, build/inspect the project VPC, subnet associations, routes and security boundaries | Why private workers need outbound access; why the ALB inbound path differs; one NAT's AZ dependency | Actual route/subnet associations; later connection checks from a private workload |
| 2. Identity and administration | Establish the required operator, control-plane and workload identities and an agreed administration path | AWS IAM versus Kubernetes RBAC; who assumes a role versus what it permits; SSH versus Session Manager dependencies | Relevant policies/access entries and a successful authorized connection, without exposing credentials |
| 3. Minimal real workload | Run only the simulator on the usable EKS foundation, initially through restricted administration/private access | Why the simulator can have replicas; EC2 versus Pods; liveness versus readiness | Ready workload, `/health/ready`, and a bounded known-input battle request |
| 4. Application entry | Add the intended HTTP entry/controller and minimal web/API path when prerequisite milestones work | ALB versus NLB; listeners, rules, target groups, private targets; SGs versus health checks | Successful request and correct health/routing observations; restore a deliberately changed lab health-check setting |
| 5. Persistence and recovery | Add the singleton runner and completed-run storage with explicit retention/recovery requirements | EBS versus EFS; restart versus storage-loss recovery; RPO/RTO; why scaling compute does not replicate data | Small approved run/fixture, isolated backup restore and artifact validation; never delete the only data copy |
| 6. Assets and private service access | Deliver pinned replay assets through the appropriate S3/CloudFront path; evaluate an S3 endpoint where the workload needs it | Object versus filesystem storage; OAC; cache TTL/invalidation; gateway route versus interface ENI | Asset responses, range/MIME/cache checks, selected endpoint-route or DNS checks, no public Showdown asset dependency |
| 7. Scaling and operations | Apply measured bounded load and inspect relevant monitoring/audit data | HPA versus node autoscaling; application bottleneck versus downstream pressure; CloudWatch versus CloudTrail versus Config | Observed scaling/latency/error signals and explanation of the relevant limit; stop load after the exercise |

These are learning milestones, not a promise to complete the full migration
before Wednesday. Do not leave unaudited paid resources running while a later
milestone is deferred. Agree an active build window, ownership tags, resource
scope and cleanup inventory before provisioning. Preserve persistent data and
shared resources; deletion remains separately authorized.

## Use of the remaining assessment window

- **Monday, November 2:** start with milestone 1 and the actual project request
  paths. Use focused practical blocks, with a reasoning check after each. Move
  to the minimal simulator only if the foundation and access path are ready.
  Record the last verified checkpoint rather than rushing the full stack.
- **Tuesday, November 3:** use the mentor mock audit to identify the highest
  impact gaps. Reproduce or explain those gaps using the working checkpoint;
  preserve time for course services that Metronome does not naturally use.
- **Wednesday, November 4:** review the decision notes and observed failure
  cases. Avoid introducing new infrastructure immediately before the main audit.
- **After the main audit:** continue the remaining project milestones and the
  deferred course work. Keep their completion records separate.

If a practical step consumes a focused block without producing new evidence,
save the exact error, classify the blocker and return to the last working
checkpoint. Do not spend the entire preparation window debugging bootstrap.

## First project reasoning exercise

The existing private route table is effectively:

| Destination | Target |
| --- | --- |
| `10.30.0.0/16` | VPC local routing |
| `0.0.0.0/0` | The zonal NAT in public subnet a |

The public route table has the VPC-local route and `0.0.0.0/0` to the IGW.

Trace these before creating anything:

1. A worker in private subnet b calls an external container registry.
2. An operator reaches the restricted EKS API endpoint.
3. A browser eventually reaches the application through its public ALB.
4. The NAT's AZ becomes unavailable while private workloads in the other AZ
   remain running: distinguish existing internal service traffic from new
   image pulls and outbound API calls.

For each path, identify destination, route, security checks, authentication,
failure symptoms and the console evidence you would inspect. This is the
starting exercise; these scenarios have not been executed against AWS here.
