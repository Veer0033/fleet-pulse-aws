import { App, Stack, Validations } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';

/** An acknowledgment must say why in at least this many characters. "N/A" is not a reason. */
export const MIN_REASON_LENGTH = 60;

/**
 * When set to "1" every acknowledgment is skipped, so a synth shows the raw cdk-nag findings.
 * It only ever makes the checks stricter. It exists so that tests and docs can prove that each
 * acknowledgment below is still needed (see test/nag.test.ts and README "cdk-nag").
 */
export const NAG_BASELINE_ENV = 'FLEET_PULSE_NAG_BASELINE';

/** Name under which the AwsSolutions pack registers with CDK policy validation. */
export const NAG_PLUGIN_NAME = 'AwsSolutions';

const RULE_ID = /^AwsSolutions-[A-Z]+[0-9]+(\[[^\]]+\])?$/;

/**
 * Acknowledges (suppresses) one cdk-nag finding on one construct, with a written reason.
 *
 * Deliberately stricter than the raw API: no stack- or app-level acknowledgments (those silence
 * every resource, present and future), the rule id must be explicit, and the reason must be a real
 * sentence. Prefer the granular form `AwsSolutions-IAM5[Resource::*]` for rules that offer it.
 */
export function acknowledge(construct: IConstruct, ruleId: string, reason: string): void {
  if (!RULE_ID.test(ruleId)) {
    throw new Error(`"${ruleId}" is not an explicit AwsSolutions rule id such as AwsSolutions-IAM5[Resource::*]`);
  }
  if (Stack.isStack(construct) || App.isApp(construct)) {
    throw new Error(`Refusing a blanket acknowledgment of ${ruleId} on ${construct.node.path || 'the app'}; acknowledge on the resource`);
  }
  if (reason.trim().length < MIN_REASON_LENGTH) {
    throw new Error(`The reason for acknowledging ${ruleId} must be at least ${MIN_REASON_LENGTH} characters`);
  }
  if (process.env[NAG_BASELINE_ENV] === '1') return;
  // The CLI prints findings as 'AwsSolutions::<rule>'; that plugin-qualified form is what to acknowledge.
  Validations.of(construct).acknowledge({ id: `${NAG_PLUGIN_NAME}::${ruleId}`, reason });
}
