variable "enable_dynamodb_persistence" {
  description = "Prepare the retained regional journal and private report storage."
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

locals {
  report_bucket_name = "metronome-lab-reports-${var.aws_account_id}-${var.aws_region}"
  report_bucket_arn  = "arn:aws:s3:::${local.report_bucket_name}"
  report_objects_arn = "${local.report_bucket_arn}/artifacts/sha256/*"
}

resource "aws_dynamodb_table" "tournament" {
  count                       = var.enable_dynamodb_persistence ? 1 : 0
  name                        = var.tournament_table_name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "pk"
  range_key                   = "sk"
  deletion_protection_enabled = true

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  # DynamoDB always encrypts table data. Omitting a KMS selection uses the
  # service's AWS-owned key without introducing per-key permissions or costs.
  point_in_time_recovery {
    enabled                 = true
    recovery_period_in_days = 35
  }

  # No TTL, stream, GSI, multi-Region replica or automatic retention deletion.
  lifecycle { prevent_destroy = true }
  tags = { Name = var.tournament_table_name, DataClass = "tournament-evidence" }
}

resource "aws_s3_bucket" "tournament_reports" {
  count         = var.enable_dynamodb_persistence ? 1 : 0
  bucket        = local.report_bucket_name
  force_destroy = false

  lifecycle { prevent_destroy = true }
  tags = { Name = local.report_bucket_name, DataClass = "tournament-reports" }
}

resource "aws_s3_bucket_public_access_block" "tournament_reports" {
  count                   = var.enable_dynamodb_persistence ? 1 : 0
  bucket                  = aws_s3_bucket.tournament_reports[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "tournament_reports" {
  count  = var.enable_dynamodb_persistence ? 1 : 0
  bucket = aws_s3_bucket.tournament_reports[0].id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_versioning" "tournament_reports" {
  count  = var.enable_dynamodb_persistence ? 1 : 0
  bucket = aws_s3_bucket.tournament_reports[0].id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "tournament_reports" {
  count  = var.enable_dynamodb_persistence ? 1 : 0
  bucket = aws_s3_bucket.tournament_reports[0].id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_policy" "tournament_reports" {
  count  = var.enable_dynamodb_persistence ? 1 : 0
  bucket = aws_s3_bucket.tournament_reports[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.report_bucket_arn, "${local.report_bucket_arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } }
      },
      {
        Sid       = "RequireConditionalArtifactCreation"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = local.report_objects_arn
        Condition = { Null = { "s3:if-none-match" = "true" } }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.tournament_reports]
}

output "tournament_storage" {
  description = "Durable storage handoff for the lab root and archive tooling."
  value = var.enable_dynamodb_persistence ? {
    table_name    = aws_dynamodb_table.tournament[0].name
    report_bucket = aws_s3_bucket.tournament_reports[0].bucket
  } : null
}
