mock_provider "aws" {
  override_during = plan

  mock_data "aws_iam_openid_connect_provider" {
    defaults = { client_id_list = ["sts.amazonaws.com"] }
  }

  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:ap-southeast-1:123456789012:repository/metronome-archive-fixture" }
  }
}

variables {
  aws_account_id = "123456789012"
}

run "ecr_delivery_is_disabled_by_default" {
  command = plan

  assert {
    condition = (
      length(aws_ecr_repository.archive) == 0 &&
      length(data.aws_iam_openid_connect_provider.github) == 0 &&
      length(aws_iam_role.ecr_publish) == 0 &&
      output.ecr_delivery == null
    )
    error_message = "ECR repositories and publishing permissions must be opt-in."
  }
}

run "immutable_archive_repositories_and_exact_publisher_identity" {
  command = plan

  variables { enable_ecr_delivery = true }

  assert {
    condition = (
      toset(keys(aws_ecr_repository.archive)) == toset(["simulator", "explorer-api", "explorer-web"]) &&
      alltrue([for name, repository in aws_ecr_repository.archive :
        repository.name == "metronome-${name}" && repository.image_tag_mutability == "IMMUTABLE" &&
        !repository.force_delete && one(repository.encryption_configuration).encryption_type == "AES256"
      ]) &&
      output.ecr_delivery.region == "ap-southeast-1"
    )
    error_message = "Only the three archive image repositories should be prepared with immutable tags."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.ecr_publish[0].assume_role_policy).Statement[0].Condition.StringEquals == {
        "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub" = "repo:kirbytran12324@68593239/autoscaling-final-lab@1365825809:environment:ecr-publish"
      } &&
      jsondecode(aws_iam_role.ecr_publish[0].assume_role_policy).Statement[0].Principal.Federated == "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" &&
      jsondecode(aws_iam_role_policy.ecr_publish[0].policy).Statement[0].Action == "ecr:GetAuthorizationToken" &&
      toset(jsondecode(aws_iam_role_policy.ecr_publish[0].policy).Statement[1].Resource) == toset([for repo in aws_ecr_repository.archive : repo.arn]) &&
      !contains(jsondecode(aws_iam_role_policy.ecr_publish[0].policy).Statement[1].Action, "ecr:BatchDeleteImage")
    )
    error_message = "Only the reviewed GitHub environment may push and verify these repositories."
  }
}

run "reject_oidc_provider_without_the_sts_audience" {
  command = plan

  variables { enable_ecr_delivery = true }

  override_data {
    target          = data.aws_iam_openid_connect_provider.github[0]
    override_during = plan
    values          = { client_id_list = ["not-sts.example"] }
  }

  expect_failures = [aws_iam_role.ecr_publish[0]]
}
