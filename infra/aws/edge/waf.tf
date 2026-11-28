resource "aws_wafv2_ip_set" "preview" {
  count = local.enabled_count == 1 && !var.publish_dashboard_dns && var.preview_ipv4_cidr != null ? 1 : 0

  name               = "metronome-${replace(var.app_hostname, ".", "-")}-preview"
  scope              = "CLOUDFRONT"
  ip_address_version = "IPV4"
  addresses          = [var.preview_ipv4_cidr]
}

resource "aws_wafv2_web_acl" "dashboard" {
  count = local.enabled_count

  name  = "metronome-${replace(var.app_hostname, ".", "-")}"
  scope = "CLOUDFRONT"

  default_action {
    dynamic "block" {
      for_each = var.publish_dashboard_dns ? [] : [1]
      content {}
    }
    dynamic "allow" {
      for_each = var.publish_dashboard_dns ? [1] : []
      content {}
    }
  }

  rule {
    name     = "rate-limit-api"
    priority = 0

    action {
      block {}
    }

    statement {
      rate_based_statement {
        aggregate_key_type    = "IP"
        evaluation_window_sec = 60
        limit                 = 100

        scope_down_statement {
          byte_match_statement {
            field_to_match {
              uri_path {}
            }
            positional_constraint = "STARTS_WITH"
            search_string         = "/api/"
            text_transformation {
              priority = 0
              type     = "URL_DECODE"
            }
            text_transformation {
              priority = 1
              type     = "NORMALIZE_PATH"
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "rate-limit-api"
      sampled_requests_enabled   = false
    }
  }

  dynamic "rule" {
    for_each = aws_wafv2_ip_set.preview

    content {
      name     = "allow-preview-tester"
      priority = 1

      action {
        allow {}
      }

      statement {
        ip_set_reference_statement { arn = rule.value.arn }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = "allow-preview-tester"
        sampled_requests_enabled   = false
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "metronome-${replace(var.app_hostname, ".", "-")}"
    sampled_requests_enabled   = false
  }
}
