import { Arn, CfnOutput, Duration, Stack, StackProps, Tags } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { GithubOidcConfig } from './config';

export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
export const GITHUB_OIDC_AUDIENCE = 'sts.amazonaws.com';

export interface GithubOidcStackProps extends StackProps {
  readonly config: GithubOidcConfig;
}

/**
 * Lets one GitHub repository and one branch deploy with CDK through short-lived OIDC
 * credentials. No access keys exist anywhere in this design.
 */
export class GithubOidcStack extends Stack {
  public readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: GithubOidcStackProps) {
    super(scope, id, {
      description: 'GitHub Actions OIDC deploy role for Fleet Pulse (portfolio reference; not deployed by the author).',
      ...props,
    });
    const { config } = props;

    Tags.of(this).add('Project', 'fleet-pulse');
    Tags.of(this).add('Component', 'github-oidc');
    Tags.of(this).add('ManagedBy', 'aws-cdk');
    Tags.of(this).add('Repository', 'Veer0033/fleet-pulse-aws');

    // An account can hold only one provider for this URL. Most accounts that use GitHub Actions
    // already have it, so creating it is opt-in and the default is to reference it by ARN.
    let providerArn: string;
    if (config.createOidcProvider) {
      providerArn = new iam.OidcProviderNative(this, 'GithubProvider', {
        url: `https://${GITHUB_OIDC_HOST}`,
        clientIds: [GITHUB_OIDC_AUDIENCE],
      }).oidcProviderArn;
    } else {
      providerArn =
        config.oidcProviderArn ??
        Arn.format({ service: 'iam', region: '', resource: 'oidc-provider', resourceName: GITHUB_OIDC_HOST }, this);
    }

    // Trust policy: exact match on audience and subject. The subject pins repository AND branch.
    // StringEquals (not StringLike) so that a `*` in a value could never act as a wildcard.
    const subject = `repo:${config.githubRepo}:ref:refs/heads/${config.githubBranch}`;
    this.deployRole = new iam.Role(this, 'DeployRole', {
      description: `Assumed by GitHub Actions in ${config.githubRepo} on ${config.githubBranch} to run cdk deploy.`,
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(providerArn, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: GITHUB_OIDC_AUDIENCE,
          [`${GITHUB_OIDC_HOST}:sub`]: subject,
        },
      }),
      inlinePolicies: {
        AssumeCdkBootstrapRoles: new iam.PolicyDocument({
          statements: [
            // The CDK CLI does its work through the roles that `cdk bootstrap` creates. This role
            // may only hand over to those roles, by exact ARN: it holds no service permissions itself.
            new iam.PolicyStatement({
              sid: 'AssumeCdkDeployRole',
              effect: iam.Effect.ALLOW,
              actions: ['sts:AssumeRole'],
              resources: [this.bootstrapRoleArn(config, 'deploy-role')],
            }),
            // Docker image and file assets are uploaded through two narrower roles that can only
            // write to the bootstrap bucket and the bootstrap container repository.
            new iam.PolicyStatement({
              sid: 'AssumeCdkAssetPublishingRoles',
              effect: iam.Effect.ALLOW,
              actions: ['sts:AssumeRole'],
              resources: [
                this.bootstrapRoleArn(config, 'file-publishing-role'),
                this.bootstrapRoleArn(config, 'image-publishing-role'),
              ],
            }),
          ],
        }),
      },
    });

    new CfnOutput(this, 'DeployRoleArn', {
      value: this.deployRole.roleArn,
      description: `Set this as the role-to-assume in the ${config.githubRepo} workflow.`,
    });
    new CfnOutput(this, 'TrustedSubject', {
      value: subject,
      description: 'The only OIDC subject claim the role accepts.',
    });
  }

  /** ARN of a role created by `cdk bootstrap`: cdk-<qualifier>-<kind>-<account>-<region>. */
  private bootstrapRoleArn(config: GithubOidcConfig, kind: string): string {
    return Arn.format(
      {
        service: 'iam',
        region: '',
        resource: 'role',
        resourceName: `cdk-${config.bootstrapQualifier}-${kind}-${this.account}-${this.region}`,
      },
      this,
    );
  }
}
