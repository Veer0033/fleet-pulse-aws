/**
 * Prints, for every configuration the tests cover, how many raw cdk-nag AwsSolutions findings the
 * stacks produce today, how many are acknowledged (with a written reason), and how many are left.
 *
 *   npm run nag-summary
 */
import { MAIN_MATRIX, OIDC_MATRIX, nagRun, covers } from './nag-run';

const rows: Array<[string, number, number, number]> = [];
const reasons = new Map<string, string>();
const rawUnion = new Set<string>();
const ackUnion = new Set<string>();

/** Each run builds both stacks; `stackId` limits the row to the stack the configuration is about. */
function record(name: string, stackId: string, main: Parameters<typeof nagRun>[0], oidc: Parameters<typeof nagRun>[1]): void {
  const inStack = (path: string): boolean => path === stackId || path.startsWith(`${stackId}/`);
  const run = (ignoreAcknowledgments: boolean): ReturnType<typeof nagRun> => {
    const result = nagRun(main, oidc, ignoreAcknowledgments);
    return {
      ...result,
      violations: result.violations.filter((v) => inStack(v.path)),
      acknowledgments: result.acknowledgments.filter((a) => inStack(a.path)),
    };
  };
  const withAcks = run(false);
  const raw = run(true);
  for (const finding of raw.violations) rawUnion.add(`${finding.rule} @ ${finding.path}`);
  for (const ack of withAcks.acknowledgments) {
    const covered = raw.violations.filter((f) => covers(ack, f));
    for (const finding of covered) ackUnion.add(`${finding.rule} @ ${finding.path}`);
    reasons.set(`${ack.id} @ ${ack.path}`, ack.reason);
  }
  rows.push([name, raw.violations.length, raw.violations.filter((f) => withAcks.acknowledgments.some((a) => covers(a, f))).length, withAcks.violations.length]);
}

for (const [name, overrides] of MAIN_MATRIX) record(`main stack: ${name}`, 'FleetPulse', overrides, {});
for (const [name, overrides] of OIDC_MATRIX) record(`oidc stack: ${name}`, 'FleetPulseGithubOidc', {}, overrides);

const width = Math.max(...rows.map(([name]) => name.length));
console.log(`${'configuration'.padEnd(width)}  raw  acknowledged  unacknowledged`);
for (const [name, raw, acked, left] of rows) {
  console.log(`${name.padEnd(width)}  ${String(raw).padStart(3)}  ${String(acked).padStart(12)}  ${String(left).padStart(14)}`);
}
console.log(`\ndistinct findings across all configurations: ${rawUnion.size} raw, ${ackUnion.size} acknowledged, ${rawUnion.size - ackUnion.size} unacknowledged`);
console.log(`distinct acknowledgments (rule on construct): ${reasons.size}\n`);
for (const [key, reason] of [...reasons].sort()) console.log(`- ${key}\n    ${reason}`);
process.exit(rawUnion.size === ackUnion.size ? 0 : 1);
