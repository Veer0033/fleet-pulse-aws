# 0001. ECS Fargate behind an ALB, image built from a CDK Docker asset

Status: accepted. Not yet deployed to an account by the author.

## Context

The Fleet Pulse backend is one container (port 8080, `GET /health`) that keeps its data in memory. It
calls an external model API, so it needs outbound HTTPS. The deliverable is infrastructure as code that a
reviewer can read, test and synthesize without AWS credentials.

## Decision

- Compute: one ECS service on Fargate, fronted by an internet-facing Application Load Balancer.
- Image: `ecs.ContainerImage.fromAsset(backendDir)`. The directory is a context parameter
  (`-c backendDir=...`, default `../fleet-pulse-api`), so this repository never contains backend code.
  `cdk synth` only stages the directory; Docker is needed at deploy time, not for tests.
- Tooling: AWS CDK v2 in TypeScript (strict), tested with `aws-cdk-lib/assertions`, checked with cdk-nag.
- Task architecture: ARM64 by default (`-c cpuArchitecture=x86_64` switches back). Graviton Fargate is
  cheaper per vCPU-hour; the cost is that the image must be built for `linux/arm64`, which needs QEMU on an
  x86 CI runner (the commented deploy template includes it).

## Alternatives considered

- App Runner: less to operate, but the VPC, security-group egress, deployment circuit breaker and alarms
  are the parts this repository is meant to show, and App Runner hides most of them.
- Lambda: a poor fit for a JVM-style service that holds state in memory and answers a `/health` probe.
- EC2 or ECS on EC2: patching and capacity become my job for no benefit at one task.
- A separate ECR repository plus a build pipeline: more moving parts. The CDK asset reuses the
  repository that `cdk bootstrap` creates and ties the image tag to the content hash of the directory.

## Consequences

- Deploying needs Docker on the machine that runs `cdk deploy`, and the backend checkout beside this one.
- Old image assets accumulate in the bootstrap repository; `cdk gc` can remove unused ones and a lifecycle rule there is a production task.
- Container-level health checks are not defined: they need `curl` or `wget` inside the image, which the
  fixed backend interface does not promise. The ALB health check on `/health` is what replaces bad tasks.
  (The current backend Dockerfile, read on 2026-12-22, does ship busybox `wget` and a Docker `HEALTHCHECK`,
  which ECS ignores. A task-level health check using it is a small follow-up.)
- The container runs with a read-only root filesystem, a writable `/tmp` volume and all Linux capabilities
  dropped, mirroring how the backend's own `docker-compose.yml` runs the image (`read_only`, `tmpfs: /tmp`,
  `cap_drop: ALL`). That has not been exercised on Fargate; `-c readOnlyRootFilesystem=false` turns the
  read-only part off if a task cannot start or cannot write. Capabilities stay dropped either way.
- The backend rate-limits per client address, taken from the socket peer. Behind the ALB that would be the
  load balancer for every request, so the container gets `SERVER_FORWARD_HEADERS_STRATEGY=native` (its own
  ADR 0005 asks for this): the address then comes from `X-Forwarded-For`, trusted only from private peers.
