import { App } from 'aws-cdk-lib';
import {
  ConfigError,
  DEFAULT_CONFIG,
  DEFAULT_OIDC_CONFIG,
  assertFargateSize,
  loadFleetPulseConfig,
  loadGithubOidcConfig,
} from '../lib/config';
import { TEST_CERT_ARN } from './helpers';

const withContext = (context: Record<string, unknown>) => new App({ context }).node;

describe('main stack context parameters', () => {
  it('uses the documented defaults when nothing is supplied', () => {
    const config = loadFleetPulseConfig(withContext({}));
    expect(config.backendDir).toMatch(/fleet-pulse-api$/);
    expect(config).toMatchObject({
      networkMode: 'private-nat',
      cpu: 512,
      memoryMiB: 1024,
      minTasks: 1,
      maxTasks: 1,
      cpuArchitecture: 'arm64',
      enableAlbAccessLogs: false,
      readOnlyRootFilesystem: true,
      certificateArn: undefined,
    });
    expect(config.injectSecrets.size).toBe(0);
  });

  it('parses the string values that `cdk -c key=value` produces', () => {
    const config = loadFleetPulseConfig(
      withContext({
        backendDir: 'test/fixtures/backend-stub',
        enableAlbAccessLogs: 'true',
        readOnlyRootFilesystem: 'false',
        cpu: '1024',
        memoryMiB: '2048',
        maxTasks: '3',
        injectSecrets: 'anthropic, ingest',
        certificateArn: TEST_CERT_ARN,
        alarmEmail: 'ops@example.com',
      }),
    );
    expect(config.backendDir).toMatch(/test\/fixtures\/backend-stub$/);
    expect(config.enableAlbAccessLogs).toBe(true);
    expect(config.readOnlyRootFilesystem).toBe(false);
    expect([config.cpu, config.memoryMiB, config.maxTasks]).toEqual([1024, 2048, 3]);
    expect([...config.injectSecrets].sort()).toEqual(['anthropic', 'ingest']);
  });

  it.each([
    [{ cpu: 512, memoryMiB: 512 }, /memoryMiB=512 is not valid with cpu=512/],
    [{ cpu: 300 }, /cpu=300 is not a supported Fargate size/],
    [{ certificateArn: 'not-an-arn' }, /certificateArn/],
    [{ networkMode: 'nat' }, /networkMode/],
    [{ enableAlbAccessLogs: 'maybe' }, /true or false/],
    [{ minTasks: 0 }, /minTasks/],
    [{ minTasks: 3, maxTasks: 2 }, /maxTasks/],
    [{ injectSecrets: 'anthropic,everything' }, /injectSecrets/],
    [{ alarmEmail: 'nope' }, /alarmEmail/],
  ])('rejects invalid input %j', (context, message) => {
    expect(() => loadFleetPulseConfig(withContext(context))).toThrow(message);
    expect(() => loadFleetPulseConfig(withContext(context))).toThrow(ConfigError);
  });

  it('accepts every Fargate pair in the table and rejects the neighbours', () => {
    expect(() => assertFargateSize(256, 512)).not.toThrow();
    expect(() => assertFargateSize(2048, 16384)).not.toThrow();
    expect(() => assertFargateSize(256, 4096)).toThrow(ConfigError);
  });

  it('keeps the exported default in step with the loader', () => {
    const { backendDir, ...loaded } = loadFleetPulseConfig(withContext({}));
    const { backendDir: defaultDir, ...defaults } = DEFAULT_CONFIG;
    expect(loaded).toEqual(defaults);
    expect(backendDir).toBe(defaultDir);
  });
});

describe('OIDC stack context parameters', () => {
  it('defaults to the backend repository on main, existing provider, default bootstrap qualifier', () => {
    expect(loadGithubOidcConfig(withContext({}))).toEqual(DEFAULT_OIDC_CONFIG);
    expect(DEFAULT_OIDC_CONFIG).toMatchObject({
      githubRepo: 'Veer0033/fleet-pulse-api',
      githubBranch: 'main',
      createOidcProvider: false,
    });
  });

  it.each([
    ['githubRepo', 'Veer0033/*'],
    ['githubRepo', '*/fleet-pulse-api'],
    ['githubRepo', 'Veer0033'],
    ['githubRepo', 'Veer0033/fleet-pulse-api/extra'],
    ['githubRepo', 'Veer0033/fleet?pulse'],
    ['githubBranch', '*'],
    ['githubBranch', 'release/*'],
    ['githubBranch', 'main?'],
    ['bootstrapQualifier', 'a'],
    ['oidcProviderArn', 'arn:aws:iam::123456789012:role/not-a-provider'],
  ])('rejects %s=%s: wildcards and malformed values never reach a trust policy', (key, value) => {
    expect(() => loadGithubOidcConfig(withContext({ [key]: value }))).toThrow(ConfigError);
  });

  it('refuses to create a provider and import one at the same time', () => {
    expect(() =>
      loadGithubOidcConfig(
        withContext({
          createOidcProvider: 'true',
          oidcProviderArn: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
        }),
      ),
    ).toThrow(/not both/);
  });
});
