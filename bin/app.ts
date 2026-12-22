#!/usr/bin/env node
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { loadFleetPulseConfig, loadGithubOidcConfig } from '../lib/config';
import { FleetPulseStack } from '../lib/fleet-pulse-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';

const app = new App();

// Account comes from the CLI's credentials when there are any. Region falls back to a placeholder so
// that `cdk synth` works offline; a real deploy always has CDK_DEFAULT_REGION from the AWS profile.
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
};

new FleetPulseStack(app, 'FleetPulse', { env, config: loadFleetPulseConfig(app.node) });
new GithubOidcStack(app, 'FleetPulseGithubOidc', { env, config: loadGithubOidcConfig(app.node) });

// Fails synthesis on any finding that is not acknowledged with a written reason (lib/nag.ts).
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
