# Retained AWS tournament data and images

This root owns the regional DynamoDB journal, the private S3 report bucket and
its controls, and the immutable ECR repositories and GitHub publishing role.
Its state has a separate lifecycle from the [EKS lab](../lab/README.md). A lab
teardown can remove EKS, NAT and its application attachments while keeping
existing runs, reports and release images available for the next deployment.

## Validate locally

```powershell
terraform -chdir=infra/aws/retained init -backend=false -lockfile=readonly -input=false
terraform -chdir=infra/aws/retained fmt -check -recursive
terraform -chdir=infra/aws/retained validate
terraform -chdir=infra/aws/retained test
```

The tests use a mock AWS provider. Keep state and its backups private and out
of Git. Keep `terraform.tfstate` with its owning root.

## Handoff for a future approved rollout

1. Confirm the AWS account, the Singapore Region, and the intended journal
   name. The [account-identity root](../account-identity/README.md) must own the
   GitHub OIDC provider before the retained plan can enable ECR publishing.
2. In this root review `enable_dynamodb_persistence=true` for the archive data
   and `enable_ecr_delivery=true` for image publishing. Confirm the plan scope
   and account before applying any approved changes.
3. Use `tournament_storage` to confirm the intended table and report bucket.
   Plan the lab root with `enable_dynamodb_persistence=true` and the same table
   name. The lab verifies the table keys and deletion protection and confirms
   the report bucket Region before configuring its identities and networking.
4. Use this root's `ecr_delivery` output for the publishing environment and
   verify image digests against the release record before deploying the overlay.

If an older Terraform lab state already owns any of these resources, stop
before planning either root. Review and approve a separate state ownership
transfer before changing which root manages them.

The journal retains PITR and DynamoDB deletion protection. The report bucket
retains S3 versioning, encryption, public access blocking and a policy that
requires encrypted transport and conditional report creation. ECR repositories
keep immutable tags. Routine lab teardown leaves the retained root in service.

[Terraform deletion protection](https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle#prevent_destroy)
