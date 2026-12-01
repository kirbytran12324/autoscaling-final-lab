# AWS EKS learning foundation

The [retained AWS root](../retained/README.md) owns DynamoDB, report storage, ECR,
and the GitHub publishing role. Enable `enable_dynamodb_persistence` here after
the retained journal and report bucket are available. The lab looks them up
and owns the EKS workload identities and VPC gateway endpoints. Use the same
account, Region, and `tournament_table_name` in both roots.

October 22 scope update: the active assignment is now the seven portal course
labs, with a general knowledge audit on October 28. Separate EKS/application
implementation is deferred. Preserve this configuration as reference; do not
apply it as part of the course-lab sprint. The execution-order notes below
describe the earlier project plan.

Execution order updated October 21: the required lab must be completed in the
AWS console before its IaC implementation. Keep this prepared configuration as
a reference until that phase is complete. This applies to the main AWS/EKS
project by explicit mentor request, alongside the console-oriented course labs.
Their account/cleanup boundaries and the later import-versus-rebuild handoff
still need review. Terraform state and the foundation teardown tool do not
automatically own console-created resources.

Local configuration is complete for the first EKS foundation. On October 19,
2026, Terraform validation, three mocked Terraform tests, nine lifecycle-tool
tests, and a real read-only AWS plan passed. The plan proposed **57 creates,
zero updates, zero deletions**. Nothing has been applied or destroyed.

This prepares a Kubernetes platform; it does not deploy the tournament app.
Read [the file-by-file walkthrough](../../../docs/aws-eks-foundation.md) before
considering a future deployment. The Azure reference and current GHCR release
pipeline are preserved.

## What Terraform would create

- VPC `10.30.0.0/16`, two public and two private subnets across Singapore AZs
  `a` and `b`, route tables, an internet gateway, and one zonal NAT/public IPv4.
- Custom worker, EKS, EFS-placeholder, and CloudShell security groups.
- VPC Flow Logs and EKS API/audit/authenticator logs, retained for seven days.
- EKS `metronome-lab`, Kubernetes `1.35`, private API access and a public API
  restricted to the administrator's `/32`; explicit human cluster access.
- One managed group with two `t3.medium` Amazon Linux 2023 workers, private
  addresses, encrypted 30 GiB gp3 root disks, and IMDSv2 with hop limit 1.
- Managed VPC CNI, kube-proxy, CoreDNS, and Pod Identity Agent add-ons.
  CNI uses a separate Pod Identity role; NetworkPolicy support is enabled.

The AWS EKS AMI and add-on versions are pinned in `versions.tf`; the AWS
provider remains locked to `6.68.0`. The AMI root-device mapping and compatible
add-on defaults were verified using Singapore read-only APIs on October 19.
Region validation rejects other Regions until their AZ/image pins are reviewed.

The default foundation excludes application workloads, actual EBS data PVCs/EFS,
CSI storage drivers, ALB/Gateway controller, Cognito, certificates/DNS, S3/CloudFront,
Argo CD expansion, Rancher, autoscaling, or a CloudShell VPC environment.
The empty EFS security group does not create a filesystem. No application
NetworkPolicies exist yet; enabling the policy engine alone does not isolate Pods.

`enable_archive_alb` optionally prepares the controller Pod Identity and the
internal archive ALB security groups. The AWS archive overlay and pinned Helm
values are separate from the foundation state. See the
[ALB and workload handoff](../../../k8s/aws/README.md).

## Offline local validation

Use PowerShell in the repository. Terraform is the sole local state owner;
keep state and its backups out of Git. Never create a second independent state
in CloudShell. The existing default VPC is read, not adopted for management.

```powershell
terraform -chdir=infra/aws/lab init -backend=false -lockfile=readonly -input=false
terraform -chdir=infra/aws/lab fmt -check -recursive
terraform -chdir=infra/aws/lab validate
terraform -chdir=infra/aws/lab test
node --test infra/aws/tools/foundation-guards.test.mjs infra/aws/tools/persistence-guards.test.mjs
```

The ignored `lab.auto.tfvars` supplies `admin_ipv4_cidr = "YOUR.IP.ADDRESS/32"`.
Update it after moving networks if you need local Kubernetes API access. This
is unrelated to Terraform's ability to call the public AWS management APIs.
Do not use `0.0.0.0/0` for the API. AWS IAM and EKS access entries still apply.

The live provider uses the `metronome-terraform` credential-process profile,
backed by `metronome-lab`, and validates the account ID. After live access is
approved, check the identity and default workspace and review the live plan:

```powershell
node infra/aws/tools/aws-lab.mjs check
node infra/aws/tools/pricing.mjs
```

These require `aws`, `terraform`, and Node.js on PATH. The tools accept
`TERRAFORM_BIN` if Terraform is installed outside PATH. AWS commands use the
explicit lab profile and Region. The pricing tool uses the public Price List
API in `us-east-1` to quote **Singapore** products; it does not create resources.

## Cost and deployment gates

The October 19 Price List API quote estimates **$0.27749/hour**, approximately
**$2.22 for eight hours** or **$6.66 for 24 hours**, before credits. It includes
two workers, 60 GiB of gp3 using a 730-hour monthly approximation, one NAT,
one public IPv4, and standard EKS cluster hours. NAT processing adds $0.059/GB.
Logs, cross-AZ/internet transfer, update surge, taxes, and later services are
excluded. Re-run the quote before deployment; the $20 target is not a cap.
See the [AWS Price List API](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_pricing_GetProducts.html).

The read-only account-plan API returned `FREE` / `ACTIVE` on October 19.
This is not evidence that every create operation or EC2 quota is available.
Check current account restrictions, credit eligibility and regional quotas
before apply. No account upgrade is part of this configuration.

Additional gates: review the IAM managed-policy scopes, current `/32`, latest
plan, intended session duration, state backups, and cleanup coverage. Two small
workers are a platform learning baseline, not measured capacity for the full app.
Default managed-node updates may temporarily exceed steady-state size; minimum,
desired, and maximum two are not a hard spending limit.

## Later live verification - not run yet

After an explicitly requested deployment:

```powershell
node infra/aws/tools/aws-lab.mjs verify
```

This performs read-only AWS/Kubernetes checks using a temporary kubeconfig,
without changing the default kubeconfig or Docker Desktop context. It checks
two Ready nodes, system rollouts and add-on health. It also refuses unexpected
application objects, because this command validates an empty foundation.
It needs `kubectl` on PATH and network access through the allowed public `/32`.

Routine administration can later use a VPC-connected CloudShell with the output
subnet/group IDs. Its files are ephemeral. Its environment is not created here.
Packet-level DNS, allowed/denied NetworkPolicy connections, Pod Identity/CNI
bootstrap, logs, AMI rollout behavior, and full lifecycle testing await AWS.
Do not describe planning or mocked tests as live integration evidence.

## Start and stop the archive preview

Run these commands from the repository root in the checkout that owns the
local lab and edge Terraform state. The script looks up your current public
IPv4 through `https://checkip.amazonaws.com` and uses a `/32` to update the
EKS public endpoint allowlist. Startup also allows that address through the
preview WAF and checks HTTPS from your laptop. Set
`--admin-ipv4-cidr=YOUR.PUBLIC.IP/32` to override the lookup.

**Start the preview**

```powershell
node infra/aws/tools/aws-preview.mjs up --confirm-account=206690614118
```

Startup uses the existing retained S3 bucket, DynamoDB table, and image
repositories. It requires the delegated `aws.kirbymoto.me` hosted zone, issued
ACM certificates in Singapore and Virginia, and the approved ECR release
receipt at `.validation/ecr-release.json`. Use `--receipt=PATH` if you keep the
receipt elsewhere. Startup checks public DNS delegation and falls back to
Google Public DNS over HTTPS if the local DNS query fails.
Startup creates the EKS lab, installs the load balancer
controller and archive workloads, and waits for the internal ALB and
CloudFront. It checks the dashboard, readiness, and catalog over HTTPS. If
`sample-32-002` is published, it also verifies two match pages and the report
against the committed fixture digest. A first preview reports archive verification
pending and prints the reviewed `deployment.env` path for the separate
[fixture import](../../../k8s/aws/README.md#prepare-the-first-archive-fixture).
Public dashboard DNS stays unpublished. Tournament execution is separate.

If delayed VPC Flow Logs delivery recreates `/metronome/lab/vpc-flow` after
shutdown, startup checks that exact group and imports it into the lab
Terraform state as part of the reviewed startup plan. It sets the normal
seven-day retention and lab tags. Startup stops before provisioning if
the group has conflicting settings or is still a flow log destination.

**Stop the preview**

```powershell
node infra/aws/tools/aws-preview.mjs down --confirm-account=206690614118
```

If you previously created a VPC-connected CloudShell environment for the
lab, delete that environment in the AWS console and wait for its network
interface to disappear. The stop command checks for the interface before
making changes. Future preview runs use the laptop's EKS access and require
no CloudShell environment.

Shutdown detaches CloudFront, removes the Ingress while the controller is
still running, and waits for the ALB and target groups to disappear before
destroying the cluster, workers, NAT gateway, lab VPC, and lab log groups.
It recognizes the completed sample import and its verified ConfigMap,
publisher ServiceAccount, and Job-owned Pods during the namespace inventory.
It stops for running, failed, or unreviewed Jobs. Export any logs you need before
stopping. Thirty seconds after destruction, shutdown checks the exact VPC flow
log group and reports a late group for explicit review. Check again later when
retiring the lab because delayed delivery can extend past that window.
ECR images, DynamoDB records, S3
reports, the hosted zone, certificates, and account identity remain. Retained
storage and DNS can still incur charges.

Both commands use the `metronome-terraform` profile backed by a current
`metronome-lab` login. Use Node.js, AWS CLI v2, Terraform, kubectl, Helm 3,
and curl available. Startup also needs Python with PyYAML. On Windows the
preview uses the portable Helm and Python virtual environment under
`.validation/` when present. Set `TERRAFORM_BIN`, `KUBECTL_BIN`, `HELM_BIN`,
or `PYTHON_BIN` to use a specific executable.

Run one lifecycle operation at a time. If a step fails or your network
changes, address the reported prerequisite and retry the same command.
Review unexpected Terraform changes before retrying.
Saved plans and temporary Kubernetes configuration are under the ignored
`.validation/aws-preview-*` directories.

## Teardown after an approved deployment

Use the preview stop command above for routine archive sessions. This section
documents the lower-level procedure for foundation-only deployments and
manual recovery.

Impact: terminates workers, deletes their root disks and cluster, removes lab
networking/IAM, and deletes both log groups including their records. Export any
required logs first. This is intentional full teardown, not rollback.

```powershell
node infra/aws/tools/aws-lab.mjs destroy --confirm-account=206690614118
```

The command verifies identity, default workspace, state addresses and ownership,
live cluster/VPC identity, Kubernetes inventory, load balancers and network
interfaces. It refuses PVs/PVCs, application workloads/namespaces, unknown
resources and interfaces such as CloudShell ENIs. It then generates and checks
a deletion-only saved plan, applies that exact plan, verifies state and selected
AWS leftovers, and preserves state. Failures stop the process; it never forces
finalizers or deletes unreviewed storage. Its guards and orchestration have
offline tests; the actual destructive operation has not been run.

For an archive deployment, use the following order:

1. Freeze deployments and finish any authorized tournament publication. Review
   the two states and record the retained archive table, report bucket, and ECR
   release digests. If the lab state contains retained resources from a legacy
   configuration, stop for an explicit ownership review.
2. Take public traffic off the edge and detach the CloudFront VPC origin.
   Wait for CloudFront to finish releasing its VPC connections.
3. Remove the Ingress and wait for its owning controller to delete the ALB and
   target groups. Remove the archive workloads and namespace, then uninstall
   the controller. Export needed logs and remove any CloudShell VPC environment
   through its owner.
4. After approval, run the guarded destroy with the application infrastructure
   opt-in. It adds only reviewed gateway endpoints, workload IAM and Pod
   Identity associations, and ALB prerequisites to the lab deletion scope.
   The retained state, account identity, and hosted zone have separate owners.

   ```powershell
   node infra/aws/tools/aws-lab.mjs destroy --confirm-account=206690614118 --include-app-infrastructure
   ```

5. Check the retained state and verify the expected archive and image digests
   are still present. Retained services can continue to incur storage charges.
