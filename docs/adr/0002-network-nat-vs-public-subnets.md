# 0002. Private subnets with one NAT gateway by default, public-subnet tasks as an opt-in

Status: accepted.

## Context

The tasks must reach: ECR (image), Secrets Manager (secrets), CloudWatch Logs, and the external model
API. Nothing on the internet should be able to start a connection to a task. The choice is where the
tasks live and how they get out. This is a cost versus security trade-off, so the options are listed with
what each one costs in structure, not in dollars (see the README cost section for how to price them).

| Option | Tasks have public IPs | Egress | Main recurring cost drivers |
|---|---|---|---|
| A. Private subnets + one NAT gateway (default) | no | all outbound through one NAT gateway | NAT gateway hours and data processed, its Elastic IP |
| B. Private subnets + one NAT gateway per AZ | no | per-AZ NAT, survives an AZ failure | A, doubled |
| C. Public subnets, public IP per task (`-c networkMode=public`) | yes | direct to the internet | one public IPv4 address per running task, no NAT |
| D. Private subnets + VPC endpoints only | no | AWS services only | interface endpoints are billed per AZ per hour; the model API still needs internet egress, so a NAT gateway would be needed anyway |

## Decision

Default to A. Offer C for short-lived development stacks. Reject D (cannot reach the model API) and keep B
as a production step.

In both A and C the task security group admits traffic only from the ALB security group on 8080 and
allows outbound only on TCP 443, so inbound exposure is the same. What A adds: tasks have no address
that is routable from the internet at all, so a future security-group mistake does not expose them, and
all egress leaves from one address that can be allow-listed or inspected. What C saves: the NAT gateway.

A free S3 gateway endpoint is added in mode A so that image layer downloads (served from S3) do not pass
through the NAT gateway's data-processing meter.

## Consequences

- One NAT gateway lives in one AZ. If that AZ fails, tasks in the other AZ keep serving inbound requests
  but cannot make new outbound calls (model API, new image pulls, new secret fetches). Acceptable for a
  one-task demo (ADR 0003); use B for anything that matters.
- Flow logs record rejected traffic only (cost). Switch the traffic type to ALL when investigating.
- `restrictDefaultSecurityGroup` makes CDK add one Lambda-backed custom resource to empty the VPC's
  default security group. That is a deliberate security choice, and it is the only Lambda in the stack.
