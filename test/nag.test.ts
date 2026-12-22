import * as path from 'node:path';
import * as fs from 'node:fs';
import { App, Stack, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Construct } from 'constructs';
import { MIN_REASON_LENGTH, NAG_BASELINE_ENV, acknowledge } from '../lib/nag';
import { FleetPulseStack } from '../lib/fleet-pulse-stack';
import { GithubOidcStack } from '../lib/github-oidc-stack';
import { TEST_CERT_ARN, TEST_ENV, mainConfig, oidcConfig } from './helpers';
import type { FleetPulseConfig, GithubOidcConfig } from '../lib/config';

type Json = Record<string, any>;

/** The configurations whose union covers every conditional branch of both stacks. */
const MAIN_MATRIX: ReadonlyArray<readonly [string, Partial<FleetPulseConfig>]> = [
  ['default', {}],
  ['with certificate', { certificateArn: TEST_CERT_ARN }],
  ['with ALB access logs', { enableAlbAccessLogs: true }],
  ['with secrets injected and a model name', { injectSecrets: new Set(['anthropic', 'ingest']), insightModel: 'example-model-id' }],
  ['public subnets', { networkMode: 'public' }],
  ['scaled out with alarm mail', { maxTasks: 3, alarmEmail: 'ops@example.com' }],
];
const OIDC_MATRIX: ReadonlyArray<readonly [string, Partial<GithubOidcConfig>]> = [
  ['default', {}],
  ['creating the provider', { createOidcProvider: true }],
];

interface Run {
  readonly acknowledgments: Array<{ path: string; id: string; reason: string }>;
  readonly violations: Array<{ rule: string; path: string }>;
  readonly threw: boolean;
}

/** Synthesizes both stacks with the AwsSolutions pack and returns what it found and what was acknowledged. */
function run(main: Partial<FleetPulseConfig>, oidc: Partial<GithubOidcConfig>, ignoreAcknowledgments = false): Run {
  const previous = process.env[NAG_BASELINE_ENV];
  if (ignoreAcknowledgments) process.env[NAG_BASELINE_ENV] = '1';
  else delete process.env[NAG_BASELINE_ENV];
  try {
    const app = new App();
    new FleetPulseStack(app, 'FleetPulse', { env: TEST_ENV, config: mainConfig(main) });
    new GithubOidcStack(app, 'FleetPulseGithubOidc', { env: TEST_ENV, config: oidcConfig(oidc) });
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));

    const acknowledgments: Run['acknowledgments'] = [];
    for (const construct of app.node.findAll()) {
      for (const entry of construct.node.metadata) {
        if (entry.type !== Validations.ACKNOWLEDGED_RULES_METADATA_KEY) continue;
        for (const [id, reason] of Object.entries(entry.data as Json)) {
          if (id.startsWith('AwsSolutions::')) acknowledgments.push({ path: construct.node.path, id: id.slice('AwsSolutions::'.length), reason: String(reason) });
        }
      }
    }

    let threw = false;
    const silence = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const silenceLog = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const silenceWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const silenceStderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const silenceStdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      app.synth();
    } catch {
      threw = true;
    } finally {
      silence.mockRestore();
      silenceLog.mockRestore();
      silenceWarn.mockRestore();
      silenceStderr.mockRestore();
      silenceStdout.mockRestore();
    }

    const report = JSON.parse(fs.readFileSync(path.join(app.outdir, 'validation-report.json'), 'utf8')) as Json;
    const violations: Run['violations'] = [];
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

/** True when an acknowledgment of `ack` on `ackPath` covers the finding (rule, path). */
const covers = (ack: { id: string; path: string }, finding: { rule: string; path: string }): boolean => {
  const sameRule = finding.rule === ack.id || (!ack.id.includes('[') && finding.rule.startsWith(`${ack.id}[`));
  const underPath = finding.path === ack.path || finding.path.startsWith(`${ack.path}/`);
  return sameRule && underPath;
};

describe.each(MAIN_MATRIX)('cdk-nag AwsSolutions, main stack: %s', (_name, overrides) => {
  it('reports no finding that lacks an acknowledgment with a reason', () => {
    const result = run(overrides, {});
    expect(result.violations).toEqual([]);
    expect(result.threw).toBe(false);
  });

  it('acknowledges only findings that really occur (no stale suppressions) and every acknowledgment has a reason', () => {
    const withAcks = run(overrides, {});
    const baseline = run(overrides, {}, true);
    // Acknowledgments are skipped in baseline mode, so these are the raw findings.
    expect(baseline.threw).toBe(baseline.violations.length > 0);
    for (const ack of withAcks.acknowledgments) {
      expect(ack.reason.length).toBeGreaterThanOrEqual(MIN_REASON_LENGTH);
      expect(baseline.violations.some((finding) => covers(ack, finding))).toBe(true);
    }
    for (const finding of baseline.violations) {
      expect(withAcks.acknowledgments.some((ack) => covers(ack, finding))).toBe(true);
    }
  });
});

describe.each(OIDC_MATRIX)('cdk-nag AwsSolutions, OIDC stack: %s', (_name, overrides) => {
  it('reports no findings and needs no acknowledgments at all', () => {
    const result = run({}, overrides);
    expect(result.violations.filter((v) => v.path.startsWith('FleetPulseGithubOidc'))).toEqual([]);
    expect(result.acknowledgments.filter((a) => a.path.startsWith('FleetPulseGithubOidc'))).toEqual([]);
  });
});

describe('acknowledge() guard rails', () => {
  const longReason = 'x'.repeat(MIN_REASON_LENGTH);
  const resource = (): Construct => new Construct(new Stack(new App(), 'S'), 'Resource');

  it('refuses stack-level and app-level (blanket) acknowledgments', () => {
    const app = new App();
    const stack = new Stack(app, 'S');
    expect(() => acknowledge(stack, 'AwsSolutions-IAM5', longReason)).toThrow(/blanket/);
    expect(() => acknowledge(app, 'AwsSolutions-IAM5', longReason)).toThrow(/blanket/);
  });

  it('refuses a missing or short reason', () => {
    expect(() => acknowledge(resource(), 'AwsSolutions-IAM5', '')).toThrow(/at least/);
    expect(() => acknowledge(resource(), 'AwsSolutions-IAM5', 'not needed')).toThrow(/at least/);
  });

  it('refuses ids that are not explicit AwsSolutions rules', () => {
    expect(() => acknowledge(resource(), 'IAM5', longReason)).toThrow(/explicit/);
    expect(() => acknowledge(resource(), 'AwsSolutions-*', longReason)).toThrow(/explicit/);
    expect(() => acknowledge(resource(), 'NIST.800.53.R5-IAMNoInlinePolicy', longReason)).toThrow(/explicit/);
  });

  it('records a valid acknowledgment as metadata on that construct only', () => {
    const target = resource();
    acknowledge(target, 'AwsSolutions-IAM5[Resource::*]', longReason);
    const recorded = target.node.metadata.filter((m) => m.type === Validations.ACKNOWLEDGED_RULES_METADATA_KEY);
    expect(recorded).toHaveLength(1);
    expect(Object.keys(recorded[0]?.data as Json)).toEqual(['AwsSolutions::AwsSolutions-IAM5[Resource::*]']);
  });
});
