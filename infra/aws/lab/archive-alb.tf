variable "enable_archive_alb" {
  description = "Prepare the archive ALB security group and EKS controller identity. Kubernetes Ingress owns the ALB."
  type        = bool
  default     = false
}

variable "cloudfront_vpc_origin_security_group_id" {
  description = "After CloudFront creates its VPC origin, use its service-managed group instead of the bootstrap prefix list."
  type        = string
  default     = null

  validation {
    condition     = var.cloudfront_vpc_origin_security_group_id == null || can(regex("^sg-([0-9a-f]{8}|[0-9a-f]{17})$", var.cloudfront_vpc_origin_security_group_id))
    error_message = "Supply a valid CloudFront VPC origin security group ID."
  }
}

locals {
  archive_alb_count           = var.enable_archive_alb ? 1 : 0
  load_balancer_controller_sa = "aws-load-balancer-controller"
  cloudfront_group_selected   = var.cloudfront_vpc_origin_security_group_id != null
}

resource "aws_iam_role" "load_balancer_controller" {
  count = local.archive_alb_count
  name  = "${local.cluster_name}-load-balancer-controller"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Condition = {
        StringEquals = {
          "aws:RequestTag/eks-cluster-arn"            = "arn:aws:eks:${var.aws_region}:${var.aws_account_id}:cluster/${local.cluster_name}"
          "aws:RequestTag/kubernetes-namespace"       = "kube-system"
          "aws:RequestTag/kubernetes-service-account" = local.load_balancer_controller_sa
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "load_balancer_controller" {
  count = local.archive_alb_count
  name  = "aws-load-balancer-controller-v3-6-2"
  role  = aws_iam_role.load_balancer_controller[0].id
  # Upstream policy pinned to the Helm chart's controller release.
  policy = jsonencode(jsondecode(file("${path.module}/policies/aws-load-balancer-controller-v3.6.2.json")))
}

resource "aws_eks_pod_identity_association" "load_balancer_controller" {
  count           = local.archive_alb_count
  cluster_name    = aws_eks_cluster.lab.name
  namespace       = "kube-system"
  service_account = local.load_balancer_controller_sa
  role_arn        = aws_iam_role.load_balancer_controller[0].arn

  depends_on = [aws_eks_addon.before_workers, aws_iam_role_policy.load_balancer_controller]
}

data "aws_ec2_managed_prefix_list" "cloudfront_origin" {
  count = var.enable_archive_alb && !local.cloudfront_group_selected ? 1 : 0
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

data "aws_security_group" "cloudfront_vpc_origin" {
  count = var.enable_archive_alb && local.cloudfront_group_selected ? 1 : 0
  id    = var.cloudfront_vpc_origin_security_group_id
}

resource "aws_security_group" "archive_alb" {
  count       = local.archive_alb_count
  name        = "${local.cluster_name}-archive-alb"
  description = "HTTPS from CloudFront to the internal archive ALB"
  vpc_id      = aws_vpc.lab.id
  tags        = { Name = "${local.cluster_name}-archive-alb" }
}

resource "aws_vpc_security_group_ingress_rule" "archive_alb_from_cloudfront" {
  count                        = local.archive_alb_count
  security_group_id            = aws_security_group.archive_alb[0].id
  prefix_list_id               = local.cloudfront_group_selected ? null : data.aws_ec2_managed_prefix_list.cloudfront_origin[0].id
  referenced_security_group_id = local.cloudfront_group_selected ? data.aws_security_group.cloudfront_vpc_origin[0].id : null
  from_port                    = 443
  to_port                      = 443
  ip_protocol                  = "tcp"

  lifecycle {
    create_before_destroy = true
    precondition {
      condition = !local.cloudfront_group_selected ? true : (
        data.aws_security_group.cloudfront_vpc_origin[0].vpc_id == aws_vpc.lab.id &&
        startswith(data.aws_security_group.cloudfront_vpc_origin[0].name, "CloudFront-VPCOrigins-Service-SG")
      )
      error_message = "Use the CloudFront VPC origin service-managed security group from this lab VPC."
    }
  }
}

resource "aws_vpc_security_group_egress_rule" "archive_alb_to_web" {
  count                        = local.archive_alb_count
  security_group_id            = aws_security_group.archive_alb[0].id
  referenced_security_group_id = aws_security_group.workers.id
  from_port                    = 8080
  to_port                      = 8080
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "web_from_archive_alb" {
  count                        = local.archive_alb_count
  security_group_id            = aws_security_group.workers.id
  referenced_security_group_id = aws_security_group.archive_alb[0].id
  from_port                    = 8080
  to_port                      = 8080
  ip_protocol                  = "tcp"
}

output "archive_alb" {
  description = "Inputs for the Helm controller and the archive Ingress."
  value = var.enable_archive_alb ? {
    controller_service_account = local.load_balancer_controller_sa
    security_group_id          = aws_security_group.archive_alb[0].id
    private_subnet_ids         = [aws_subnet.private_a.id, aws_subnet.private_b.id]
  } : null
}
