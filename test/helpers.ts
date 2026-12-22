import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import {
  DEFAULT_CONFIG,
  DEFAULT_OIDC_CONFIG,
  type FleetPulseConfig,
  type GithubOidcConfig,
} from '../lib/config';
import { FleetPulseStack } from '../lib/fleet-pulse-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';

/** A directory with only a Dockerfile: enough for synthesis, never built. */
export const STUB_BACKEND_DIR = path.resolve(__dirname, 'fixtures/backend-stub');

export const TEST_ENV = { account: '123456789012', region: 'eu-central-1' };
export const TEST_CERT_ARN =
  'arn:aws:acm:eu-central-1:123456789012:certificate/11111111-2222-3333-4444-555555555555';

export function mainConfig(overrides: Partial<FleetPulseConfig> = {}): FleetPulseConfig {
  return { ...DEFAULT_CONFIG, backendDir: STUB_BACKEND_DIR, ...overrides };
}

export function oidcConfig(overrides: Partial<GithubOidcConfig> = {}): GithubOidcConfig {
  return { ...DEFAULT_OIDC_CONFIG, ...overrides };
}

export interface Built<S extends Stack> {
  readonly app: App;
  readonly stack: S;
  readonly template: Template;
}

export function buildMain(overrides: Partial<FleetPulseConfig> = {}): Built<FleetPulseStack> {
  const app = new App();
  const stack = new FleetPulseStack(app, 'FleetPulse', { env: TEST_ENV, config: mainConfig(overrides) });
  return { app, stack, template: Template.fromStack(stack) };
}

export function buildOidc(overrides: Partial<GithubOidcConfig> = {}): Built<GithubOidcStack> {
  const app = new App();
  const stack = new GithubOidcStack(app, 'FleetPulseGithubOidc', { env: TEST_ENV, config: oidcConfig(overrides) });
  return { app, stack, template: Template.fromStack(stack) };
}

/** Every statement of every AWS::IAM::Policy in the template, with the policy's logical id. */
export function policyStatements(template: Template): Array<{ policy: string; statement: Record<string, unknown> }> {
  const out: Array<{ policy: string; statement: Record<string, unknown> }> = [];
  for (const [policy, resource] of Object.entries(template.findResources('AWS::IAM::Policy'))) {
    const doc = (resource.Properties as { PolicyDocument: { Statement: Array<Record<string, unknown>> } }).PolicyDocument;
    for (const statement of doc.Statement) out.push({ policy, statement });
  }
  return out;
}

/** Normalises a string-or-array IAM field to an array. */
export function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}
