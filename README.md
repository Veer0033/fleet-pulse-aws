# fleet-pulse-aws

AWS CDK (TypeScript) infrastructure that would host the Fleet Pulse backend container on ECS Fargate behind an Application Load Balancer, plus a GitHub Actions OIDC deploy role with no long-lived keys.

**Status, stated plainly: this has not been deployed to an AWS account by the author yet.** No AWS credentials exist on the machine it was built on. Everything below is verified by `cdk synth`, unit tests and static checks only. CI has not run yet (the repository has not been pushed). Where a behavior is expected from AWS documentation but was not observed, the text says so.

## What it looks like

There is no UI, so this is the architecture and real command output instead of screenshots.

```mermaid
flowchart LR
    client(["Client"]) -->|"HTTP 80, or HTTPS 443 when a certificate is supplied"| alb

    subgraph vpc["VPC 10.20.0.0/16, two availability zones"]
        subgraph pub["Public subnets"]
            alb["Application Load Balancer"]
            nat["NAT gateway (one)"]
        end
        subgraph priv["Private subnets"]
            task["ECS Fargate service<br/>1 task by default, ARM64<br/>0.5 vCPU, 1 GiB"]
        end
        alb -->|"8080, health check GET /health"| task
        task -->|"outbound TCP 443 only"| nat
    end

    nat --> ext["Model API and AWS APIs"]
    ecr[("ECR repository from cdk bootstrap<br/>image built from backendDir")] -.->|"image pull"| task
    sm[("Secrets Manager<br/>2 secrets, created empty")] -.->|"injected at task start, opt-in"| task
    task --> logs["CloudWatch Logs, 30 days"]

    alb -.->|"5xx, unhealthy hosts"| alarms["4 CloudWatch alarms"]
    task -.->|"CPU, memory"| alarms
    alarms --> topic["SNS topic<br/>own KMS key, TLS only"]
    topic --> mail(["Email, optional"])
```

The deploy path from GitHub (the second stack):

```mermaid
sequenceDiagram
    participant GH as GitHub Actions job
    participant STS as AWS STS
    participant Role as Deploy role (this repo, OIDC stack)
    participant Boot as CDK bootstrap roles
    participant CFN as CloudFormation

    GH->>GH: request an OIDC token<br/>sub = repo:Veer0033/fleet-pulse-api:ref:refs/heads/main
    GH->>STS: AssumeRoleWithWebIdentity(token)
    STS->>Role: trust policy: aud and sub must match exactly
    STS-->>GH: temporary credentials, 1 hour
    GH->>Boot: sts:AssumeRole (deploy, file-publishing, image-publishing)
    Boot->>CFN: create or update the FleetPulse stack
```

Both diagrams were parsed with `mermaid.parse` (mermaid 13.0.0); I have not looked at them rendered on GitHub.

Real output of `npm run synth` on a clean clone (commit `08a2db3`, 2.2 s):

```
> cdk synth --quiet -c backendDir=test/fixtures/backend-stub
Successfully synthesized to <clone>/cdk.out
Supply a stack id (FleetPulse, FleetPulseGithubOidc) to display its template.
```

A successful synth here also means cdk-nag (AwsSolutions) found nothing unacknowledged: findings fail synthesis. The main stack renders 55 CloudFormation resources (52 KB of JSON): 4 alarms, 4 subnets, 4 IAM roles, 2 secrets, 2 log groups, and one each of VPC, NAT gateway, ALB, listener, target group, ECS cluster, service and task definition, KMS key, SNS topic, flow log and S3 gateway endpoint. The OIDC stack renders one role. The full run with timings is in [docs/evidence/verification-run.txt](docs/evidence/verification-run.txt).

## Why it exists

Part of a portfolio around one small product, Fleet Pulse (simulated cold-chain sensors with an AI-written insight per device). The backend is built in another repository. This one shows how I would run that container on AWS and, mainly, how I verify infrastructure code when I cannot deploy it: assertions on the synthesized template, a security linter whose every exception has a written reason, and mutation checks that prove the tests fail when the code is broken.

## What it does

Two CDK stacks. Everything is configured by context parameters, so there is no account id, region, domain or address in the source.

`FleetPulse` (main stack):

- VPC with two AZs. Tasks in private subnets behind one NAT gateway by default; tasks in public subnets as an opt-in ([ADR 0002](docs/adr/0002-network-nat-vs-public-subnets.md)). Flow logs for rejected traffic, 14 days.
- ECS cluster (Container Insights on) and one Fargate service from a Docker image asset built out of `backendDir`. ARM64, 0.5 vCPU, 1 GiB, deployment circuit breaker with rollback, 100% minimum healthy and 200% maximum, ECS Exec off. Read-only root filesystem with a writable `/tmp`, all Linux capabilities dropped.
- Application Load Balancer, internet-facing. With `certificateArn`: HTTPS on 443 using ELB's recommended TLS 1.2/1.3 policy, and port 80 redirects to 443. Without it: HTTP on 80 only, **dev only**. Target group health check `GET /health`, expecting 200. Access logs to S3 behind `enableAlbAccessLogs`.
- Security groups: the internet reaches the ALB on 80 (and 443). Only the ALB group reaches the tasks, on 8080. The tasks may call out only on TCP 443.
- Two Secrets Manager secrets, created empty (see Findings 1 and [ADR 0005](docs/adr/0005-secrets-created-empty-and-injected-on-request.md)). The task role has no permissions at all.
- One task by default, with autoscaling bounds and CPU target tracking wired ([ADR 0003](docs/adr/0003-single-task-default-for-in-memory-state.md)).
- Four alarms (target 5xx, unhealthy hosts, CPU, memory) to an SNS topic with its own KMS key and a TLS-only policy. Optional email subscription. 30-day log retention. Tags on everything. Eight stack outputs.

`FleetPulseGithubOidc`: one IAM role that GitHub Actions in `Veer0033/fleet-pulse-api` on `main` can assume with an OIDC token, and which can do nothing except assume the CDK bootstrap roles ([ADR 0004](docs/adr/0004-github-oidc-deploy-role.md)). The OIDC provider is only created if you ask for it, because an account can have just one.

### The backend contract this is built against

Dockerfile at the repository root; container port 8080; `GET /health` returns 200 `{"status":"UP"}`; `ANTHROPIC_API_KEY` and `FLEET_PULSE_INGEST_TOKEN` are secrets and both optional; `FLEET_PULSE_INSIGHT_MODEL` is a plain variable; state is in memory. I also read the backend's Dockerfile and ADRs (2026-12-22) and acted on two things they say: the image is made for a read-only root filesystem, and its per-address rate limit needs `SERVER_FORWARD_HEADERS_STRATEGY=native` behind a load balancer, which this stack sets.

### Context parameters

Pass with `-c name=value`, or put them in a git-ignored `cdk.context.json`.

| Parameter | Default | Meaning |
|---|---|---|
| `backendDir` | `../fleet-pulse-api` | Directory holding the backend Dockerfile; relative paths resolve from this repository's root |
| `certificateArn` | none | ACM certificate ARN, same region. Enables HTTPS and the 80 to 443 redirect |
| `networkMode` | `private-nat` | `private-nat` or `public` |
| `cpu`, `memoryMiB` | `512`, `1024` | Must be a valid Fargate pair; validated before synthesis |
| `minTasks`, `maxTasks` | `1`, `1` | Autoscaling bounds. Above 1, synthesis warns that state is per task |
| `cpuArchitecture` | `arm64` | `arm64` or `x86_64` |
| `enableAlbAccessLogs` | `false` | S3 bucket (private, TLS-only, SSE-S3, 90-day expiry, retained on teardown) |
| `readOnlyRootFilesystem` | `true` | Set `false` if the backend must write outside `/tmp` |
| `alarmEmail` | none | Subscribes this address to the alarm topic; it must confirm by mail |
| `insightModel` | none | Sets `FLEET_PULSE_INSIGHT_MODEL`; unset means the backend's own default |
| `injectSecrets` | none | `anthropic`, `ingest` or `anthropic,ingest`, only after the values exist |
| `environmentName` | `dev` | Value of the `Environment` tag |
| `githubRepo`, `githubBranch` | `Veer0033/fleet-pulse-api`, `main` | OIDC subject. Wildcards are rejected |
| `createOidcProvider`, `oidcProviderArn` | `false`, derived from the account | Create the GitHub provider, or point at an existing one |
| `bootstrapQualifier` | `hnb659fds` | Qualifier used for `cdk bootstrap` |

The permission statements of the deploy role, each with its reason:

| Statement | Allows | Why |
|---|---|---|
| Trust | `sts:AssumeRoleWithWebIdentity` from the GitHub provider when `aud = sts.amazonaws.com` and `sub = repo:Veer0033/fleet-pulse-api:ref:refs/heads/main`, both `StringEquals` | Only that repository and branch can obtain the role; no wildcard can appear |
| `AssumeCdkDeployRole` | `sts:AssumeRole` on `cdk-<qualifier>-deploy-role-<account>-<region>` | The CDK CLI runs CloudFormation operations through this role |
| `AssumeCdkAssetPublishingRoles` | `sts:AssumeRole` on the `file-publishing-role` and `image-publishing-role` | Uploads the template and the Docker image to the bootstrap bucket and repository |

## Architecture and key decisions

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-fargate-behind-alb-with-cdk-image-asset.md) | Fargate behind an ALB, image from a CDK Docker asset, ARM64, no container health check yet |
| [0002](docs/adr/0002-network-nat-vs-public-subnets.md) | Private subnets plus one NAT gateway by default; public-subnet tasks opt-in; the cost versus security trade-off, option by option |
| [0003](docs/adr/0003-single-task-default-for-in-memory-state.md) | One task by default because each task would hold different data; why the sizing is a guess |
| [0004](docs/adr/0004-github-oidc-deploy-role.md) | OIDC role limited to one repository and branch; permissions are "assume the CDK bootstrap roles"; where the real blast radius is |
| [0005](docs/adr/0005-secrets-created-empty-and-injected-on-request.md) | Secrets created empty, injected only on request, manual rotation |

## Results

All measured on 2026-12-22 on an Apple M5 Pro, macOS (Darwin 25.6.0, arm64), Node 26.3.0, npm 11.16.0, from a fresh `git clone` of commit `08a2db3` (later commits change documentation and the `engines` field only). Raw output: [docs/evidence/verification-run.txt](docs/evidence/verification-run.txt).

| What | Command | Result |
|---|---|---|
| Type-check (strict, TypeScript 7.1.2) | `npm run build` | 0 errors, 0.55 s |
| Unit tests | `npm test` | **105 passed, 0 failed**, 4 suites (config 25, OIDC stack 12, main stack 48, cdk-nag 20), 2.7 s wall |
| Template assertions | in `test/` | 49 `aws-cdk-lib/assertions` call sites (`hasResourceProperties`, `hasResource`, `resourceCountIs`, `hasOutput`) plus 132 `expect()` call sites |
| Synthesis | `npm run synth` | succeeds, 2.2 s; FleetPulse 55 resources and 8 outputs (52,846 bytes), OIDC stack 2 resources including CDK metadata (4,629 bytes) |
| Synthesis against the real backend checkout | `npx cdk synth -c backendDir=../fleet-pulse-api` | succeeds; 432 KB of the backend staged as the image asset (backend commit `a6aef38`). The image was not built |
| cdk-nag, AwsSolutions | `npm run nag-summary` | 0 unacknowledged findings in all 9 configurations tested; details below |
| Failing-first | `npm run mutation-check` | **15 of 15 deliberate breakages caught**, 42 s; details below |
| Install | `npm ci` | 3.0 s with a warm npm cache, 199 top-level packages, 333 MB |
| Source size | `wc -l` | 823 lines in `lib/` and `bin/`, 918 in `test/`, 362 in `scripts/` |
| Dependency audit | `npm audit` | 0 advisories with `--omit=dev`; 18 moderate advisories in the dev-only jest toolchain (glob, minimatch), with no non-breaking fix |

### cdk-nag, fixed versus suppressed

The checks were added after the stack was first written. At that commit (`bfc336a`, reproduction steps and full output in [docs/nag-baseline.txt](docs/nag-baseline.txt)) the default configuration had **8 findings**, and 10 distinct findings across the configurations I test.

| | Count | Rules |
|---|---|---|
| Found at the baseline (rule on resource, all tested configurations) | 10 | VPC7, SMG4 (two secrets), IAM5, EC23, ECS4, ELB2, SNS3, plus ECS2 and S1 in the variants that create those resources |
| Fixed in code | 3 | VPC7 (flow logs), ECS4 (Container Insights), SNS3 (TLS-only, encrypted topic) |
| Acknowledged with a written reason | 7 | EC23, ECS2, ELB2 (only while access logs are off), IAM5 (`ecr:GetAuthorizationToken`), S1 (only on the log bucket), SMG4 on each of the two secrets |
| Unacknowledged today | 0 | |

The OIDC stack has had no findings at any point. Each acknowledgment is on one resource, names one rule, and carries a reason of at least 60 characters, enforced by `lib/nag.ts` (it refuses stack-level acknowledgments). A test also proves none is stale: with acknowledgments switched off (`FLEET_PULSE_NAG_BASELINE=1`) the raw findings must be exactly the set the acknowledgments cover. `npm run nag-summary` prints every acknowledgment with its reason.

### Failing-first

`npm run mutation-check` edits one line of the infrastructure code, runs the whole suite, requires a specific test to fail, and restores the file. It covers: log retention removed, OIDC trust changed to `StringLike`, OIDC trust opened to every branch, a wildcard added to the OIDC permission policy, secrets generated instead of empty, `s3:*` added to the task role, TLS policy dropped from the HTTPS listener, health check pointed at `/`, circuit-breaker rollback turned off, public IPs on tasks, writable root filesystem, forwarded-headers variable removed, SSL enforcement removed from the topic, the CloudWatch publish permission removed, and the flow log removed. 15 of 15 are caught. One of them taught me something the first time it ran (Finding 3).

## Run it

Prerequisites: Node 22 or newer (the minimum of the CDK CLI; I only ran 26.3.0) and npm. No AWS account, no credentials and no Docker are needed for any of this. npm 11.16 prints an "allow-scripts" warning about install scripts of `@swc/core`, `esbuild` and `fsevents`; everything below passes regardless.

```bash
git clone https://github.com/Veer0033/fleet-pulse-aws.git && cd fleet-pulse-aws
npm ci
npm run build              # tsc, strict, includes test/ and scripts/
npm test                   # 105 tests
npm run synth              # both stacks, cdk-nag enabled, stub backend directory
npm run nag-summary        # findings per configuration and every acknowledgment with its reason
npm run mutation-check     # 15 deliberate breakages, each must be caught (about 40 s)
```

To synthesize against the real backend checkout (only stages the directory; nothing is built):

```bash
npx cdk synth --quiet -c backendDir=../fleet-pulse-api
```

## Deploy it (someone with credentials; the author has not)

Prerequisites: an AWS account you are happy to spend money in, credentials for it, Docker running (the image is built locally and pushed during `cdk deploy`), and the backend checked out at `../fleet-pulse-api` or elsewhere via `backendDir`. The task is ARM64: on an x86_64 machine Docker needs emulation (`docker run --privileged --rm tonistiigi/binfmt --install arm64`), or set `-c cpuArchitecture=x86_64`.

```bash
export AWS_PROFILE=<your profile> AWS_REGION=<region>      # the CLI turns these into CDK_DEFAULT_*

# 1. Once per account and region: creates the CDKToolkit stack, asset bucket, ECR repository, bootstrap roles.
npx cdk bootstrap aws://<account-id>/$AWS_REGION

# 2. Look before you leap.
npx cdk diff FleetPulse -c backendDir=../fleet-pulse-api

# 3. Deploy. Add -c alarmEmail=you@example.com and -c certificateArn=<arn> if you have them.
npx cdk deploy FleetPulse -c backendDir=../fleet-pulse-api

# 4. Check it. HealthUrl is a stack output. Allow a few minutes for the target to become healthy.
curl -fsS "$(aws cloudformation describe-stacks --stack-name FleetPulse \
  --query "Stacks[0].Outputs[?OutputKey=='HealthUrl'].OutputValue" --output text)"
# expected: {"status":"UP"}
```

Without `certificateArn` the ALB speaks plain HTTP: development only. With it, the certificate must exist in the same region and be validated; then point a DNS record for its domain at the `LoadBalancerDnsName` output.

Set the secret values (the secrets exist but are empty) and switch injection on. Both are optional; without them the backend runs on its rule-based insights and keeps ingest disabled.

```bash
stack_output() { aws cloudformation describe-stacks --stack-name FleetPulse \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }

read -rs -p "Anthropic API key: " KEY && echo
aws secretsmanager put-secret-value --secret-id "$(stack_output AnthropicApiKeySecretArn)" --secret-string "$KEY"
unset KEY
# Same for FLEET_PULSE_INGEST_TOKEN with IngestTokenSecretArn. (The value is visible in the process list of
# this machine while the command runs; use --secret-string file://<a 0600 file> if that matters.)

npx cdk deploy FleetPulse -c backendDir=../fleet-pulse-api -c injectSecrets=anthropic,ingest
```

Rotating a value later: `put-secret-value` again, then `aws ecs update-service --cluster "$(stack_output ClusterName)" --service "$(stack_output ServiceName)" --force-new-deployment`, because ECS reads the secret when a task starts.

GitHub deploy role (optional):

```bash
aws iam list-open-id-connect-providers      # is token.actions.githubusercontent.com already there?
npx cdk deploy FleetPulseGithubOidc -c backendDir=../fleet-pulse-api           # provider exists
npx cdk deploy FleetPulseGithubOidc -c backendDir=../fleet-pulse-api -c createOidcProvider=true   # it does not
```

Then store the `DeployRoleArn` output and the region as repository variables `AWS_DEPLOY_ROLE_ARN` and `AWS_REGION` in the backend repository and use the commented template at the bottom of `.github/workflows/ci.yml`. That template has never run.

## Tear it down

```bash
npx cdk destroy FleetPulse FleetPulseGithubOidc -c backendDir=test/fixtures/backend-stub
```

(Any directory with a Dockerfile works for `backendDir` here: CDK only needs to synthesize the app to find the stacks.) What stays behind, on purpose or by AWS's rules:

- Secrets Manager keeps a deleted secret for a recovery window (7 to 30 days). To remove one at once: `aws secretsmanager delete-secret --secret-id <arn> --force-delete-without-recovery`.
- The KMS key of the alarm topic is scheduled for deletion, not deleted immediately.
- With `enableAlbAccessLogs=true` the log bucket is retained (access logs are audit records). Empty and delete it yourself.
- The `CDKToolkit` bootstrap stack, its bucket and its ECR repository (which holds every image you deployed) are shared with any other CDK app in the account. Delete them only if nothing else uses them: empty the bucket and repository, then `aws cloudformation delete-stack --stack-name CDKToolkit`.

Check that nothing billable is left: `aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=fleet-pulse`, and look for NAT gateways, load balancers and Elastic IPs in the console.

## Shared responsibility

| AWS | Me, the operator of this stack |
|---|---|
| Physical data centers, hosts, the hypervisor, Fargate's host isolation and host patching, the managed control planes (ECS, ELB, IAM, KMS, Secrets Manager) | The contents of the container image: base image, dependencies, CVEs, rebuilding and redeploying when they appear |
| Availability of the services themselves, as described in their SLAs | The application: input validation, not logging secrets, behavior under load |
| Encryption primitives and key storage | Who may assume which role: the trust policy, the bootstrap execution policy, branch protection on the repository that deploys |
| | Security group rules, subnets, whether tasks have public IPs |
| | The TLS certificate, its renewal, the DNS record, and not running the HTTP-only dev mode anywhere real |
| | Secret values, their rotation, and who can read them |
| | Reading logs, answering alarms (including confirming the alarm email subscription), account-level monitoring (CloudTrail, GuardDuty, budgets) |
| | Cost: this stack costs money for as long as it exists |

## Cost awareness

I have not deployed this and I will not quote prices I cannot source. These are the resources that bill, roughly in the order I would look at them. All except the last two are billed by time or by use whether or not anyone calls the API.

- NAT gateway: an hourly charge for existing plus a charge per GB processed (default mode only). It runs idle at the same hourly rate. `networkMode=public` removes it and adds a charge per public IPv4 address per hour on each task.
- Application Load Balancer: an hourly charge plus a usage charge (load balancer capacity units), and a public IPv4 charge for its addresses.
- Fargate: per vCPU-hour and per GiB-hour for each running task. ARM64 is priced lower than x86_64 per unit.
- Public IPv4 addresses in general, including the NAT gateway's Elastic IP, are billed hourly.
- CloudWatch: log ingestion and storage (service logs, flow logs), Container Insights metrics, alarms. Container Insights is on because cdk-nag asks for it and because it is how the memory guess is checked; turn it off for a throwaway stack.
- KMS (one customer-managed key, monthly, plus requests) and Secrets Manager (per secret per month, plus API calls).
- Data transfer out to the internet, ECR storage for the image assets that pile up in the bootstrap repository (`cdk gc` can remove unused ones), and S3 for ALB access logs when enabled.

To get a number: list those resources in the AWS Pricing Calculator (calculator.aws) with 1 NAT gateway, 1 ALB, 1 ARM64 Fargate task of 0.5 vCPU and 1 GiB running all month, and your own estimate of traffic and log volume. After deploying, every resource carries `Project=fleet-pulse`: activate it as a cost allocation tag in Billing and filter Cost Explorer by it, and create an AWS Budget with an alert before the first deploy.

## Threat model in five lines

1. **Internet to the ALB.** Only 80 and 443 are open, TLS 1.2 or newer when a certificate is supplied, and the backend does its own input validation and per-address rate limiting. Gap: no WAF, so nothing in front blocks a flood or protects the model API key's spend from abuse of the insight endpoint.
2. **Compromised container.** The task role has no permissions, capabilities are dropped, the root filesystem is read-only, and the tasks are not reachable except from the ALB. Gap: outbound 443 to any host is allowed, so data could still leave; the secrets it was given are readable from its environment.
3. **CI credentials.** None are stored. The OIDC role accepts one repository and branch, with exact matching, and pull-request jobs cannot use it. Gap: whoever can merge to `main` in the backend repository can deploy, and the bootstrap CloudFormation role is administrator by default.
4. **Secret exposure.** No value is in code, templates or parameters; secrets are created empty, encrypted at rest, and the execution role can read only the two it injects. Gap: no rotation, and the backend must never log them.
5. **Supply chain.** The image is built from the backend's Dockerfile on the deployer's machine; the toolchain is pinned by lock file. Gap: no image scanning or signing, base images are not pinned by digest here, and the dev toolchain has known moderate advisories.

## Security notes

- No secrets, account ids, domains or email addresses in the source; the examples use `example.com` and a documentation account id (`123456789012`) in tests.
- HTTP without a certificate is a development mode. The stack output and this README say so.
- Input validation exists where this repository takes input: every context parameter is parsed and rejected if malformed, in particular `githubRepo` and `githubBranch`, which can never carry `*` or `?` into a trust policy.
- `cdk.context.json`, `.env*` and key files are git-ignored.

## Findings

Surprises, each with the evidence I collected. Nothing was observed against a real AWS account.

**1. A CDK secret "without a value" is created with a generated password.** I wanted two empty secrets. `new secretsmanager.Secret(this, 'X', { description })` synthesizes to `"Properties": { "Description": "...", "GenerateSecretString": {} }`, and an empty `GenerateSecretString` means the documented defaults: "32 characters with upper-case letters, lower-case letters, punctuation and numbers" (`secret.d.ts`). `ANTHROPIC_API_KEY` would have held a random string, and the backend would have sent it to the model API, received a 401 and fallen back to rule-based insights, which looks like "AI is off" and not "the key is wrong". Fix: `addPropertyDeletionOverride('GenerateSecretString')` on the L1 resource, a test that fails if `GenerateSecretString` or `SecretString` is present, and a mutation that proves it. Related and unverified here (no account): ECS reads secrets when a task starts, so injecting an empty secret is expected to keep the task from starting; hence opt-in injection (ADR 0005).

**2. `Topic({ enforceSSL: true })` can leave CloudWatch unable to publish, and cdk-nag does not notice.** cdk-nag flagged my alarm topic (SNS3). `enforceSSL` plus a KMS key made it green. Printing the synthesized topic policy while writing the test showed one statement: a Deny for `aws:SecureTransport = false`, and no Allow. A topic policy replaces SNS's built-in default policy, and `cloudwatch.SnsAction.bind()` in 2.279.0 only returns the topic ARN and adds no permission, so the four alarms could not have notified anyone (expected from how SNS policies work; not reproduced). Fix: an explicit `sns:Publish` Allow for `cloudwatch.amazonaws.com` limited by `aws:SourceAccount` and `aws:SourceArn`, a KMS key policy statement (alarms cannot use `alias/aws/sns`), a test ("the policy is not a bare Deny") and a mutation. The commit before `fix: let CloudWatch alarms publish to the TLS-only alarm topic` contains the bug. A linter confirms that a control exists, not that the system still works with it.

**3. A `LogGroup` without `retention` is kept 731 days, not forever.** My first mutation run, which removes the retention line, was "caught" only by a test whose name did not mention retention, and "every log group has a retention value" stayed green. Synthesizing a bare `new logs.LogGroup()` gives `"RetentionInDays": 731`: CDK writes its default into the template, so "has a value" proves nothing. The test now asserts the value (30 days or less for every log group).

**4. cdk-nag 3.1.0 is a rewrite on CDK policy validation.** The cdk-nag 2 idioms (`Aspects.of(app).add(...)`, `NagSuppressions`) are gone. Checks register with `Validations.of(app).addPlugins(...)`, exceptions are `Validations.of(construct).acknowledge(...)`, and findings fail synthesis with a report in `validation-report.json`, which the tests parse to count findings. The unqualified rule id in its README examples works but is stored as `Annotation::<rule>`; the CLI prints `AwsSolutions::<rule>`, which is what I use. `acknowledge()` accepts a whole stack, which silences a rule for everything below it, so `lib/nag.ts` wraps it to forbid that.

**5. TypeScript 7 is outside ts-jest's range, and the toolchain did not need it.** `npm view typescript` gives 7.1.2 as latest; `ts-jest@29.4.15` declares `typescript: >=4.3 <7`. The official `cdk init` template for this CDK version already uses `@swc/jest` and `tsx`, with `tsc` only as the type check (about half a second here). I did the same. The cost: jest does not type-check tests, so `npm run build` includes `test/` and is its own CI step.

## Built with AI

I drafted this repository with Claude Code (an AI coding agent from Anthropic) in one session, from a written brief and a fixed backend interface. What was verified by running, on this machine: the strict type-check, all 105 tests, synthesis of both stacks with and without the real backend directory, the cdk-nag results in nine configurations, the 15 mutation checks, a clean `git clone` plus every command in "Run it", and the Mermaid syntax. What was not verified: any deployment, any AWS runtime behavior (the empty-secret behavior in ECS, alarm delivery, the read-only filesystem on Fargate, the load-balancer health transition), a Docker build of the real backend for ARM64, the sizing under load, the GitHub Actions workflow (never run), and how the diagrams render on GitHub.

Two real misses it made, both caught by checking its own output rather than by a failing build: the alarm topic policy with no Allow (Finding 2, everything was green), and a retention test that passed for the wrong reason (Finding 3). A third was the stack's first environment setting: it pinned the deploying account, which would have made the CDK look up availability zones and required a lookup role the deploy role does not have; leaving the account out fixed it and a test now guards it.

The code is not yet read line by line by the owner.

## Limitations and what I would do next

Known limitations of what is here:

- Not deployed, so every statement about AWS behavior is from documentation or reasoning, and the first real deploy may need adjustments. The most likely places: the empty-secret and injection order, the read-only root filesystem with a `/tmp` volume (`-c readOnlyRootFilesystem=false` is the escape hatch), and the ARM64 image build.
- CPU and memory are an informed guess for a Spring Boot service with `MaxRAMPercentage=75`, not a measurement.
- One task, so a task failure is a short outage and every deployment resets the data. One NAT gateway, so an AZ failure removes outbound access for tasks in the other AZ.
- No container-level health check, and no alarm for "zero healthy targets".
- The OIDC role's real power is whatever the bootstrap CloudFormation role allows (administrator by default). The deploy template lives in this repository's workflow as a comment but can only work from the backend repository.
- Only the AwsSolutions rule pack is applied, and Finding 2 shows what that pack does not see.
- `npm audit` reports 18 moderate advisories in the dev toolchain.

What I would add for production:

- **AWS WAF** on the ALB: AWS managed rule groups plus a rate-based rule, which also protects the model API spend. The backend's in-process rate limit is per task and per instance, not a quota.
- **A persistent store, DynamoDB for example**, for devices and readings, so tasks become interchangeable. Then raise `maxTasks`, drop the single-task default, and use rolling deployments without losing data.
- **Multi-region**: a second stack in another region with Route 53 health-checked failover or latency routing, DynamoDB global tables, ECR replication, and a certificate per region. Worth it only once state is external.
- **SLOs**: an availability objective from the ALB 5xx ratio and a latency objective from the p99 target response time, with burn-rate alarms in place of the static thresholds used here, plus a dashboard.
- Smaller items: one NAT gateway per AZ; a container health check and a zero-healthy-hosts alarm; ECR scan on push and a lifecycle rule for old images; ALB access logs on; a customer-managed key for logs; `cdk bootstrap --cloudformation-execution-policies` with a narrowed policy; blue/green deployments; CloudTrail, GuardDuty and an AWS Budget as an account baseline; Route 53 and ACM in the stack.

## Versions

Looked up from the npm registry on 2026-12-22 and recorded in `package-lock.json`.

| Component | Version | Note |
|---|---|---|
| aws-cdk (CLI) | 2.1151.0 | pinned exactly; run through `npx`, never installed globally |
| aws-cdk-lib | 2.279.0 | |
| constructs | 10.8.1 | |
| cdk-nag | 3.1.0 | AwsSolutions pack; requires aws-cdk-lib 2.257 or newer |
| typescript | 7.1.2 | `tsc` as type check only |
| jest, @swc/jest, @swc/core | 30.5.2, 0.2.39, 1.16.32 | ts-jest does not support TypeScript 7 |
| tsx | 4.23.16 | runs `bin/app.ts` |
| @types/node | 26.6.12 | |
| Node, npm used | 26.3.0, 11.16.0 | `engines` allows Node 22 or newer, which I have not tried |
| GitHub Actions | checkout v7, setup-node v7, configure-aws-credentials v6, setup-qemu-action v4 | tags confirmed to exist through the public GitHub API on 2026-12-22 |

## License

MIT. See [LICENSE](LICENSE).
