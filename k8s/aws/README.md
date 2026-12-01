# AWS archive dashboard and internal ALB

The Kubernetes Ingress owns the internal ALB through the AWS Load Balancer
Controller. [Lab Terraform](../../infra/aws/lab/archive-alb.tf) prepares the
controller's Pod Identity role and both sides of the ALB-to-web security group
path. [Edge Terraform](../../infra/aws/edge/README.md) supplies the Singapore
HTTPS certificate and later uses the ALB ARN as its CloudFront origin. Use one
owner for each part so Terraform and the controller do not compete over the ALB.

The archive overlay reuses the simulator, explorer API and dashboard. It uses
the explorer's DynamoDB identity and keeps all Kubernetes Services private.
It contains no operator API, tournament Jobs, publication Jobs or data PVCs.
Replay assets are disabled here until the versioned cloud asset origin is ready.

## Inputs for the archive overlay

Copy `archive/deployment.env.example` to the ignored `archive/deployment.env`
and fill in the values below. The example values are for local rendering.
Kustomize requires the input file before it will render the overlay. It puts
these values in a ConfigMap and uses them to set the images and Ingress fields.

| Input | Source |
| --- | --- |
| `APP_HOSTNAME` | The edge stack's `app_hostname`, with the matching ACM certificate |
| `ALB_CERTIFICATE_ARN` | `origin_certificate_arn` from the edge stack's certificate stage |
| `ALB_SECURITY_GROUP_ID` | `archive_alb.security_group_id` from the lab stack |
| `ALB_PRIVATE_SUBNET_IDS` | The two `archive_alb.private_subnet_ids`, separated by a comma |
| `DYNAMODB_TABLE_NAME`, `TOURNAMENT_REPORT_BUCKET` | The lab's `tournament_persistence` output |
| `SIMULATOR_IMAGE`, `EXPLORER_API_IMAGE`, `EXPLORER_WEB_IMAGE` | Verified ECR image references pinned to digests |

The overlay uses `autoscaling-lab` and the `metronome-explorer-api` ServiceAccount.
The lab checks this pair when archive ingress and persistence are enabled. The
controller runs in `kube-system` under `aws-load-balancer-controller` and watches
the archive namespace. It takes the VPC ID explicitly because worker metadata
is restricted. Its chart version is `3.6.2` and matches the vendored IAM policy.

## ECR image handoff

The existing release workflow builds, tests and records GHCR digests. The
[manual ECR workflow](../../.github/workflows/publish-ecr.yaml) verifies the
selected successful main-branch release run and attempt, then copies the three
archive images with `skopeo --all --preserve-digests`. It checks the immutable
commit tag in ECR and emits `ecr-release.json` after all three match. A retry
skips tags that already match and refuses a conflicting digest. The workflow
has no Kubernetes deployment step.
If release assembly fails after the image jobs succeed, use **Re-run all jobs**
so every verified artifact belongs to the same workflow attempt.

Before enabling it, review the [ECR Terraform](../../infra/aws/retained/ecr-delivery.tf),
and the [account-wide GitHub OIDC setup](../../infra/aws/account-identity/README.md).
The role checks the immutable GitHub owner and repository IDs and the exact
`ecr-publish` environment. Create that environment with a main-branch
restriction and required approval, and review repository access to the
workflow and environment. Set `AWS_ACCOUNT_ID` in the environment and leave
the repository variable `ECR_PUBLISH_ENABLED` unset until authorized. Confirm
the role assumption in an approved hosted run.
Review ECR registry scanning and release retention with the account owner.
The prepared repositories use immutable tags and have no automatic expiry.
Check `AUTO_PROMOTE_DEV` before the first `main` release. An enabled setting
can also publish development desired state in the same release run.

Download the receipt from the approved ECR workflow run. Fill the non-image
settings above in a local file and generate a new deployment input. Use the
commit, run ID and attempt of the source **Publish Verified Images** run.

```powershell
python scripts/aws_ecr_release.py overlay .validation/ecr-release.json `
  --commit <source-commit> --run <source-run-id> --attempt <source-attempt> `
  --account <expected-account-id> --settings .validation/archive-settings.env `
  --output k8s/aws/archive/deployment.env
kubectl kustomize k8s/aws/archive
```

The helper compares the source and destination digests and checks the account
in the receipt and settings. Use the workflow artifact as the source of truth.
The local command does not query ECR and refuses to overwrite an existing file.
Keep the reviewed receipt and previous rendered manifests for rollback.

[GitHub OIDC and environment protections](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws),
[ECR publish permissions](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-push-iam.html).

## Local checks

From the repository root, `python scripts/validate-manifests.py --schema`
renders the AWS example in a temporary directory along with the other overlays.
Review that the Ingress has one host,
uses only HTTPS, and points to `metronome-explorer-web:80`. The web pods receive
traffic and health checks on port `8080`. `/health/ready` checks the web server,
so also test `/api/runs` in the later live smoke check.

```powershell
terraform -chdir=infra/aws/lab fmt -check -recursive
terraform -chdir=infra/aws/lab validate
terraform -chdir=infra/aws/lab test
helm template aws-load-balancer-controller aws-load-balancer-controller `
  --repo https://aws.github.io/eks-charts --version 3.6.2 --namespace kube-system `
  --kube-version 1.35.0 --include-crds --values k8s/aws/controller/values.yaml `
  --set-string vpcId=vpc-0123456789abcdef0
kubectl kustomize <path-to-archive-copy>
```

## Prepare the first archive fixture

The restricted preview uses the existing `sample-32-002` archive. Render the
separate one-shot import manifest with the source release commit and verified
ECR handoff. Set `$releaseCommit` and `$awsAccount` to the reviewed values and
`$archiveSettings` to the `deployment.env` path printed by `aws-preview up`.
For a manual overlay, use the reviewed `k8s/aws/archive/deployment.env` instead.
Set `$publisherServiceAccount` from `tournament_persistence.service_accounts.publisher`.

```powershell
python scripts/prepare-aws-archive-fixture.py --commit $releaseCommit `
  --account $awsAccount --settings $archiveSettings `
  --publisher-service-account $publisherServiceAccount `
  --output .validation/aws-archive-fixture.json
```

Rendering is local. It reads and verifies the file bytes from Git instead of
the Windows checkout and prints the report SHA-256 for the smoke check. The
manifest contains a read-only ConfigMap and a suspended Job. The Job uses the
same digest-pinned simulator image as the deployment and the existing publisher
Pod Identity. Its runtime checks the fixture and binds the writes to the
reviewed account's journal and report bucket.

After approval and once the lab's persistence resources and archive namespace
exist, review the rendered image, target, and identity. Apply the fixture with
server-side apply to avoid a large client-side annotation on the ConfigMap.
Explicitly resume the Job and retain its logs and publication hash.

```powershell
kubectl apply --server-side -f .validation/aws-archive-fixture.json
kubectl -n autoscaling-lab patch job metronome-import-sample-32-002 `
  --type=merge --patch 'spec: {suspend: false}'
kubectl -n autoscaling-lab wait --for=condition=complete `
  job/metronome-import-sample-32-002 --timeout=10m
kubectl -n autoscaling-lab logs job/metronome-import-sample-32-002
```

On failure, inspect the Job logs before retrying. For the same reviewed
fixture and target, keep the ConfigMap and published data, then replace only
the terminated Job after diagnosing the failure. The importer verifies any
accepted prefix and can resume it. To repeat the smoke test after a successful
publication, read the existing archive directly. Export any logs you need
before running preview shutdown. Shutdown accepts the completed, reviewed
fixture resources during namespace cleanup and preserves the published archive.
For a failed or partial import, explicitly review its remaining objects and
logs before cleaning up those objects and retrying shutdown.

## Future live handoff

1. Review the [retained plan](../../infra/aws/retained/README.md) first, then
   the lab plan. Confirm the account, Region, budget, and resource ownership.
   The retained plan owns the table, report bucket, and ECR repositories.
   Enable `enable_archive_alb` and
   `enable_dynamodb_persistence` in the lab plan. Stage Route 53 delegation in
   Namecheap, then issue the edge certificates. Copy the approved release to
   ECR and render the AWS overlay with the resulting receipt and actual lab
   outputs.
2. Install the pinned Helm chart with the real VPC ID and wait for the
   controller and webhook. Render the overlay and apply the Namespace,
   Services, and Ingress first. Wait for the controller's web TargetGroupBinding,
   then apply all rendered resources. The controller injects the ALB pod
   readiness gate only when a matching binding exists at pod creation. Check
   that the web pod received the gate, EKS pulled the selected digests, the
   ALB is internal, and its targets are healthy. Wait for all three Deployments
   to finish rolling out and confirm that no tournament Jobs were created.
3. Use the resulting ALB ARN as `origin_alb_arn` in the edge stack and follow
   its restricted preview stage. Once the VPC origin exists, replace the
   bootstrap prefix-list rule by setting `cloudfront_vpc_origin_security_group_id`
   in the lab stack. Verify CloudFront-to-ALB access and denial from other
   sources. Confirm the intended HTTPS hostname and certificate on both hops.
4. Before public DNS, publish and smoke-test the reviewed fixture using the
   one-shot import above. Set `$knownReportSha256` to the trusted hash printed
   by the renderer and `$cloudFrontDomain` to the edge `cloudfront_domain` output.
   After publishing DNS, rerun the same command without `--connect-to`.

```powershell
python scripts/verify-aws-archive.py --url https://aws.kirbymoto.me `
  --run-id sample-32-002 --report-sha256 $knownReportSha256 `
  --connect-to $cloudFrontDomain
```

The origin security group and controller identity are opt-in. Disabling that
Terraform flag after deployment would remove prerequisites for a live ALB.
If removing the application origin later, detach it from CloudFront first and
wait for the controller to finish Ingress cleanup before removing its IAM or
security groups. The guarded [lab shutdown](../../infra/aws/lab/README.md)
can then remove temporary infrastructure with the app-infrastructure option.
The retained table, report bucket, ECR repositories, and hosted zone have
separate Terraform state.

[AWS controller setup](https://docs.aws.amazon.com/eks/latest/userguide/lbc-helm.html),
[Ingress configuration](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/ingress/annotations/),
[CloudFront origin security groups](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html).
