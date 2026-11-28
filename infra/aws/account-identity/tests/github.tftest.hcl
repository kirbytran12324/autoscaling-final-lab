mock_provider "aws" {}

variables {
  aws_account_id = "123456789012"
}

run "github_issuer_and_aws_audience" {
  command = plan

  assert {
    condition = (
      aws_iam_openid_connect_provider.github.url == "https://token.actions.githubusercontent.com" &&
      aws_iam_openid_connect_provider.github.client_id_list == toset(["sts.amazonaws.com"])
    )
    error_message = "The shared provider must use the GitHub issuer and the AWS STS audience."
  }
}
