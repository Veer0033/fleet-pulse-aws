import * as path from 'node:path';
import type { Node } from 'constructs';

/** Absolute path of this repository (lib/ is one level below the root). */
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export type NetworkMode = 'private-nat' | 'public';
export type CpuArchitecture = 'arm64' | 'x86_64';
export type InjectableSecret = 'anthropic' | 'ingest';

/** Everything the main stack needs, already parsed and validated. */
export interface FleetPulseConfig {
  /** Absolute path of the directory that holds the backend Dockerfile. */
  readonly backendDir: string;
  /** Free-form label used for the Environment tag only. */
  readonly environmentName: string;
  /** Where the Fargate tasks run. See docs/adr/0002-network-nat-vs-public-subnets.md. */
  readonly networkMode: NetworkMode;
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly minTasks: number;
  readonly maxTasks: number;
  readonly cpuArchitecture: CpuArchitecture;
  /** ACM certificate ARN. When absent the ALB serves plain HTTP (dev only). */
  readonly certificateArn: string | undefined;
  readonly enableAlbAccessLogs: boolean;
  /** Read-only root filesystem with a writable /tmp, and all Linux capabilities dropped. */
  readonly readOnlyRootFilesystem: boolean;
  /** Receives alarm mail when set. Never hard-code an address in source. */
  readonly alarmEmail: string | undefined;
  /** Value for FLEET_PULSE_INSIGHT_MODEL. Unset means "use the backend default". */
  readonly insightModel: string | undefined;
  /** Secrets that the task definition injects as environment variables. */
  readonly injectSecrets: ReadonlySet<InjectableSecret>;
}

export interface GithubOidcConfig {
  /** `owner/name`. Must not contain wildcards. */
  readonly githubRepo: string;
  /** Exact branch name. Must not contain wildcards. */
  readonly githubBranch: string;
  /** Create the account-wide GitHub OIDC provider. Only one may exist per account. */
  readonly createOidcProvider: boolean;
  /** Existing provider ARN; default is derived from the account id. */
  readonly oidcProviderArn: string | undefined;
  /** CDK bootstrap qualifier, `hnb659fds` unless bootstrapped with --qualifier. */
  readonly bootstrapQualifier: string;
}

/**
 * Fargate only accepts specific cpu/memory pairs.
 * https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-cpu-memory-error.html
 */
const FARGATE_MEMORY_MIB: Readonly<Record<number, readonly number[]>> = {
  256: [512, 1024, 2048],
  512: [1024, 2048, 3072, 4096],
  1024: [2048, 3072, 4096, 5120, 6144, 7168, 8192],
  2048: [4096, 5120, 6144, 7168, 8192, 9216, 10240, 11264, 12288, 13312, 14336, 15360, 16384],
};

export const DEFAULT_CONFIG: FleetPulseConfig = {
  backendDir: path.resolve(PROJECT_ROOT, '../fleet-pulse-api'),
  environmentName: 'dev',
  networkMode: 'private-nat',
  cpu: 512,
  memoryMiB: 1024,
  minTasks: 1,
  maxTasks: 1,
  cpuArchitecture: 'arm64',
  certificateArn: undefined,
  enableAlbAccessLogs: false,
  readOnlyRootFilesystem: true,
  alarmEmail: undefined,
  insightModel: undefined,
  injectSecrets: new Set<InjectableSecret>(),
};

export const DEFAULT_OIDC_CONFIG: GithubOidcConfig = {
  githubRepo: 'Veer0033/fleet-pulse-api',
  githubBranch: 'main',
  createOidcProvider: false,
  oidcProviderArn: undefined,
  bootstrapQualifier: 'hnb659fds',
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Validates the cpu/memory pair against the Fargate table. */
export function assertFargateSize(cpu: number, memoryMiB: number): void {
  const allowed = FARGATE_MEMORY_MIB[cpu];
  if (!allowed) {
    throw new ConfigError(
      `cpu=${cpu} is not a supported Fargate size here; use one of ${Object.keys(FARGATE_MEMORY_MIB).join(', ')}`,
    );
  }
  if (!allowed.includes(memoryMiB)) {
    throw new ConfigError(
      `memoryMiB=${memoryMiB} is not valid with cpu=${cpu}; Fargate allows ${allowed.join(', ')}`,
    );
  }
}

const ACM_ARN = /^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f-]{36}$/;
const OIDC_PROVIDER_ARN = /^arn:aws[a-z-]*:iam::\d{12}:oidc-provider\/[A-Za-z0-9.\/-]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// GitHub owner and repo names: letters, digits, dot, dash, underscore. No wildcards, no slashes.
const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/;
// Branch names may contain slashes; reject anything IAM treats as a pattern (*, ?).
const BRANCH = /^[A-Za-z0-9_.\/-]+$/;
const QUALIFIER = /^[A-Za-z0-9]{3,10}$/;

function str(node: Node, key: string): string | undefined {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new ConfigError(`context "${key}" must be a string`);
  return value;
}

function bool(node: Node, key: string, fallback: boolean): boolean {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new ConfigError(`context "${key}" must be true or false, got ${JSON.stringify(value)}`);
}

function int(node: Node, key: string, fallback: number): number {
  const value: unknown = node.tryGetContext(key);
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) {
    throw new ConfigError(`context "${key}" must be an integer, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

function oneOf<T extends string>(node: Node, key: string, allowed: readonly T[], fallback: T): T {
  const value = str(node, key);
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(`context "${key}" must be one of ${allowed.join(', ')}, got "${value}"`);
  }
  return value as T;
}

/** Reads and validates the main stack's context parameters (cdk.json or `-c key=value`). */
export function loadFleetPulseConfig(node: Node): FleetPulseConfig {
  const d = DEFAULT_CONFIG;
  const backendDirRaw = str(node, 'backendDir');
  const certificateArn = str(node, 'certificateArn');
  if (certificateArn !== undefined && !ACM_ARN.test(certificateArn)) {
    throw new ConfigError(
      'context "certificateArn" must be an ACM certificate ARN (arn:aws:acm:<region>:<account>:certificate/<uuid>)',
    );
  }
  const alarmEmail = str(node, 'alarmEmail');
  if (alarmEmail !== undefined && !EMAIL.test(alarmEmail)) {
    throw new ConfigError('context "alarmEmail" is not a valid email address');
  }
  const injectSecrets = new Set<InjectableSecret>();
  const requested = (str(node, 'injectSecrets') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of requested) {
    if (item !== 'anthropic' && item !== 'ingest') {
      throw new ConfigError(`context "injectSecrets" accepts "anthropic" and "ingest", got "${item}"`);
    }
    injectSecrets.add(item);
  }

  const config: FleetPulseConfig = {
    backendDir: path.resolve(PROJECT_ROOT, backendDirRaw ?? '../fleet-pulse-api'),
    environmentName: str(node, 'environmentName') ?? d.environmentName,
    networkMode: oneOf(node, 'networkMode', ['private-nat', 'public'], d.networkMode),
    cpu: int(node, 'cpu', d.cpu),
    memoryMiB: int(node, 'memoryMiB', d.memoryMiB),
    minTasks: int(node, 'minTasks', d.minTasks),
    maxTasks: int(node, 'maxTasks', d.maxTasks),
    cpuArchitecture: oneOf(node, 'cpuArchitecture', ['arm64', 'x86_64'], d.cpuArchitecture),
    certificateArn,
    enableAlbAccessLogs: bool(node, 'enableAlbAccessLogs', d.enableAlbAccessLogs),
    readOnlyRootFilesystem: bool(node, 'readOnlyRootFilesystem', d.readOnlyRootFilesystem),
    alarmEmail,
    insightModel: str(node, 'insightModel'),
    injectSecrets,
  };
  assertFargateSize(config.cpu, config.memoryMiB);
  if (config.minTasks < 1) throw new ConfigError('context "minTasks" must be at least 1');
  if (config.maxTasks < config.minTasks) throw new ConfigError('context "maxTasks" must be >= "minTasks"');
  return config;
}

/** Reads and validates the OIDC stack's context parameters. */
export function loadGithubOidcConfig(node: Node): GithubOidcConfig {
  const d = DEFAULT_OIDC_CONFIG;
  const githubRepo = str(node, 'githubRepo') ?? d.githubRepo;
  const [owner, name, ...rest] = githubRepo.split('/');
  if (!owner || !name || rest.length > 0 || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(name)) {
    throw new ConfigError(`context "githubRepo" must be "owner/name" without wildcards, got "${githubRepo}"`);
  }
  const githubBranch = str(node, 'githubBranch') ?? d.githubBranch;
  if (!BRANCH.test(githubBranch)) {
    throw new ConfigError(
      `context "githubBranch" must be one exact branch name without wildcards, got "${githubBranch}"`,
    );
  }
  const oidcProviderArn = str(node, 'oidcProviderArn');
  if (oidcProviderArn !== undefined && !OIDC_PROVIDER_ARN.test(oidcProviderArn)) {
    throw new ConfigError('context "oidcProviderArn" must be an IAM OIDC provider ARN');
  }
  const createOidcProvider = bool(node, 'createOidcProvider', d.createOidcProvider);
  if (createOidcProvider && oidcProviderArn !== undefined) {
    throw new ConfigError('set either "createOidcProvider=true" or "oidcProviderArn", not both');
  }
  const bootstrapQualifier = str(node, 'bootstrapQualifier') ?? d.bootstrapQualifier;
  if (!QUALIFIER.test(bootstrapQualifier)) {
    throw new ConfigError('context "bootstrapQualifier" must be 3 to 10 letters or digits');
  }
  return { githubRepo, githubBranch, createOidcProvider, oidcProviderArn, bootstrapQualifier };
}
