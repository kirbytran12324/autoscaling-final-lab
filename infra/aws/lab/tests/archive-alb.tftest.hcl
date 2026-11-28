mock_provider "aws" {
  override_during = plan

  mock_data "aws_ami" {
    defaults = {
      root_device_name = "/dev/xvda"
      architecture     = "x86_64"
      state            = "available"
    }
  }

  mock_data "aws_ec2_managed_prefix_list" {
    defaults = { id = "pl-0123456789abcdef0" }
  }

  mock_data "aws_security_group" {
    defaults = {
      name   = "CloudFront-VPCOrigins-Service-SG"
      vpc_id = "vpc-0123456789abcdef0"
    }
  }

  mock_resource "aws_vpc" {
    defaults = { id = "vpc-0123456789abcdef0" }
  }
}

variables {
  admin_ipv4_cidr = "192.0.2.10/32"
}

run "archive_alb_is_off_by_default" {
  command = plan

  assert {
    condition = (
      output.archive_alb == null &&
      length(aws_iam_role.load_balancer_controller) == 0 &&
      length(aws_eks_pod_identity_association.load_balancer_controller) == 0 &&
      length(aws_security_group.archive_alb) == 0 &&
      length(aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront) == 0 &&
      length(data.aws_ec2_managed_prefix_list.cloudfront_origin) == 0
    )
    error_message = "The ALB identity and security groups must be opt-in."
  }
}

run "controller_identity_and_https_bootstrap" {
  command = plan

  variables { enable_archive_alb = true }

  override_resource {
    target          = aws_security_group.archive_alb[0]
    override_during = plan
    values          = { id = "sg-0123456789abcdef0" }
  }

  override_resource {
    target          = aws_security_group.workers
    override_during = plan
    values          = { id = "sg-0123456789abcdef1" }
  }

  assert {
    condition = (
      aws_eks_pod_identity_association.load_balancer_controller[0].namespace == "kube-system" &&
      aws_eks_pod_identity_association.load_balancer_controller[0].service_account == "aws-load-balancer-controller" &&
      jsondecode(aws_iam_role.load_balancer_controller[0].assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-service-account"] == "aws-load-balancer-controller" &&
      contains(flatten(jsondecode(aws_iam_role_policy.load_balancer_controller[0].policy).Statement[*].Action), "elasticloadbalancing:CreateLoadBalancer") &&
      !contains(flatten(jsondecode(aws_iam_role_policy.load_balancer_controller[0].policy).Statement[*].Action), "dynamodb:PutItem")
    )
    error_message = "Only the controller ServiceAccount may use the release-pinned load balancer policy."
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].prefix_list_id == "pl-0123456789abcdef0" &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].from_port == 443 &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].to_port == 443 &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].referenced_security_group_id == null &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].cidr_ipv4 == null &&
      aws_vpc_security_group_egress_rule.archive_alb_to_web[0].referenced_security_group_id == "sg-0123456789abcdef1" &&
      aws_vpc_security_group_egress_rule.archive_alb_to_web[0].from_port == 8080 &&
      aws_vpc_security_group_egress_rule.archive_alb_to_web[0].to_port == 8080 &&
      aws_vpc_security_group_ingress_rule.web_from_archive_alb[0].referenced_security_group_id == "sg-0123456789abcdef0" &&
      aws_vpc_security_group_ingress_rule.web_from_archive_alb[0].from_port == 8080 &&
      aws_vpc_security_group_ingress_rule.web_from_archive_alb[0].to_port == 8080 &&
      output.archive_alb.security_group_id == "sg-0123456789abcdef0"
    )
    error_message = "Allow only CloudFront HTTPS to the ALB and ALB traffic to the web pod port."
  }
}

run "restrict_https_to_the_cloudfront_vpc_origin_group" {
  command = plan

  variables {
    enable_archive_alb                      = true
    cloudfront_vpc_origin_security_group_id = "sg-0123456789abcdef2"
  }

  assert {
    condition = (
      length(data.aws_ec2_managed_prefix_list.cloudfront_origin) == 0 &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].prefix_list_id == null &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].referenced_security_group_id == var.cloudfront_vpc_origin_security_group_id &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].from_port == 443 &&
      aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0].to_port == 443
    )
    error_message = "The final ALB rule must replace the bootstrap prefix list with the CloudFront VPC origin group."
  }
}

run "reject_an_unrelated_cloudfront_source_group" {
  command = plan

  variables {
    enable_archive_alb                      = true
    cloudfront_vpc_origin_security_group_id = "sg-0123456789abcdef2"
  }

  override_data {
    target          = data.aws_security_group.cloudfront_vpc_origin[0]
    override_during = plan
    values          = { vpc_id = "vpc-0123456789abcdef1" }
  }

  expect_failures = [aws_vpc_security_group_ingress_rule.archive_alb_from_cloudfront[0]]
}
