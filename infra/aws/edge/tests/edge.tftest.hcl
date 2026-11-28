mock_provider "aws" {
  override_during = plan

  mock_data "aws_lb" {
    defaults = {
      internal           = true
      load_balancer_type = "application"
      dns_name           = "internal-metronome.ap-southeast-1.elb.amazonaws.com"
    }
  }

  mock_resource "aws_route53_zone" {
    defaults = { name_servers = ["ns-1.example.net", "ns-2.example.net", "ns-3.example.net", "ns-4.example.net"] }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000001"
      domain_validation_options = [{
        domain_name           = "aws.kirbymoto.me"
        resource_record_name  = "_example.aws.kirbymoto.me"
        resource_record_type  = "CNAME"
        resource_record_value = "_example.acm-validations.aws."
      }]
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      domain_name    = "dexample.cloudfront.net"
      hosted_zone_id = "Z2FDTNDATAQYW2"
    }
  }

  mock_resource "aws_route53_record" {
    defaults = { fqdn = "_example.aws.kirbymoto.me" }
  }

  mock_resource "aws_cloudfront_vpc_origin" {
    defaults = { id = "vo_example" }
  }

  mock_resource "aws_cloudfront_origin_request_policy" {
    defaults = { id = "11111111-1111-1111-1111-111111111111" }
  }

  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:123456789012:global/webacl/metronome/00000000-0000-0000-0000-000000000003" }
  }

  mock_resource "aws_wafv2_ip_set" {
    defaults = { arn = "arn:aws:wafv2:us-east-1:123456789012:global/ipset/metronome-preview/00000000-0000-0000-0000-000000000004" }
  }
}

variables {
  aws_account_id = "123456789012"
}

run "dns_delegation_without_application_origin" {
  command = plan

  assert {
    condition = (
      aws_route53_zone.app.name == "aws.kirbymoto.me" &&
      length(output.delegated_name_servers) == 4 &&
      output.dashboard_url == null &&
      output.origin_certificate_arn == null &&
      length(data.aws_lb.app) == 0 &&
      length(aws_acm_certificate.site) == 0 &&
      length(aws_route53_record.certificate) == 0 &&
      length(aws_cloudfront_vpc_origin.app) == 0 &&
      length(aws_cloudfront_distribution.app) == 0 &&
      length(aws_wafv2_web_acl.dashboard) == 0 &&
      output.cloudfront_domain == null &&
      length(aws_route53_record.dashboard) == 0
    )
    error_message = "The default plan must prepare delegation without an ALB, certificate, distribution or viewer records."
  }
}

run "issue_both_certificates_before_creating_the_alb" {
  command = plan

  variables { enable_certificates = true }

  override_resource {
    target          = aws_acm_certificate.site["ap-southeast-1"]
    override_during = plan
    values          = { arn = "arn:aws:acm:ap-southeast-1:123456789012:certificate/00000000-0000-0000-0000-000000000002" }
  }

  assert {
    condition = (
      toset(keys(aws_acm_certificate.site)) == toset(["us-east-1", "ap-southeast-1"]) &&
      alltrue([for region, certificate in aws_acm_certificate.site :
        certificate.region == region && certificate.domain_name == var.app_hostname && certificate.validation_method == "DNS"
      ]) &&
      length(aws_route53_record.certificate) == 1 &&
      aws_route53_record.certificate[0].type == "CNAME" &&
      aws_route53_record.certificate[0].zone_id == aws_route53_zone.app.zone_id &&
      alltrue([for region, validation in aws_acm_certificate_validation.site :
        validation.region == region && one(validation.validation_record_fqdns) == aws_route53_record.certificate[0].fqdn
      ]) &&
      startswith(output.origin_certificate_arn, "arn:aws:acm:ap-southeast-1:") &&
      length(data.aws_lb.app) == 0 &&
      length(aws_cloudfront_distribution.app) == 0 &&
      output.dashboard_url == null
    )
    error_message = "Both certificates must be issued using one DNS proof, with no ALB or distribution needed yet."
  }
}

run "preview_uses_private_tls_origin_and_stays_closed" {
  command = plan

  variables {
    enable_certificates = true
    enable_distribution = true
    origin_alb_arn      = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/metronome/0123456789abcdef"
  }

  assert {
    condition = (
      aws_cloudfront_distribution.app[0].viewer_certificate[0].acm_certificate_arn == aws_acm_certificate_validation.site["us-east-1"].certificate_arn &&
      aws_cloudfront_distribution.app[0].viewer_certificate[0].minimum_protocol_version == "TLSv1.2_2021"
    )
    error_message = "CloudFront must use the DNS-validated certificate and the configured minimum viewer TLS policy."
  }

  assert {
    condition = (
      aws_cloudfront_vpc_origin.app[0].vpc_origin_endpoint_config[0].arn == var.origin_alb_arn &&
      aws_cloudfront_vpc_origin.app[0].vpc_origin_endpoint_config[0].origin_protocol_policy == "https-only" &&
      aws_cloudfront_vpc_origin.app[0].vpc_origin_endpoint_config[0].https_port == 443 &&
      one(aws_cloudfront_distribution.app[0].origin).domain_name == data.aws_lb.app[0].dns_name &&
      one(aws_cloudfront_distribution.app[0].origin).vpc_origin_config[0].origin_read_timeout == 60 &&
      one(aws_cloudfront_distribution.app[0].origin).vpc_origin_config[0].vpc_origin_id == aws_cloudfront_vpc_origin.app[0].id
    )
    error_message = "CloudFront must reach the existing internal ALB through its VPC origin over HTTPS."
  }

  assert {
    condition = (
      output.dashboard_url == null && output.cloudfront_domain == "dexample.cloudfront.net" &&
      length(aws_route53_record.dashboard) == 0 && length(aws_wafv2_ip_set.preview) == 0 &&
      length(one(aws_wafv2_web_acl.dashboard[0].default_action).block) == 1 &&
      aws_cloudfront_distribution.app[0].web_acl_id == aws_wafv2_web_acl.dashboard[0].arn
    )
    error_message = "The preview must have no public DNS aliases and WAF must block viewers by default."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.app[0].default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https" &&
      toset(aws_cloudfront_distribution.app[0].default_cache_behavior[0].allowed_methods) == toset(["GET", "HEAD", "OPTIONS"]) &&
      aws_cloudfront_distribution.app[0].default_cache_behavior[0].cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" &&
      aws_cloudfront_distribution.app[0].default_cache_behavior[0].origin_request_policy_id == "216adef6-5c7f-47e4-b989-5492eafa07d3" &&
      one(aws_cloudfront_distribution.app[0].ordered_cache_behavior).path_pattern == "/assets/*" &&
      one(aws_cloudfront_distribution.app[0].ordered_cache_behavior).cache_policy_id == "658327ea-f89d-4fab-a63d-7e88639e58f6" &&
      aws_cloudfront_distribution.app[0].default_cache_behavior[0].response_headers_policy_id == local.security_headers_id &&
      one(aws_cloudfront_distribution.app[0].ordered_cache_behavior).response_headers_policy_id == local.security_headers_id &&
      one(aws_cloudfront_distribution.app[0].ordered_cache_behavior).origin_request_policy_id == aws_cloudfront_origin_request_policy.static[0].id &&
      toset(one(one(aws_cloudfront_origin_request_policy.static[0].headers_config).headers).items) == toset(["Host"]) &&
      one(aws_cloudfront_origin_request_policy.static[0].cookies_config).cookie_behavior == "none" &&
      one(aws_cloudfront_origin_request_policy.static[0].query_strings_config).query_string_behavior == "none" &&
      toset([for error in aws_cloudfront_distribution.app[0].custom_error_response : error.error_code]) == toset([403, 404, 500, 502, 503, 504]) &&
      alltrue([for error in aws_cloudfront_distribution.app[0].custom_error_response : error.error_caching_min_ttl == 0])
    )
    error_message = "The read-only dashboard must forward query filters without caching dynamic pages. Only hashed frontend assets may be cached."
  }
}

run "preview_allows_only_the_test_address_after_rate_limiting" {
  command = plan

  variables {
    enable_certificates = true
    enable_distribution = true
    origin_alb_arn      = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/metronome/0123456789abcdef"
    preview_ipv4_cidr   = "192.0.2.10/32"
  }

  assert {
    condition = (
      length(aws_route53_record.dashboard) == 0 &&
      length(one(aws_wafv2_web_acl.dashboard[0].default_action).block) == 1 &&
      aws_wafv2_ip_set.preview[0].scope == "CLOUDFRONT" &&
      toset(aws_wafv2_ip_set.preview[0].addresses) == toset([var.preview_ipv4_cidr]) &&
      one([for rule in aws_wafv2_web_acl.dashboard[0].rule : rule.priority if rule.name == "allow-preview-tester"]) == 1 &&
      one([for rule in aws_wafv2_web_acl.dashboard[0].rule : rule.priority if rule.name == "rate-limit-api"]) == 0
    )
    error_message = "A private preview must allow only the selected IPv4 address, with the API rate rule evaluated first."
  }
}

run "public_dashboard_publishes_dual_stack_dns_with_api_rate_limit" {
  command = plan

  variables {
    enable_certificates   = true
    enable_distribution   = true
    publish_dashboard_dns = true
    origin_alb_arn        = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/metronome/0123456789abcdef"
    preview_ipv4_cidr     = "192.0.2.10/32"
  }

  assert {
    condition = (
      output.dashboard_url == "https://aws.kirbymoto.me" &&
      aws_cloudfront_distribution.app[0].is_ipv6_enabled &&
      toset(keys(aws_route53_record.dashboard)) == toset(["A", "AAAA"]) &&
      alltrue([for record in aws_route53_record.dashboard :
        record.name == var.app_hostname &&
        one(record.alias).name == aws_cloudfront_distribution.app[0].domain_name &&
        one(record.alias).zone_id == aws_cloudfront_distribution.app[0].hosted_zone_id &&
        !one(record.alias).evaluate_target_health
      ]) &&
      length(aws_wafv2_ip_set.preview) == 0 &&
      length(one(aws_wafv2_web_acl.dashboard[0].default_action).allow) == 1 &&
      one(aws_wafv2_web_acl.dashboard[0].rule).name == "rate-limit-api" &&
      one(one(one(aws_wafv2_web_acl.dashboard[0].rule).statement).rate_based_statement).limit == 100 &&
      aws_cloudfront_distribution.app[0].web_acl_id == aws_wafv2_web_acl.dashboard[0].arn
    )
    error_message = "Public DNS must point to a distribution with the API rate limit and without the preview IP rule."
  }
}

run "reject_public_dns_without_distribution" {
  command = plan

  variables { publish_dashboard_dns = true }

  expect_failures = [var.publish_dashboard_dns]
}

run "reject_preview_from_an_entire_network" {
  command = plan

  variables { preview_ipv4_cidr = "0.0.0.0/0" }

  expect_failures = [var.preview_ipv4_cidr]
}

run "reject_distribution_without_certificates" {
  command = plan

  variables {
    enable_distribution = true
    origin_alb_arn      = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/metronome/0123456789abcdef"
  }

  expect_failures = [var.enable_distribution]
}

run "reject_missing_origin_when_enabled" {
  command = plan

  variables {
    enable_certificates = true
    enable_distribution = true
  }

  expect_failures = [var.origin_alb_arn]
}

run "reject_origin_in_another_account" {
  command = plan

  variables {
    enable_certificates = true
    enable_distribution = true
    origin_alb_arn      = "arn:aws:elasticloadbalancing:ap-southeast-1:999999999999:loadbalancer/app/metronome/0123456789abcdef"
  }

  expect_failures = [var.origin_alb_arn]
}

run "reject_public_load_balancer" {
  command = plan

  variables {
    enable_certificates = true
    enable_distribution = true
    origin_alb_arn      = "arn:aws:elasticloadbalancing:ap-southeast-1:123456789012:loadbalancer/app/metronome/0123456789abcdef"
  }

  override_data {
    target = data.aws_lb.app[0]
    values = { internal = false }
  }

  expect_failures = [aws_cloudfront_vpc_origin.app[0]]
}
