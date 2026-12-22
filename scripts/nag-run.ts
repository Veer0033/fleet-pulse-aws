import * as fs from 'node:fs';
import * as path from 'node:path';
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { FleetPulseConfig, GithubOidcConfig } from '../lib/config';
import { FleetPulseStack } from '../lib/fleet-pulse-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';
import { NAG_BASELINE_ENV } from '../lib/nag';
import { TEST_CERT_ARN, TEST_ENV, mainConfig, oidcConfig } from '../test/helpers';

type Json = Record<string, any>;

/** The configurations whose union covers every conditional branch of both stacks. */
export const MAIN_MATRIX: ReadonlyArray<readonly [string, Partial<FleetPulseConfig>]> = [
  ['default', {}],
  ['with certificate', { certificateArn: TEST_CERT_ARN }],
  ['with ALB access logs', { enableAlbAccessLogs: true }],
  ['with secrets injected and a model name', { injectSecrets: new Set(['anthropic', 'ingest']), insightModel: 'example-model-id' }],
  ['public subnets', { networkMode: 'public' }],
  ['writable root filesystem', { readOnlyRootFilesystem: false }],
  ['scaled out with alarm mail', { maxTasks: 3, alarmEmail: 'ops@example.com' }],
];

export const OIDC_MATRIX: ReadonlyArray<readonly [string, Partial<GithubOidcConfig>]> = [
  ['default', {}],
  ['creating the provider', { createOidcProvider: true }],
];

export interface NagRun {
  readonly acknowledgments: Array<{ path: string; id: string; reason: string }>;
  readonly violations: Array<{ rule: string; path: string }>;
  readonly threw: boolean;
}

/** Runs `fn` with stdout and stderr muted: a failing validation prints a long report. */
function muted<T>(fn: () => T): T {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    return fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

/**
 * Synthesizes both stacks with the AwsSolutions pack and returns what it found and what was
 * acknowledged. With `ignoreAcknowledgments` every acknowledgment is skipped, which yields the raw findings.
 */
export function nagRun(main: Partial<FleetPulseConfig>, oidc: Partial<GithubOidcConfig>, ignoreAcknowledgments = false): NagRun {
  const previous = process.env[NAG_BASELINE_ENV];
  if (ignoreAcknowledgments) process.env[NAG_BASELINE_ENV] = '1';
  else delete process.env[NAG_BASELINE_ENV];
  try {
    const app = new App();
    new FleetPulseStack(app, 'FleetPulse', { env: TEST_ENV, config: mainConfig(main) });
    new GithubOidcStack(app, 'FleetPulseGithubOidc', { env: TEST_ENV, config: oidcConfig(oidc) });
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));

    const acknowledgments: NagRun['acknowledgments'] = [];
    for (const construct of app.node.findAll()) {
      for (const entry of construct.node.metadata) {
        if (entry.type !== Validations.ACKNOWLEDGED_RULES_METADATA_KEY) continue;
        for (const [id, reason] of Object.entries(entry.data as Json)) {
          if (id.startsWith('AwsSolutions::')) {
            acknowledgments.push({ path: construct.node.path, id: id.slice('AwsSolutions::'.length), reason: String(reason) });
          }
        }
      }
    }

    let threw = false;
    try {
      muted(() => app.synth());
    } catch {
      threw = true;
    }

    const report = JSON.parse(fs.readFileSync(path.join(app.outdir, 'validation-report.json'), 'utf8')) as Json;
    const violations: NagRun['violations'] = [];
    for (const plugin of report.pluginReports as Json[]) {
      for (const violation of plugin.violations as Json[]) {
        for (const construct of violation.violatingConstructs as Json[]) {
          violations.push({ rule: String(violation.ruleName), path: String(construct.constructPath) });
        }
      }
    }
    return { acknowledgments, violations, threw };
  } finally {
    if (previous === undefined) delete process.env[NAG_BASELINE_ENV];
    else process.env[NAG_BASELINE_ENV] = previous;
  }
}

/** True when an acknowledgment of `ack` on `ack.path` covers the finding (rule, path). */
export const covers = (ack: { id: string; path: string }, finding: { rule: string; path: string }): boolean => {
  const sameRule = finding.rule === ack.id || (!ack.id.includes('[') && finding.rule.startsWith(`${ack.id}[`));
  const underPath = finding.path === ack.path || finding.path.startsWith(`${ack.path}/`);
  return sameRule && underPath;
};
