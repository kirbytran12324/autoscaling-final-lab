# These are mocked plans only. No provider configuration, AWS identity, refresh,
# resource creation or Kubernetes operation is part of this test file.
mock_provider "aws" {
  override_during = plan

  mock_data "aws_dynamodb_table" {
    defaults = {
      arn                         = "arn:aws:dynamodb:ap-southeast-1:206690614118:table/metronome-lab-tournaments"
      hash_key                    = "pk"
      range_key                   = "sk"
      deletion_protection_enabled = true
    }
  }
  mock_data "aws_s3_bucket" {
    defaults = {
      bucket_region = "ap-southeast-1"
      arn           = "arn:aws:s3:::metronome-lab-reports-206690614118-ap-southeast-1"
    }
  }

  mock_data "aws_ami" {
    defaults = { root_device_name = "/dev/xvda", architecture = "x86_64", state = "available" }
  }
  mock_data "aws_vpcs" {
    defaults = { ids = [] }
  }
}

variables {
  admin_ipv4_cidr = "192.0.2.10/32"
}

run "persistence_is_disabled_by_default" {
  command = plan
  assert {
    condition = (
      length(data.aws_dynamodb_table.tournament) == 0 && length(data.aws_s3_bucket.tournament_reports) == 0 &&
      length(aws_iam_role.tournament) == 0 && length(aws_eks_pod_identity_association.tournament) == 0 &&
      length(aws_vpc_endpoint.tournament_dynamodb) == 0 && length(aws_vpc_endpoint.tournament_s3) == 0 &&
      output.tournament_persistence == null
    )
    error_message = "Foundation defaults must not create application storage, roles or endpoint routes."
  }
}

run "archive_rejects_a_pod_identity_the_overlay_cannot_use" {
  command = plan

  variables {
    enable_archive_alb          = true
    enable_dynamodb_persistence = true
    tournament_namespace        = "other-namespace"
  }

  expect_failures = [aws_eks_pod_identity_association.tournament["explorer"]]
}

run "distinct_pod_identities_and_least_privilege" {
  command = plan
  variables { enable_dynamodb_persistence = true }

  assert {
    condition = (
      toset(keys(aws_iam_role.tournament)) == toset(["runner", "publisher", "explorer"]) &&
      toset(keys(aws_eks_pod_identity_association.tournament)) == toset(["runner", "publisher", "explorer"]) &&
      alltrue([for kind, role in aws_iam_role.tournament :
        jsondecode(role.assume_role_policy).Statement[0].Principal.Service == "pods.eks.amazonaws.com" &&
        toset(jsondecode(role.assume_role_policy).Statement[0].Action) == toset(["sts:AssumeRole", "sts:TagSession"]) &&
        jsondecode(role.assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-namespace"] == var.tournament_namespace &&
        jsondecode(role.assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-service-account"] == var.tournament_service_accounts[kind] &&
        jsondecode(role.assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/eks-cluster-arn"] == "arn:aws:eks:${var.aws_region}:${var.aws_account_id}:cluster/metronome-lab"
      ])
    )
    error_message = "Only distinct intended ServiceAccounts in this cluster and namespace may assume the application roles."
  }
  assert {
    condition = (
      toset(jsondecode(aws_iam_role_policy.tournament["explorer"].policy).Statement[0].Action) == toset(["dynamodb:GetItem", "dynamodb:Query"]) &&
      toset(jsondecode(aws_iam_role_policy.tournament["explorer"].policy).Statement[1].Action) == toset(["s3:GetObject"]) &&
      length(jsondecode(aws_iam_role_policy.tournament["runner"].policy).Statement) == 1 &&
      alltrue([for kind, policy in aws_iam_role_policy.tournament :
        jsondecode(policy.policy).Statement[0].Resource == "arn:aws:dynamodb:${var.aws_region}:${var.aws_account_id}:table/${var.tournament_table_name}" &&
        (kind == "runner" ? length(jsondecode(policy.policy).Statement) == 1 :
        jsondecode(policy.policy).Statement[1].Resource == "arn:aws:s3:::metronome-lab-reports-${var.aws_account_id}-${var.aws_region}/artifacts/sha256/*") &&
        !contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "dynamodb:DeleteItem") &&
        !contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "s3:DeleteObject") &&
        !contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "s3:ListBucket") &&
        !contains(flatten([for statement in jsondecode(policy.policy).Statement : statement.Action]), "iam:PassRole")
      ])
    )
    error_message = "Explorer must be read-only; every application role must be restricted to the intended table and object prefix without deletion or IAM authority."
  }
}

run "gateway_routes_preserve_foundation_dependencies" {
  command = plan
  variables { enable_dynamodb_persistence = true }

  override_resource {
    target          = aws_subnet.public_a
    override_during = plan
    values          = { id = "subnet-mock-public-a" }
  }
  override_resource {
    target          = aws_route_table.private
    override_during = plan
    values          = { id = "rtb-mock-private" }
  }

  assert {
    condition = (
      aws_vpc_endpoint.tournament_dynamodb[0].vpc_endpoint_type == "Gateway" &&
      aws_vpc_endpoint.tournament_s3[0].vpc_endpoint_type == "Gateway" &&
      length(aws_vpc_endpoint.tournament_dynamodb[0].route_table_ids) == 1 &&
      length(aws_vpc_endpoint.tournament_s3[0].route_table_ids) == 1 &&
      one(aws_vpc_endpoint.tournament_dynamodb[0].route_table_ids) == aws_route_table.private.id &&
      one(aws_vpc_endpoint.tournament_s3[0].route_table_ids) == aws_route_table.private.id &&
      aws_nat_gateway.lab.subnet_id == aws_subnet.public_a.id &&
      jsondecode(aws_vpc_endpoint.tournament_s3[0].policy).Statement[0].Resource == "*" &&
      jsondecode(aws_vpc_endpoint.tournament_s3[0].policy).Statement[0].Action == "s3:*"
    )
    error_message = "Gateway endpoint routes must preserve the existing zonal NAT choice and ECR layer reads."
  }
}

run "reject_shared_application_service_account" {
  command = plan
  variables {
    enable_dynamodb_persistence = true
    tournament_service_accounts = { runner = "shared", publisher = "shared", explorer = "shared" }
  }
  expect_failures = [var.tournament_service_accounts]
}

run "reject_unsafe_table_name" {
  command = plan
  variables {
    enable_dynamodb_persistence = true
    tournament_table_name       = "invalid/name"
  }
  expect_failures = [var.tournament_table_name]
}

run "reject_unprotected_dynamodb_table" {
  command = plan
  variables { enable_dynamodb_persistence = true }
  override_data {
    target = data.aws_dynamodb_table.tournament[0]
    values = { deletion_protection_enabled = false }
  }
  expect_failures = [data.aws_dynamodb_table.tournament[0]]
}

run "reject_cross_region_report_bucket" {
  command = plan
  variables { enable_dynamodb_persistence = true }
  override_data {
    target = data.aws_s3_bucket.tournament_reports[0]
    values = { bucket_region = "us-east-1" }
  }
  expect_failures = [data.aws_s3_bucket.tournament_reports[0]]
}
