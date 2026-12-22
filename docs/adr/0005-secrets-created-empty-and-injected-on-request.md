# 0005. Secrets are created empty, and injected into the task only when asked

Status: accepted.

## Context

The backend reads `ANTHROPIC_API_KEY` and `FLEET_PULSE_INGEST_TOKEN`, both optional: without a key it
answers with its rule-based insight, without a token the ingest endpoint stays disabled. Secret values
must never appear in source, in the synthesized template, in CloudFormation parameters or in state.

## Decision

- Two Secrets Manager secrets are created with no value. The CDK `Secret` construct generates a random
  password when it is given no value, so the code deletes `GenerateSecretString` from the underlying
  resource (the README section "Findings" has the evidence and a test keeps it that way).
- The operator sets each value after deploy with `aws secretsmanager put-secret-value`.
- The task definition does not reference a secret until `-c injectSecrets=anthropic,ingest` names it.
  ECS fetches secrets when a task starts, and a secret that has no value is expected to stop the task from
  starting (per the ECS documentation; not reproduced by the author, who has no account). Making injection
  opt-in lets the first deploy succeed and the service come up on the rule-based fallback.
- The execution role (not the task role) is granted read on exactly the injected secrets. The task role
  has no permissions at all, because the service calls no AWS API.
- No fixed secret names. A deleted secret keeps its name reserved for a recovery window, so a fixed name
  would make teardown followed by redeploy fail. The ARNs are stack outputs.

## Consequences

- Two-step first deploy: deploy, set values, redeploy with `injectSecrets`. Documented in the README.
- Rotation is manual (`put-secret-value`, then `aws ecs update-service --force-new-deployment`), because
  the key belongs to a third party and the token to whatever sends readings. cdk-nag rule SMG4 is
  acknowledged with exactly that reason.
- The value is still visible as an environment variable inside the container to anything running there.
  The backend must never log it.
