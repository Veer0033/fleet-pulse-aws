import { Match } from 'aws-cdk-lib/assertions';
import { asArray, buildOidc, policyStatements } from './helpers';

type Json = Record<string, any>;

const PROVIDER_HOST = 'token.actions.githubusercontent.com';

/** The single role of the stack: its properties and logical id. */
function theRole(template: ReturnType<typeof buildOidc>['template']): { id: string; properties: Json } {
  const roles = template.findResources('AWS::IAM::Role');
  const entries = Object.entries(roles);
  expect(entries).toHaveLength(1);
  const [id, resource] = entries[0] as [string, Json];
  return { id, properties: resource.Properties as Json };
}

describe('GithubOidcStack, default configuration', () => {
  const { template } = buildOidc();

  it('trusts web identities from the GitHub OIDC provider and nothing else', () => {
    const { properties } = theRole(template);
    const statements = properties.AssumeRolePolicyDocument.Statement as Json[];
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ Effect: 'Allow', Action: 'sts:AssumeRoleWithWebIdentity' });
    expect(Object.keys(statements[0]?.Principal)).toEqual(['Federated']);
  });

  it('pins audience, repository AND branch with exact-match conditions', () => {
    const { properties } = theRole(template);
    const [statement] = properties.AssumeRolePolicyDocument.Statement as Json[];
    expect(statement?.Condition).toEqual({
      StringEquals: {
        [`${PROVIDER_HOST}:aud`]: 'sts.amazonaws.com',
        [`${PROVIDER_HOST}:sub`]: 'repo:Veer0033/fleet-pulse-api:ref:refs/heads/main',
      },
    });
  });

  it('has no wildcard anywhere in the trust policy and never uses a pattern-matching operator', () => {
    const { properties } = theRole(template);
    const trust = JSON.stringify(properties.AssumeRolePolicyDocument);
    expect(trust).not.toContain('*');
    expect(trust).not.toContain('?');
    expect(trust).not.toMatch(/StringLike|ForAnyValue|ForAllValues|IfExists/);
  });

  it('references the existing provider by ARN instead of creating a second one', () => {
    template.resourceCountIs('AWS::IAM::OIDCProvider', 0);
    const { properties } = theRole(template);
    const federated = JSON.stringify(properties.AssumeRolePolicyDocument.Statement[0].Principal.Federated);
    expect(federated).toContain(`oidc-provider/${PROVIDER_HOST}`);
  });

  it('can only assume the three CDK bootstrap roles it needs, by exact ARN', () => {
    const statements = policyStatements(template);
    expect(statements).toHaveLength(0); // inline policy on the role, not a separate AWS::IAM::Policy
    const { properties } = theRole(template);
    const policy = (properties.Policies as Json[])[0] as Json;
    expect(policy.PolicyName).toBe('AssumeCdkBootstrapRoles');
    const doc = policy.PolicyDocument.Statement as Json[];
    expect(doc.map((s) => s.Sid)).toEqual(['AssumeCdkDeployRole', 'AssumeCdkAssetPublishingRoles']);
    for (const statement of doc) {
      expect(statement.Effect).toBe('Allow');
      expect(asArray(statement.Action)).toEqual(['sts:AssumeRole']);
    }
    const resources = doc.flatMap((s) => asArray(s.Resource)).map((r) => JSON.stringify(r));
    expect(resources).toHaveLength(3);
    for (const [index, kind] of ['deploy-role', 'file-publishing-role', 'image-publishing-role'].entries()) {
      expect(resources[index]).toContain(`role/cdk-hnb659fds-${kind}-`);
    }
  });

  it('puts no wildcard in the permission policy at all (a "*" would be a finding, not a convenience)', () => {
    const { properties } = theRole(template);
    expect(JSON.stringify(properties.Policies)).not.toContain('*');
    expect(properties.ManagedPolicyArns).toBeUndefined();
  });

  it('limits sessions to one hour', () => {
    template.hasResourceProperties('AWS::IAM::Role', { MaxSessionDuration: 3600 });
  });

  it('creates no long-lived credential: no users, no access keys', () => {
    template.resourceCountIs('AWS::IAM::User', 0);
    template.resourceCountIs('AWS::IAM::AccessKey', 0);
  });

  it('outputs the role ARN and the one subject it accepts', () => {
    template.hasOutput('DeployRoleArn', {});
    template.hasOutput('TrustedSubject', { Value: 'repo:Veer0033/fleet-pulse-api:ref:refs/heads/main' });
  });
});

describe('GithubOidcStack, parameters', () => {
  it('creates the provider only when asked, with the sts audience and no thumbprint to maintain', () => {
    const { template } = buildOidc({ createOidcProvider: true });
    template.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: `https://${PROVIDER_HOST}`,
      ClientIdList: ['sts.amazonaws.com'],
    });
    const provider = Object.values(template.findResources('AWS::IAM::OIDCProvider'))[0] as Json;
    expect(provider.Properties.ThumbprintList).toBeUndefined();
  });

  it('uses a supplied provider ARN verbatim', () => {
    const arn = `arn:aws:iam::123456789012:oidc-provider/${PROVIDER_HOST}`;
    const { template } = buildOidc({ oidcProviderArn: arn });
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: { Statement: [Match.objectLike({ Principal: { Federated: arn } })] },
    });
  });

  it('follows the repository, branch and bootstrap qualifier parameters, still without wildcards', () => {
    const { template } = buildOidc({ githubRepo: 'Veer0033/fleet-pulse-aws', githubBranch: 'release/1.x', bootstrapQualifier: 'fleetpulse' });
    const { properties } = theRole(template);
    const trust = JSON.stringify(properties.AssumeRolePolicyDocument);
    expect(trust).toContain('repo:Veer0033/fleet-pulse-aws:ref:refs/heads/release/1.x');
    expect(trust).not.toContain('fleet-pulse-api');
    expect(trust).not.toContain('*');
    expect(JSON.stringify(properties.Policies)).toContain('role/cdk-fleetpulse-deploy-role-');
  });
});
