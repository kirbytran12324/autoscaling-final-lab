# AWS account identity

This Terraform root owns the account-wide GitHub Actions OIDC provider. Keep
its state separate from the Singapore lab and public edge. The
[retained root](../retained/README.md) reads this provider and manages the ECR
role, its repository and environment trust conditions, and the image
repositories. The workflow receives permissions when the separate role exists.

## Review the bootstrap plan

Use the existing `metronome-terraform` profile. Review ownership with the
account owner and confirm the provider is absent before approving a create.
If the provider appears before apply, check which state owns it. Import it
only after an approved ownership transfer.

```powershell
terraform -chdir=infra/aws/account-identity init -backend=false -lockfile=readonly -input=false
terraform -chdir=infra/aws/account-identity fmt -check -recursive
terraform -chdir=infra/aws/account-identity validate
terraform -chdir=infra/aws/account-identity test
terraform -chdir=infra/aws/account-identity plan -input=false -var 'aws_account_id=<expected-account-id>'
```

With empty state and no existing provider, the live plan should show one
create and zero changes or deletions. After a separately approved apply, verify that IAM
reports `sts.amazonaws.com` in the provider's audience list and run the retained
plan with `enable_ecr_delivery=true`. Confirm the GitHub environment and
exact OIDC subject before enabling publishing.

[AWS IAM OIDC provider setup](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html) ·
[GitHub OIDC trust conditions](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)

## Deployment teardown boundaries

Terraform operates on one root and state at a time. A routine lab shutdown
keeps the shared OIDC provider, the delegated hosted zone, and retained
tournament data and images. For an approved teardown, take public traffic
off the edge and detach the CloudFront VPC origin first. Delete the
Kubernetes Ingress and wait for the controller to clean up the ALB before
removing the controller or EKS. Review the lab and edge plans separately.
Retiring the public subdomain also requires a Namecheap DNS change.

The shared provider, hosted zone, DynamoDB table, report bucket, and ECR
repositories have deletion protections in their respective configurations.
Use the [lab teardown](../lab/README.md#teardown-after-an-approved-deployment)
for temporary infrastructure and leave the retained state in place. Any
permanent data or account-level retirement needs its own review.

For the cost-focused shutdown, prioritize the EKS control plane, worker
instances and their attached storage, NAT gateway and its public IPv4, and
the ALB. Merely scaling pods or workers down leaves other hourly resources
running. Check for leftover disks and public IP allocations after shutdown.
The retained Route 53 zone, image storage, and tournament data may still
incur charges.

[AWS archive cleanup](../../../k8s/aws/README.md) ·
[Foundation teardown](../lab/README.md#teardown-after-an-approved-deployment)
