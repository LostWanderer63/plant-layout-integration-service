# Deploying to AWS

A demo host, not the production design: one EC2 instance running the Docker image, with Redis in a second container next to it. GitHub Actions ships every commit on `main` that passes CI.

- [deploy/aws/ec2.yml](../deploy/aws/ec2.yml), a CloudFormation template, makes everything: a VPC with one public subnet, the instance (Amazon Linux 2023, `t3.small`, IMDSv2 only, encrypted disk) with an Elastic IP, an ECR repository, a CloudWatch log group, and a role that this repository's workflows on `main` can assume through GitHub's OIDC, so no AWS keys are stored in GitHub. There's no SSH: the instance is reached through SSM.
- [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) runs after CI passes on `main`, or by hand for a chosen commit. It builds the image, tags it with the commit, pushes it to ECR, and has SSM run [deploy/aws/deploy.sh](../deploy/aws/deploy.sh) on the instance. Then it checks `/health` from outside.
- `deploy.sh` starts Redis if it isn't running (its data on a volume, so it survives deploys), swaps the service's container and waits for `/health`. If the new container doesn't answer, it starts the previous image again and the deploy fails. The container doesn't print tokens or secrets (`PRINT_SECRETS=0`), because its log goes to CloudWatch.

## One-time setup

Everything can be done in AWS CloudShell in the browser, with nothing installed locally.

1. Push this repository to GitHub.
2. Create the stack, with your repository's `owner/name`. If your AWS account already has a GitHub OIDC provider, add `CreateGitHubOidcProvider=false`.
   ```
   aws cloudformation deploy --stack-name integration-service \
     --template-file deploy/aws/ec2.yml --capabilities CAPABILITY_IAM \
     --parameter-overrides GitHubRepository=<owner>/<repo>
   aws cloudformation describe-stacks --stack-name integration-service \
     --query 'Stacks[0].Outputs' --output table
   ```
3. In the GitHub repository, under Settings > Secrets and variables > Actions > Variables, add `AWS_REGION` (the stack's region) and `AWS_DEPLOY_ROLE_ARN` (the `DeployRoleArn` output).
4. Push to `main`, or run the Deploy workflow by hand. The instance needs a few minutes after the stack is created to install Docker.

To roll back, run the Deploy workflow by hand with an earlier commit. To stop paying, delete the stack: `aws cloudformation delete-stack --stack-name integration-service`. That also deletes the images.

## Using it

- The service is at the `ServiceUrl` output, `http://<elastic-ip>`: the REST API, the WebSocket at `ws://<elastic-ip>/live` and MCP at `/api/mcp`.
- Tokens come from the mock identity provider, at the `TokenUrl` output: `http://<elastic-ip>:4100/dev/token?role=sales_engineer` (or `channel_partner`, `administrator`, and `&country=GB`).
- Logs are in the CloudWatch log group from the `LogGroupName` output.

## What to know

- **Open to anyone with the address**, as chosen for the reviewers. All data is invented, and anyone can get a demo token. `AllowedCidr` limits it to an address range.
- **Plain HTTP.** HTTPS needs a domain and a certificate, or CloudFront in front, and neither is set up. So tokens travel unencrypted, which is only acceptable because they're demo tokens.
- **About $20 a month** while it runs, in most regions: the `t3.small` (about $15), its public IP (about $3.60) and the 20 GB disk (about $1.60). `InstanceType=t3.micro` costs about half.
- **A few seconds of downtime** at each deploy, since there's one instance.
- **Document links** in the documents panel point at the mock library inside the container, so they don't open from outside.
- **The service has no rate limit of its own** on its API. On the open internet, that's the first thing to add.
- **Not tried against a real AWS account yet.** The template passes `cfn-lint`, the workflows pass `actionlint` (with `shellcheck` on their scripts), and `deploy.sh` passes `shellcheck`.
