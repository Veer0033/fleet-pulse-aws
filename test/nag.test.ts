import { App, Stack, Validations } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { MIN_REASON_LENGTH, acknowledge } from '../lib/nag';
import { MAIN_MATRIX, OIDC_MATRIX, covers, nagRun } from '../scripts/nag-run';

type Json = Record<string, any>;

describe.each(MAIN_MATRIX)('cdk-nag AwsSolutions, main stack: %s', (_name, overrides) => {
  it('reports no finding that lacks an acknowledgment with a reason', () => {
    const result = nagRun(overrides, {});
    expect(result.violations).toEqual([]);
    expect(result.threw).toBe(false);
  });

  it('acknowledges only findings that really occur (no stale suppressions) and every acknowledgment has a reason', () => {
    const withAcks = nagRun(overrides, {});
    const baseline = nagRun(overrides, {}, true);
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
    const result = nagRun({}, overrides);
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
