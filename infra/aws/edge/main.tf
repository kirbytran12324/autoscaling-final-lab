terraform {
  required_version = ">= 1.10, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  profile             = "metronome-terraform"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Lab       = "metronome-lab"
      ManagedBy = "Terraform"
    }
  }
}

variable "aws_account_id" {
  description = "Expected AWS account for the edge and its application load balancer."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Supply a 12-digit AWS account ID."
  }
}

variable "app_hostname" {
  description = "Delegated public hostname for the AWS dashboard."
  type        = string
  default     = "aws.kirbymoto.me"

  validation {
    condition     = length(var.app_hostname) <= 63 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.){2,}[a-z][a-z0-9-]*[a-z0-9]$", var.app_hostname))
    error_message = "Use a lowercase subdomain without a trailing dot, at most 63 characters."
  }
}

variable "enable_distribution" {
  description = "After certificate issuance and origin readiness, create the restricted CloudFront preview."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_distribution || var.enable_certificates
    error_message = "CloudFront requires enable_certificates. Issue the certificates before creating the HTTPS ALB origin."
  }
}

variable "publish_dashboard_dns" {
  description = "After the restricted preview passes, open viewer access and publish the dashboard DNS aliases."
  type        = bool
  default     = false

  validation {
    condition     = !var.publish_dashboard_dns || var.enable_distribution
    error_message = "Create and verify the restricted CloudFront preview before publishing dashboard DNS."
  }
}

variable "preview_ipv4_cidr" {
  description = "Optional tester public IPv4 /32 for the restricted CloudFront preview."
  type        = string
  default     = null

  validation {
    condition     = var.preview_ipv4_cidr == null || (can(cidrnetmask(var.preview_ipv4_cidr)) && can(regex("/32$", var.preview_ipv4_cidr)))
    error_message = "Supply a single IPv4 address in /32 CIDR notation for preview access."
  }
}

variable "enable_certificates" {
  description = "After parent DNS delegation, issue the CloudFront and regional ALB certificates."
  type        = bool
  default     = false
}

variable "origin_alb_arn" {
  description = "ARN of the existing internal application ALB in Singapore. Required for CloudFront."
  type        = string
  default     = null

  validation {
    condition = !var.enable_distribution || can(regex(
      "^arn:aws:elasticloadbalancing:ap-southeast-1:${var.aws_account_id}:loadbalancer/app/[a-zA-Z0-9-]+/[0-9a-f]{16}$",
      var.origin_alb_arn
    ))
    error_message = "To enable CloudFront, supply an application ALB ARN in ap-southeast-1 in the expected AWS account."
  }
}

resource "aws_route53_zone" "app" {
  name    = var.app_hostname
  comment = "Delegated Metronome AWS dashboard subdomain"

  lifecycle { prevent_destroy = true }
}

output "delegated_name_servers" {
  description = "Add each of these as an NS record for the app subdomain at the parent DNS provider."
  value       = aws_route53_zone.app.name_servers
}

output "dashboard_url" {
  description = "Public dashboard URL after the distribution and alias records are created."
  value       = var.publish_dashboard_dns && local.enabled_count == 1 ? "https://${var.app_hostname}" : null
}

output "cloudfront_domain" {
  description = "CloudFront endpoint used to test the canonical hostname before public DNS is published."
  value       = one(aws_cloudfront_distribution.app[*].domain_name)
}

output "origin_certificate_arn" {
  description = "Validated Singapore ACM certificate for the internal ALB HTTPS listener."
  value       = var.enable_certificates ? aws_acm_certificate_validation.site["ap-southeast-1"].certificate_arn : null
}
