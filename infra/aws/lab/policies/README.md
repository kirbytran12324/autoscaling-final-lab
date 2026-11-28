# Runtime permission baseline

`runtime-baseline.json` is the output of IAM Policy Autopilot 0.4.0 plus input
fingerprints. Regenerate it from the repository root with:

```powershell
node infra/aws/tools/generate-runtime-policy-baseline.mjs
```

This performs local static analysis using `uvx`; it does not upload policies or
query an AWS account. It can download the pinned analysis tool/service metadata.
Inputs are runtime JavaScript files containing AWS SDK imports, never Terraform
state, credentials, SDK tests or downloaded artifacts. Account and Region come
from the existing reviewed foundation configuration.

The generated baseline is deliberately broader than the application needs:
transaction expansion includes deletion and replication; S3 expansion includes
tagging, ACL, retention, access-point and Object Lambda variants; optional KMS
paths are included. **Do not deploy this JSON as an IAM policy.**

`persistence.tf` intersects generated actions with the reviewed operation
contract and assigns exact table and report-prefix resources. It grants no
deletion, Scan, bucket listing, KMS, IAM, backup administration or replication.
The runner receives no S3 statement. The explorer receives only GetItem, Query
and GetObject; the publisher receives GetObject and PutObject. Mocked Terraform tests
verify these boundaries. Review both the action allowlists and source changes
when adding a new runtime dependency; regeneration never automatically expands
the deployed role policy.

## Load balancer controller policy

`aws-load-balancer-controller-v3.6.2.json` is the unmodified policy from the
upstream `v3.6.2` release. Its SHA-256 is
`16f232c9d9f79366fe949c4550ad517a202380058a9e48d45a4e215044a20a6a`.
It belongs only to the controller's Pod Identity role. Review the policy and
update the chart and controller release together on upgrades.
[Upstream policy](https://github.com/kubernetes-sigs/aws-load-balancer-controller/blob/v3.6.2/docs/install/iam_policy.json),
[upstream license](aws-load-balancer-controller-LICENSE).
