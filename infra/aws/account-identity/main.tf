terraform {
  required_version = ">= 1.10, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "aws_account_id" {
  description = "Expected AWS account for this shared IAM provider."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Supply a 12-digit AWS account ID."
  }
}

provider "aws" {
  profile             = "metronome-terraform"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]

  tags = {
    ManagedBy = "Terraform"
    Scope     = "Account"
  }

  lifecycle { prevent_destroy = true }
}
