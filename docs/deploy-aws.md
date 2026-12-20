# Deploying to AWS

A demo host, not the production design: one EC2 instance running the Docker image, with Redis in a second container next to it.

There are two ways here. **The live demo** at https://3-25-102-225.sslip.io was set up by hand over SSH, with Caddy in front for HTTPS: see [the next section](#the-live-demo-set-up-by-hand). **The automated route** (CloudFormation and GitHub Actions, further down) builds the same thing from scratch and ships every commit on `main` that passes CI, but hasn't been run against a real AWS account yet.

## The live demo, set up by hand

One `t3.small` instance (Amazon Linux 2023, 20 GB disk) in a new AWS account. Its security group lets in SSH from one address and ports 80 and 443 from anywhere. Everything runs in Docker, on one network called `isvc`:

| Container | Image | Settings |
|---|---|---|
| `redis` | `redis:7-alpine` | `redis-server --appendonly yes`, data on the `redis-data` volume |
| `integration-service` | built on the instance from this repository's `Dockerfile` | `HOST=0.0.0.0`, `PORT=3000`, `REDIS_URL=redis://redis:6379`, `REPLICAS=1`, `PRINT_SECRETS=0`. No published ports |
| `caddy` | `caddy:2` | Ports 80 and 443, [deploy/caddy/Caddyfile](../deploy/caddy/Caddyfile) mounted at `/etc/caddy/Caddyfile`, certificates on the `caddy-data` volume |

Caddy gets a Let's Encrypt certificate for `3-25-102-225.sslip.io` by itself. sslip.io is a free DNS name that resolves to the IP address written in it, so no domain was needed. It sends `/dev/token*` to the mock identity provider on port 4100 and everything else to the service on port 3000, WebSockets included. Port 4100 itself stays closed.

The steps, from a machine with this repository and the instance's SSH key (`$HOST` is `ec2-user@<instance address>`):

```
# Docker on the instance
ssh $HOST 'sudo dnf install -y docker && sudo systemctl enable --now docker && sudo usermod -aG docker ec2-user'

# The code, built into an image on the instance
git archive --format=tar.gz HEAD | ssh $HOST 'rm -rf ~/integration-service && mkdir ~/integration-service && tar -xzf - -C ~/integration-service'
ssh $HOST 'cd ~/integration-service && docker build -t integration-service .'

# Redis, the service and Caddy
ssh $HOST 'docker network create isvc
  docker run -d --name redis --network isvc --restart unless-stopped -v redis-data:/data redis:7-alpine redis-server --appendonly yes
  docker run -d --name integration-service --network isvc --restart unless-stopped \
    -e HOST=0.0.0.0 -e PORT=3000 -e REDIS_URL=redis://redis:6379 -e REPLICAS=1 -e PRINT_SECRETS=0 integration-service
  mkdir -p ~/caddy'
scp deploy/caddy/Caddyfile $HOST:caddy/Caddyfile
ssh $HOST 'docker run -d --name caddy --network isvc --restart unless-stopped -p 80:80 -p 443:443 \
  -v ~/caddy/Caddyfile:/etc/caddy/Caddyfile:ro -v caddy-data:/data -v caddy-config:/config caddy:2'
```

To ship a new version, copy and build again as above, then replace the service's container (`docker rm -f integration-service` and the same `docker run`). That's a few seconds of downtime. To change Caddy's settings, edit `~/caddy/Caddyfile` in place (Docker mounts that one file), then `docker exec caddy caddy reload --config /etc/caddy/Caddyfile`.

If the instance's public IP changes (it isn't an Elastic IP unless you attach one), the sslip.io name changes with it, so the Caddyfile has to change too.

## The automated route

GitHub Actions ships every commit on `main` that passes CI.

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
- **Plain HTTP on the automated route.** It needs a domain and a certificate, or CloudFront in front, and neither is set up there. So tokens would travel unencrypted, which is only acceptable because they're demo tokens. The live demo has HTTPS through Caddy.
- **About $20 a month** while it runs, in most regions: the `t3.small` (about $15), its public IP (about $3.60) and the 20 GB disk (about $1.60). `InstanceType=t3.micro` costs about half.
- **A few seconds of downtime** at each deploy, since there's one instance.
- **Document links** in the documents panel point at the mock library inside the container, so they don't open from outside.
- **The service has no rate limit of its own** on its API. On the open internet, that's the first thing to add.
- **Not tried against a real AWS account yet.** The template passes `cfn-lint`, the workflows pass `actionlint` (with `shellcheck` on their scripts), and `deploy.sh` passes `shellcheck`.
