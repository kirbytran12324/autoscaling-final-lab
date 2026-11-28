variable "enable_ecr_delivery" {
  description = "Prepare private ECR repositories and the manually approved GitHub publishing role."
  type        = bool
  default     = false
}

locals {
  archive_images = var.enable_ecr_delivery ? toset(["simulator", "explorer-api", "explorer-web"]) : toset([])
}

resource "aws_ecr_repository" "archive" {
  for_each             = local.archive_images
  name                 = "metronome-${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false

  encryption_configuration { encryption_type = "AES256" }
  lifecycle { prevent_destroy = true }
}

# This identity provider is account-wide. Reuse it rather than creating a
# second one from the application foundation stack.
data "aws_iam_openid_connect_provider" "github" {
  count = var.enable_ecr_delivery ? 1 : 0
  arn   = "arn:aws:iam::${var.aws_account_id}:oidc-provider/token.actions.githubusercontent.com"
}

resource "aws_iam_role" "ecr_publish" {
  count = var.enable_ecr_delivery ? 1 : 0
  name  = "metronome-lab-ecr-publish"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github[0].arn }
      Condition = { StringEquals = {
        "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        # This repository uses GitHub's immutable subject format with owner and repository IDs.
        "token.actions.githubusercontent.com:sub" = "repo:kirbytran12324@68593239/autoscaling-final-lab@1365825809:environment:ecr-publish"
      } }
    }]
  })

  lifecycle {
    precondition {
      condition     = contains(data.aws_iam_openid_connect_provider.github[0].client_id_list, "sts.amazonaws.com")
      error_message = "The existing GitHub OIDC provider must allow the sts.amazonaws.com audience."
    }
  }
}

resource "aws_iam_role_policy" "ecr_publish" {
  count = var.enable_ecr_delivery ? 1 : 0
  name  = "copy-verified-archive-images"
  role  = aws_iam_role.ecr_publish[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
          "ecr:DescribeImages", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
        ]
        Resource = [for repository in aws_ecr_repository.archive : repository.arn]
      },
    ]
  })
}

output "ecr_delivery" {
  description = "Non-secret handoff for the GitHub publishing environment."
  value = var.enable_ecr_delivery ? {
    account_id       = var.aws_account_id
    region           = var.aws_region
    publish_role_arn = aws_iam_role.ecr_publish[0].arn
    repositories     = { for name, repository in aws_ecr_repository.archive : name => repository.repository_url }
  } : null
}
