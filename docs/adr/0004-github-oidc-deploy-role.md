# 0004. GitHub Actions deploys through OIDC into a role that can only assume the CDK bootstrap roles

Status: accepted. The role has not been assumed by any workflow yet.

## Context

A deploy from CI needs AWS permissions. Storing an access key in GitHub secrets creates a long-lived
credential that can leak and that nobody rotates. GitHub issues each job a short-lived signed token
(OIDC); AWS can exchange it for temporary credentials if a role trusts it.

## Decision

`GithubOidcStack` creates one role with:

- Trust: `sts:AssumeRoleWithWebIdentity` from the GitHub provider, with `StringEquals` on
  `token.actions.githubusercontent.com:aud = sts.amazonaws.com` and
  `...:sub = repo:Veer0033/fleet-pulse-api:ref:refs/heads/main`. `StringEquals`, never `StringLike`, so a
  `*` could never act as a wildcard, and the context parameters reject `*` and `?` before they reach the
  policy. Pull-request jobs have a different `sub` and cannot assume the role, on purpose. A job that sets
  `environment:` also gets a different `sub`; the deploy job must not use one.
- Permissions: two statements, both `sts:AssumeRole` on exact ARNs of roles that `cdk bootstrap` creates:
  `cdk-<qualifier>-deploy-role-<account>-<region>` (runs CloudFormation operations) and
  `cdk-<qualifier>-file-publishing-role-...` / `cdk-<qualifier>-image-publishing-role-...` (upload the
  image asset to the bootstrap repository). The lookup role is omitted: this app does no context lookups.
  The role itself can do nothing else; the policy contains no `*`.
- Session length one hour. No access keys or IAM users anywhere.
- The provider is a parameter. An account can hold one provider for `token.actions.githubusercontent.com`
  and most accounts that already use GitHub Actions have it, so the default references it by ARN
  (`-c createOidcProvider=true` creates it with the native `AWS::IAM::OIDCProvider` resource, no Lambda).

## Alternatives considered

- A hand-written least-privilege policy for ECS, EC2, ELB, IAM, Secrets Manager, SNS and the rest.
  Rejected: CDK creates roles and passes them to services, which in practice requires near-administrator
  IAM rights, and the list would drift with every construct change. The bootstrap pattern keeps the pipeline
  role tiny and moves the real policy to one reviewable place.
- Trusting the whole repository (`repo:owner/name:*`). Rejected: any branch or pull request could deploy.

## Consequences

- The real blast radius is the bootstrap CloudFormation execution role, which is `AdministratorAccess` by
  default. Anyone who can push to `main` in the backend repository can therefore deploy anything in that
  account. Mitigations that are outside this repository: branch protection with required review on `main`,
  and `cdk bootstrap --cloudformation-execution-policies <a narrower policy>` once the resource list is
  stable. A dedicated, empty account for the demo limits the damage further.
- The workflow lives in the backend repository (the role trusts that repository), not in this one. The
  commented template in `.github/workflows/ci.yml` shows the shape. To deploy from this repository instead,
  deploy the stack with `-c githubRepo=Veer0033/fleet-pulse-aws`.
- The role ARNs contain the region, so the OIDC stack must be deployed to the same account and region as
  the main stack.
