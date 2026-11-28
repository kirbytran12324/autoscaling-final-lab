locals {
  origin_id           = "metronome-app"
  enabled_count       = var.enable_distribution && var.enable_certificates ? 1 : 0
  certificate_regions = var.enable_certificates ? toset(["us-east-1", "ap-southeast-1"]) : toset([])
  validation_record   = var.enable_certificates ? one(aws_acm_certificate.site["us-east-1"].domain_validation_options) : null
  security_headers_id = "67f7725c-6f97-4210-82d7-5512b31e9d03" # Managed SecurityHeadersPolicy
}

data "aws_lb" "app" {
  count  = local.enabled_count
  region = "ap-southeast-1"
  arn    = var.origin_alb_arn
}

resource "aws_acm_certificate" "site" {
  for_each          = local.certificate_regions
  region            = each.key
  domain_name       = var.app_hostname
  validation_method = "DNS"

  lifecycle { create_before_destroy = true }
}

resource "aws_route53_record" "certificate" {
  count   = var.enable_certificates ? 1 : 0
  zone_id = aws_route53_zone.app.zone_id
  name    = local.validation_record.resource_record_name
  type    = local.validation_record.resource_record_type
  records = [local.validation_record.resource_record_value]
  ttl     = 300
}

resource "aws_acm_certificate_validation" "site" {
  for_each        = local.certificate_regions
  region          = each.key
  certificate_arn = aws_acm_certificate.site[each.key].arn
  # ACM uses the same validation token for this account and hostname in both Regions.
  validation_record_fqdns = [aws_route53_record.certificate[0].fqdn]
}

resource "aws_cloudfront_vpc_origin" "app" {
  count = local.enabled_count

  vpc_origin_endpoint_config {
    name                   = "metronome-app"
    arn                    = data.aws_lb.app[0].arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "https-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  lifecycle {
    precondition {
      condition     = data.aws_lb.app[0].internal && data.aws_lb.app[0].load_balancer_type == "application"
      error_message = "The CloudFront VPC origin must be an internal application load balancer."
    }
  }
}

resource "aws_cloudfront_origin_request_policy" "static" {
  count = local.enabled_count
  name  = "metronome-${replace(var.app_hostname, ".", "-")}-static"

  headers_config {
    header_behavior = "whitelist"
    headers { items = ["Host"] }
  }
  cookies_config { cookie_behavior = "none" }
  query_strings_config { query_string_behavior = "none" }
}

resource "aws_cloudfront_distribution" "app" {
  count           = local.enabled_count
  enabled         = true
  aliases         = [var.app_hostname]
  is_ipv6_enabled = true
  comment         = "Metronome archive dashboard"
  web_acl_id      = aws_wafv2_web_acl.dashboard[0].arn

  origin {
    origin_id   = local.origin_id
    domain_name = data.aws_lb.app[0].dns_name

    vpc_origin_config {
      vpc_origin_id       = aws_cloudfront_vpc_origin.app[0].id
      origin_read_timeout = 60 # Leave room for the explorer's 30-second simulator request.
    }
  }

  default_cache_behavior {
    target_origin_id           = local.origin_id
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # CachingDisabled
    origin_request_policy_id   = "216adef6-5c7f-47e4-b989-5492eafa07d3" # AllViewer
    response_headers_policy_id = local.security_headers_id
  }

  # Vite emits hashed frontend assets here. Replay data has a separate URL.
  ordered_cache_behavior {
    path_pattern               = "/assets/*"
    target_origin_id           = local.origin_id
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # CachingOptimized
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.static[0].id
    response_headers_policy_id = local.security_headers_id
  }

  dynamic "custom_error_response" {
    for_each = toset([403, 404, 500, 502, 503, 504])
    content {
      error_code            = custom_error_response.value
      error_caching_min_ttl = 0
    }
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.site["us-east-1"].certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_route53_record" "dashboard" {
  for_each = var.publish_dashboard_dns && local.enabled_count == 1 ? toset(["A", "AAAA"]) : toset([])
  zone_id  = aws_route53_zone.app.zone_id
  name     = var.app_hostname
  type     = each.key

  alias {
    name                   = aws_cloudfront_distribution.app[0].domain_name
    zone_id                = aws_cloudfront_distribution.app[0].hosted_zone_id
    evaluate_target_health = false
  }

  depends_on = [aws_wafv2_web_acl.dashboard]
}
