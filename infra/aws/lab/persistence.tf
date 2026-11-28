variable "enable_dynamodb_persistence" {
  description = "Attach the retained journal and report bucket to the lab workload identities and gateway endpoints."
  type        = bool
  default     = false
}

variable "tournament_table_name" {
  description = "Regional tournament table. Changing an existing table name is a protected replacement, not an application rollback."
  type        = string
  default     = "metronome-lab-tournaments"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]{3,255}$", var.tournament_table_name))
    error_message = "Use a valid DynamoDB table name of 3-255 characters."
  }
}

variable "tournament_namespace" {
  description = "Namespace owning the runner, publisher and archive explorer ServiceAccounts. Terraform does not create Kubernetes workloads."
  type        = string
  default     = "autoscaling-lab"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.tournament_namespace))
    error_message = "Use a lowercase DNS-style Kubernetes namespace."
  }
}

variable "tournament_service_accounts" {
  description = "Distinct workload identities. Control, simulator and web receive no application database or report permissions."
  type = object({
    runner    = string
    publisher = string
    explorer  = string
  })
  default = {
    runner    = "metronome-runner"
    publisher = "metronome-publisher"
    explorer  = "metronome-explorer-api"
  }

  validation {
    condition = (
      length(distinct(values(var.tournament_service_accounts))) == 3 &&
      alltrue([for name in values(var.tournament_service_accounts) : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name))])
    )
    error_message = "Supply three distinct DNS-style ServiceAccount names."
  }
}

locals {
  persistence_table_arn = "arn:aws:dynamodb:${var.aws_region}:${var.aws_account_id}:table/${var.tournament_table_name}"
  report_bucket_name    = "metronome-lab-reports-${var.aws_account_id}-${var.aws_region}"
  report_objects_arn    = var.enable_dynamodb_persistence ? "${data.aws_s3_bucket.tournament_reports[0].arn}/artifacts/sha256/*" : null
  persistence_roles     = var.enable_dynamodb_persistence ? var.tournament_service_accounts : {}
  generated_actions     = toset(flatten([for policy in jsondecode(file("${path.module}/policies/runtime-baseline.json")).Policies : flatten([for statement in policy.Policy.Statement : statement.Action])]))
  database_read_actions = toset(["dynamodb:GetItem", "dynamodb:Query"])
  # Narrow the generated baseline to the operations explicitly required by the
  # application contract. Autopilot expands transactions conservatively; the
  # runtime never needs DeleteItem, replication administration or KMS access.
  database_write_actions = toset(["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"])
  object_read_actions    = toset(["s3:GetObject"])
  object_write_actions   = toset(["s3:GetObject", "s3:PutObject"])
  missing_runtime_actions = setsubtract(
    setunion(local.database_write_actions, local.object_write_actions),
    local.generated_actions
  )
}

data "aws_dynamodb_table" "tournament" {
  count = var.enable_dynamodb_persistence ? 1 : 0
  name  = var.tournament_table_name

  lifecycle {
    postcondition {
      condition = (
        self.arn == local.persistence_table_arn && self.hash_key == "pk" && self.range_key == "sk" &&
        self.deletion_protection_enabled
      )
      error_message = "Prepare the protected DynamoDB journal in infra/aws/retained before attaching the lab."
    }
  }
}

data "aws_s3_bucket" "tournament_reports" {
  count  = var.enable_dynamodb_persistence ? 1 : 0
  bucket = local.report_bucket_name

  lifecycle {
    postcondition {
      condition     = self.bucket_region == var.aws_region
      error_message = "Prepare the retained report bucket in the lab Region before attaching the lab."
    }
  }
}

resource "aws_iam_role" "tournament" {
  for_each = local.persistence_roles
  name     = "${local.cluster_name}-${each.key}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Condition = {
        StringEquals = {
          "aws:RequestTag/eks-cluster-arn"            = "arn:aws:eks:${var.aws_region}:${var.aws_account_id}:cluster/${local.cluster_name}"
          "aws:RequestTag/kubernetes-namespace"       = var.tournament_namespace
          "aws:RequestTag/kubernetes-service-account" = each.value
        }
      }
    }]
  })
  tags = { Name = "${local.cluster_name}-${each.key}" }
}

resource "aws_iam_role_policy" "tournament" {
  for_each = local.persistence_roles
  name     = "tournament-data"
  role     = aws_iam_role.tournament[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "TournamentRecords"
        Effect   = "Allow"
        Action   = sort(tolist(setintersection(local.generated_actions, each.key == "explorer" ? local.database_read_actions : local.database_write_actions)))
        Resource = data.aws_dynamodb_table.tournament[0].arn
      }
      ], each.key == "runner" ? [] : [{
        Sid      = "ContentAddressedReports"
        Effect   = "Allow"
        Action   = sort(tolist(setintersection(local.generated_actions, each.key == "explorer" ? local.object_read_actions : local.object_write_actions)))
        Resource = local.report_objects_arn
    }])
  })

  lifecycle {
    precondition {
      condition     = length(local.missing_runtime_actions) == 0
      error_message = "Regenerate the reviewed IAM runtime baseline before enabling persistence; required actions are missing."
    }
  }
}

resource "aws_eks_pod_identity_association" "tournament" {
  for_each        = local.persistence_roles
  cluster_name    = aws_eks_cluster.lab.name
  namespace       = var.tournament_namespace
  service_account = each.value
  role_arn        = aws_iam_role.tournament[each.key].arn

  depends_on = [aws_eks_addon.before_workers, aws_iam_role_policy.tournament]
  tags       = { Name = "${local.cluster_name}-${each.key}" }

  lifecycle {
    precondition {
      condition = !var.enable_archive_alb || each.key != "explorer" || (
        var.tournament_namespace == "autoscaling-lab" && each.value == "metronome-explorer-api"
      )
      error_message = "The AWS archive overlay requires the metronome-explorer-api ServiceAccount in autoscaling-lab."
    }
  }
}

resource "aws_vpc_endpoint" "tournament_dynamodb" {
  count             = var.enable_dynamodb_persistence ? 1 : 0
  vpc_id            = aws_vpc.lab.id
  service_name      = "com.amazonaws.${var.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = "*"
      Action    = sort(tolist(setintersection(local.generated_actions, local.database_write_actions)))
      Resource  = data.aws_dynamodb_table.tournament[0].arn
      Condition = { ArnEquals = { "aws:PrincipalArn" = [for role in aws_iam_role.tournament : role.arn] } }
    }]
  })
  tags = { Name = "${local.cluster_name}-dynamodb" }
}

resource "aws_vpc_endpoint" "tournament_s3" {
  count             = var.enable_dynamodb_persistence ? 1 : 0
  vpc_id            = aws_vpc.lab.id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
  # This prefix-list route captures ALL regional S3 traffic, including ECR image
  # layers and node bootstrap paths. Preserve the standard full endpoint policy;
  # scoped workload IAM and the private bucket policy authorize report access.
  # An endpoint policy does not grant identity permissions by itself.
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = "*", Action = "s3:*", Resource = "*" }]
  })
  tags = { Name = "${local.cluster_name}-s3" }
}

output "tournament_persistence" {
  description = "Application configuration handoff only; changing these outputs does not deploy or start a tournament."
  value = var.enable_dynamodb_persistence ? {
    backend          = "dynamodb"
    region           = var.aws_region
    table_name       = data.aws_dynamodb_table.tournament[0].name
    report_bucket    = data.aws_s3_bucket.tournament_reports[0].bucket
    report_prefix    = "artifacts/sha256/"
    namespace        = var.tournament_namespace
    service_accounts = var.tournament_service_accounts
    role_arns        = { for name, role in aws_iam_role.tournament : name => role.arn }
  } : null
}
