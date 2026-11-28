# Metronome AWS public entry

This Terraform root has its own state. It owns the public entry for
`aws.kirbymoto.me`. The [lab root](../lab/README.md) owns the cluster, network
and optional tournament workload access. The retained root owns the table,
report bucket, and image repositories. The application load balancer is an input
from the [AWS archive workload deployment](../../../k8s/aws/README.md). The edge
has no dependency on tournament data or
the lab's Terraform state file.

## What happens when someone opens the dashboard

1. **Namecheap and Route 53 answer the DNS question.** Namecheap delegates
   `aws.kirbymoto.me` to the Route 53 hosted zone. Route 53 answers IPv4 and
   IPv6 queries with aliases to CloudFront.
2. **CloudFront serves the browser over HTTPS.** The browser sees the ACM
   certificate in `us-east-1`. CloudFront caches hashed frontend files under
   `/assets/`. It forwards other requests without caching, preserving query
   parameters such as the explorer's filters and page cursor. It preserves
   origin error statuses and attaches the managed security headers policy.
   AWS WAF limits `/api/` traffic per IP in preview and public modes.
3. **The internal ALB routes traffic into EKS.** CloudFront connects to it
   through a VPC origin over HTTPS. The ALB uses a Singapore ACM certificate for
   the same hostname and forwards to the web workload. The web workload proxies
   explorer API requests inside the cluster.

[Route 53 delegation](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/dns-routing-traffic-for-subdomains.html),
[CloudFront alias records](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/routing-to-cloudfront-distribution.html),
[CloudFront VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html).

## What happens when the runner saves a battle

The simulator returns a deterministic result over the private simulator service.
The runner writes the result directly to DynamoDB. The database and S3 gateway
endpoints are private routes for the workloads. Route 53 and CloudFront handle
browser traffic separately. EKS Pod Identity gives the runner, publisher and
explorer their own AWS roles.

For example, under `RUN#sample-32-002`, DynamoDB stores `META` and `ROSTER` for
the frozen setup, `CONTROL` for the current owner and progress count, and one
item such as `MATCH#group-A-000001` per accepted battle. Saving that match and
increasing the count happen in one transaction. The transaction checks that the
runner still owns the current epoch and that the match is new. An identical
retry preserves the saved result and count. A current owner that observes a
conflicting deterministic result fails the run. If a write response is lost,
the runner checks the journal before retrying.

On restart, the new runner claims a higher ownership epoch and rebuilds its
schedule from accepted records and saved round barriers. A checkpoint is a
progress hint. Once the runner validates completion, the publisher writes the
HTML report to a private S3 bucket and commits a publication record in DynamoDB.
The explorer requires that record and independently validates the run before
serving it. The report stays behind the explorer API. Pinned replay sprites and
audio will have their own S3 origin.

[Persistence contract](../../../docs/aws-metronome-persistence-contract.md),
[retained storage](../retained/README.md).

## Verify locally

Run from the repository root using Terraform and the locked provider. These
tests replace AWS with a mock provider and run plans only. The provider download
on a fresh machine is from the Terraform registry.

```powershell
terraform -chdir=infra/aws/edge init -backend=false -lockfile=readonly
terraform -chdir=infra/aws/edge fmt -check -recursive
terraform -chdir=infra/aws/edge validate
terraform -chdir=infra/aws/edge test
```

## Future rollout order

Each live step needs its own reviewed plan and authorization. The edge root
uses the existing `metronome-terraform` profile and requires the expected AWS
account ID. Keep its state separate from `infra/aws/lab`.

1. **Delegate DNS.** The feature flags default to `false`, so the first stage
   creates the hosted zone alone. Add the four `delegated_name_servers` as `NS`
   records for `aws` in Namecheap and verify public delegation. The parent
   zone stays at Namecheap. The edge hosted zone is protected from deletion.
2. **Issue certificates.** Set `enable_certificates = true` after delegation.
   Terraform requests the two ACM certificates and writes one validation CNAME
   for both Regions in the same account. Leave the CNAME in place for renewal.
   Attach the validated `origin_certificate_arn` to the ALB's HTTPS listener.
3. **Create the restricted CloudFront preview.** Once the internal Singapore
   ALB is active and its web targets are healthy, supply `origin_alb_arn` and
   set `enable_distribution = true`. Keep `publish_dashboard_dns = false`.
   WAF blocks viewers by default. To run a smoke test, set `preview_ipv4_cidr`
   to the tester's public `/32`. After CloudFront creates the VPC origin,
   tighten the ALB security group to the CloudFront service-managed group.
   Confirm the ALB targets and validate the dashboard and archive fixture
   through the `cloudfront_domain` output using the canonical dashboard
   hostname for TLS and HTTP. Confirm a request from outside the preview
   address receives HTTP 403.
4. **Publish the dashboard deliberately.** After the checks pass, set
   `publish_dashboard_dns = true`. The plan removes the IPv4 preview rule,
   opens viewer access, and creates the public IPv4 and IPv6 aliases. WAF
   retains its `/api/` rule, initially set to 100 requests per client IP in
   a 60-second evaluation window. Review the threshold and monitor the WAF
   CloudWatch metrics. Repeat the fixture smoke check through public DNS.
   Returning `publish_dashboard_dns` to `false` reinstates the restricted
   preview while keeping the VPC origin, distribution, and certificates.

Review any later plan that disables a previously enabled stage because it can
remove edge resources. Before public use, finish the AWS workload and ALB
configuration and the replay asset origin if animated replay is in scope.
This distribution is read-only.
Operator mutations and Cognito require the separate protected-route design.
Live checks must cover delegation, both TLS hops, direct-origin rejection,
dashboard reads and filters, publication visibility and replay asset delivery.

[ACM DNS validation](https://docs.aws.amazon.com/acm/latest/userguide/dns-validation.html),
[AWS WAF rate limiting](https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based-request-limiting.html),
[operator authentication](../../../docs/control-authentication.md).
