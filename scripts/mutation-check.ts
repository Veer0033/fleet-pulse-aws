/**
 * Failing-first evidence, repeatable: for each mutation below, break one security-relevant line
 * of the infrastructure code, run the jest suite, and require that at least one test whose name
 * matches `expectFailure` fails. The source file is always restored afterwards.
 *
 *   npm run mutation-check
 *
 * Exit code 0 means every mutation was caught. A "SURVIVED" line means a test is missing.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..');

interface Mutation {
  readonly name: string;
  readonly file: string;
  readonly search: string;
  readonly replace: string;
  /** At least one failing test must match this. */
  readonly expectFailure: RegExp;
}

const STACK = 'lib/fleet-pulse-stack.ts';
const OIDC = 'lib/github-oidc-stack.ts';

const MUTATIONS: readonly Mutation[] = [
  {
    name: 'service log group loses its explicit retention (CDK then silently keeps logs 731 days)',
    file: STACK,
    search: '      retention: logs.RetentionDays.ONE_MONTH,\n',
    replace: '',
    expectFailure: /30 days/,
  },
  {
    name: 'OIDC trust uses StringLike instead of StringEquals',
    file: OIDC,
    search: '        StringEquals: {',
    replace: '        StringLike: {',
    expectFailure: /exact-match conditions|wildcard anywhere in the trust/,
  },
  {
    name: 'OIDC trust accepts every branch of the repository',
    file: OIDC,
    search: 'refs/heads/${config.githubBranch}`;',
    replace: 'refs/heads/*`;',
    expectFailure: /wildcard anywhere in the trust|exact-match conditions/,
  },
  {
    name: 'OIDC permission policy gains a wildcard resource',
    file: OIDC,
    search: "resources: [this.bootstrapRoleArn(config, 'deploy-role')],",
    replace: "resources: ['*'],",
    expectFailure: /no wildcard in the permission policy|exact ARN/,
  },
  {
    name: 'secrets are generated again instead of created empty',
    file: STACK,
    search: "    (secret.node.defaultChild as secretsmanager.CfnSecret).addPropertyDeletionOverride('GenerateSecretString');\n",
    replace: '',
    expectFailure: /without a value/,
  },
  {
    name: 'task role receives s3:* on everything',
    file: STACK,
    search: '    const taskDefinition = new ecs.FargateTaskDefinition(',
    replace:
      "    taskRole.addToPolicy(new iam.PolicyStatement({ actions: ['s3:*'], resources: ['*'] }));\n    const taskDefinition = new ecs.FargateTaskDefinition(",
    expectFailure: /task role that trusts only ECS tasks/,
  },
  {
    name: 'HTTPS listener loses its TLS policy (falls back to the AWS default)',
    file: STACK,
    search: '        sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,\n',
    replace: '',
    expectFailure: /modern TLS policy/,
  },
  {
    name: 'target group health check points at / instead of /health',
    file: STACK,
    search: '        path: HEALTH_PATH,',
    replace: "        path: '/',",
    expectFailure: /health-checks GET \/health/,
  },
  {
    name: 'deployment circuit breaker stops rolling back',
    file: STACK,
    search: 'circuitBreaker: { enable: true, rollback: true },',
    replace: 'circuitBreaker: { enable: true, rollback: false },',
    expectFailure: /rolls back automatically/,
  },
  {
    name: 'tasks get public IPs even behind the NAT gateway',
    file: STACK,
    search: 'assignPublicIp: !natMode,',
    replace: 'assignPublicIp: true,',
    expectFailure: /keeps the tasks off public IPs/,
  },
  {
    name: 'container root filesystem becomes writable',
    file: STACK,
    search: '      readonlyRootFilesystem: config.readOnlyRootFilesystem,\n',
    replace: '',
    expectFailure: /read-only root filesystem/,
  },
  {
    name: 'forwarded-headers switch removed (the backend would rate-limit the ALB, not clients)',
    file: STACK,
    search: "        SERVER_FORWARD_HEADERS_STRATEGY: 'native',\n",
    replace: '',
    expectFailure: /forwarded-headers switch/,
  },
  {
    name: 'alarm topic accepts non-TLS publishers',
    file: STACK,
    search: '      masterKey: alarmKey,\n      enforceSSL: true,\n',
    replace: '      masterKey: alarmKey,\n',
    expectFailure: /refuses non-TLS publishers|cdk-nag AwsSolutions/,
  },
  {
    name: 'alarm topic policy loses the Allow for CloudWatch (alarms would fire into the void)',
    file: STACK,
    search: "        actions: ['sns:Publish'],\n",
    replace: "        actions: ['sns:GetTopicAttributes'],\n",
    expectFailure: /not a bare Deny/,
  },
  {
    name: 'VPC flow log removed (cdk-nag VPC7 returns)',
    file: STACK,
    search: "    this.vpc.addFlowLog('RejectedTraffic', {",
    replace: "    void flowLogGroup;\n    if (Math.random() > 2) this.vpc.addFlowLog('RejectedTraffic', {",
    expectFailure: /flow log|cdk-nag AwsSolutions/,
  },
];

interface JestResult {
  readonly passed: number;
  readonly failed: string[];
  readonly total: number;
}

function runJest(): JestResult {
  const result = spawnSync('npx', ['jest', '--json', '--silent'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const start = result.stdout.indexOf('{');
  if (start < 0) throw new Error(`jest printed no JSON:\n${result.stderr}`);
  const json = JSON.parse(result.stdout.slice(start)) as {
    numPassedTests: number;
    numTotalTests: number;
    testResults: Array<{ message?: string; assertionResults: Array<{ status: string; fullName: string }> }>;
  };
  const failed = json.testResults.flatMap((suite) => suite.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName));
  // A suite that cannot even compile counts as one failure with its message.
  for (const suite of json.testResults) {
    if (suite.assertionResults.length === 0 && suite.message) failed.push(suite.message.split('\n')[0] ?? 'suite failed to run');
  }
  return { passed: json.numPassedTests, failed, total: json.numTotalTests };
}

function main(): void {
  const baseline = runJest();
  console.log(`baseline: ${baseline.passed}/${baseline.total} tests pass, ${baseline.failed.length} fail`);
  if (baseline.failed.length > 0) {
    console.error('The suite must be green before mutating. Failing:\n  ' + baseline.failed.join('\n  '));
    process.exit(2);
  }

  const originals = new Map<string, string>();
  const restore = (): void => {
    for (const [file, content] of originals) fs.writeFileSync(path.join(ROOT, file), content);
  };
  process.on('SIGINT', () => {
    restore();
    process.exit(130);
  });

  let survivors = 0;
  try {
    for (const mutation of MUTATIONS) {
      const abs = path.join(ROOT, mutation.file);
      const original = originals.get(mutation.file) ?? fs.readFileSync(abs, 'utf8');
      originals.set(mutation.file, original);
      const occurrences = original.split(mutation.search).length - 1;
      if (occurrences !== 1) {
        throw new Error(`"${mutation.name}": expected exactly one occurrence of the search text, found ${occurrences}`);
      }
      fs.writeFileSync(abs, original.replace(mutation.search, () => mutation.replace));
      const result = runJest();
      fs.writeFileSync(abs, original);
      const caught = result.failed.filter((name) => mutation.expectFailure.test(name));
      if (caught.length > 0) {
        console.log(`CAUGHT   ${mutation.name}\n         ${result.failed.length} test(s) failed, e.g. "${caught[0]}"`);
      } else {
        survivors += 1;
        console.log(`SURVIVED ${mutation.name}\n         ${result.failed.length} test(s) failed, none matching ${mutation.expectFailure}`);
      }
    }
  } finally {
    restore();
  }

  const after = runJest();
  console.log(`restored: ${after.passed}/${after.total} tests pass`);
  console.log(`${MUTATIONS.length - survivors}/${MUTATIONS.length} mutations caught`);
  process.exit(survivors === 0 && after.failed.length === 0 ? 0 : 1);
}

main();
