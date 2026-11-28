mock_provider "aws" {}

run "persistent_storage_is_opt_in" {
  command = plan

  assert {
    condition = (
      length(aws_dynamodb_table.tournament) == 0 &&
      length(aws_s3_bucket.tournament_reports) == 0 &&
      output.tournament_storage == null
    )
    error_message = "The retained root must create no storage by default."
  }
}

run "retained_regional_records_and_private_reports" {
  command = plan
  variables { enable_dynamodb_persistence = true }

  assert {
    condition = (
      aws_dynamodb_table.tournament[0].hash_key == "pk" &&
      aws_dynamodb_table.tournament[0].range_key == "sk" &&
      aws_dynamodb_table.tournament[0].billing_mode == "PAY_PER_REQUEST" &&
      aws_dynamodb_table.tournament[0].deletion_protection_enabled &&
      aws_dynamodb_table.tournament[0].point_in_time_recovery[0].enabled &&
      aws_dynamodb_table.tournament[0].point_in_time_recovery[0].recovery_period_in_days == 35 &&
      output.tournament_storage.table_name == var.tournament_table_name &&
      output.tournament_storage.report_bucket == "metronome-lab-reports-${var.aws_account_id}-${var.aws_region}" &&
      length(aws_dynamodb_table.tournament[0].server_side_encryption) == 0 &&
      length(aws_dynamodb_table.tournament[0].global_secondary_index) == 0 &&
      length(aws_dynamodb_table.tournament[0].ttl) == 0
    )
    error_message = "The journal needs regional pk/sk records, default AWS-owned encryption, PITR and deletion protection without GSI or TTL."
  }
  assert {
    condition = (
      !aws_s3_bucket.tournament_reports[0].force_destroy &&
      aws_s3_bucket_public_access_block.tournament_reports[0].block_public_acls &&
      aws_s3_bucket_public_access_block.tournament_reports[0].block_public_policy &&
      aws_s3_bucket_public_access_block.tournament_reports[0].ignore_public_acls &&
      aws_s3_bucket_public_access_block.tournament_reports[0].restrict_public_buckets &&
      aws_s3_bucket_ownership_controls.tournament_reports[0].rule[0].object_ownership == "BucketOwnerEnforced" &&
      aws_s3_bucket_versioning.tournament_reports[0].versioning_configuration[0].status == "Enabled"
    )
    error_message = "Reports must remain private, versioned, bucket-owned and protected from destructive bucket cleanup."
  }
  assert {
    condition = (
      one(aws_s3_bucket_server_side_encryption_configuration.tournament_reports[0].rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256" &&
      jsondecode(aws_s3_bucket_policy.tournament_reports[0].policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false" &&
      jsondecode(aws_s3_bucket_policy.tournament_reports[0].policy).Statement[1].Condition.Null["s3:if-none-match"] == "true"
    )
    error_message = "Report storage must require encrypted transport, encryption at rest and conditional object creation."
  }
}

run "reject_unsafe_table_name" {
  command = plan
  variables {
    enable_dynamodb_persistence = true
    tournament_table_name       = "invalid/name"
  }
  expect_failures = [var.tournament_table_name]
}
