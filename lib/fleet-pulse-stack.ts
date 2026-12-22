import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps, Tags, Validations } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { FleetPulseConfig } from './config';
import { acknowledge } from './nag';

/** The backend contract (see README): container port, health path. */
export const CONTAINER_PORT = 8080;
export const HEALTH_PATH = '/health';

export interface FleetPulseStackProps extends StackProps {
  readonly config: FleetPulseConfig;
}

/**
 * Hosts the Fleet Pulse backend container: VPC, ECS Fargate service, Application Load
 * Balancer, secrets (created empty), logs, alarms.
 */
export class FleetPulseStack extends Stack {
  public readonly vpc: ec2.Vpc;
  public readonly service: ecs.FargateService;
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  public readonly alarmTopic: sns.Topic;
  public readonly anthropicSecret: secretsmanager.Secret;
  public readonly ingestSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: FleetPulseStackProps) {
    super(scope, id, {
      description: 'Fleet Pulse backend on ECS Fargate behind an ALB (portfolio reference implementation).',
      ...props,
    });
    const { config } = props;

    const dockerfile = path.join(config.backendDir, 'Dockerfile');
    if (!fs.existsSync(dockerfile)) {
      throw new Error(
        `No Dockerfile at ${dockerfile}. Point the "backendDir" context parameter at the fleet-pulse-api checkout ` +
          '(for example: -c backendDir=../fleet-pulse-api).',
      );
    }

    Tags.of(this).add('Project', 'fleet-pulse');
    Tags.of(this).add('Component', 'backend');
    Tags.of(this).add('Environment', config.environmentName);
    Tags.of(this).add('ManagedBy', 'aws-cdk');
    Tags.of(this).add('Repository', 'Veer0033/fleet-pulse-aws');

    const natMode = config.networkMode === 'private-nat';

    // ---- Network ------------------------------------------------------------------------
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.20.0.0/16'),
      maxAzs: 2,
      natGateways: natMode ? 1 : 0,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        ...(natMode ? [{ name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 }] : []),
      ],
    });
    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogs', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Rejected traffic only: that is where a misconfigured security group or a probe shows up,
    // and it keeps log volume (a cost driver) low. Switch to ALL when investigating.
    this.vpc.addFlowLog('RejectedTraffic', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });
    if (natMode) {
      // Free, and keeps ECR layer downloads (served from S3) off the NAT gateway's metered path.
      this.vpc.addGatewayEndpoint('S3', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    }

    // ---- Secrets: created empty on purpose ----------------------------------------------
    this.anthropicSecret = this.createEmptySecret('AnthropicApiKey', 'Value for ANTHROPIC_API_KEY. Set it after deploy; see README.');
    this.ingestSecret = this.createEmptySecret('IngestToken', 'Value for FLEET_PULSE_INGEST_TOKEN. Set it after deploy; see README.');
    acknowledge(
      this.anthropicSecret,
      'AwsSolutions-SMG4',
      'This is a third-party API key issued by the model provider. Secrets Manager has no rotation function for it, ' +
        'so rotation is a manual put-secret-value plus a forced new deployment (documented in the README).',
    );
    acknowledge(
      this.ingestSecret,
      'AwsSolutions-SMG4',
      'This is a shared bearer token that the operator also configures in whatever submits readings. ' +
        'Secrets Manager cannot rotate both ends, so rotation is a manual put-secret-value plus a forced new deployment.',
    );

    // ---- Logs ---------------------------------------------------------------------------
    const logGroup = new logs.LogGroup(this, 'ServiceLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // ---- Task definition ----------------------------------------------------------------
    const platform = config.cpuArchitecture === 'arm64' ? ecrAssets.Platform.LINUX_ARM64 : ecrAssets.Platform.LINUX_AMD64;
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Fleet Pulse container role. Intentionally has no permissions: the service calls no AWS APIs.',
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: config.cpu,
      memoryLimitMiB: config.memoryMiB,
      taskRole,
      runtimePlatform: {
        cpuArchitecture:
          config.cpuArchitecture === 'arm64' ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    const secrets: Record<string, ecs.Secret> = {};
    if (config.injectSecrets.has('anthropic')) secrets.ANTHROPIC_API_KEY = ecs.Secret.fromSecretsManager(this.anthropicSecret);
    if (config.injectSecrets.has('ingest')) secrets.FLEET_PULSE_INGEST_TOKEN = ecs.Secret.fromSecretsManager(this.ingestSecret);
    // The image runs as a non-root user and is designed for a read-only root filesystem with a writable
    // /tmp and no capabilities (its own docker-compose.yml runs it that way). Mirror that on Fargate.
    const linuxParameters = new ecs.LinuxParameters(this, 'LinuxParameters');
    linuxParameters.dropCapabilities(ecs.Capability.ALL);
    const container = taskDefinition.addContainer('app', {
      image: ecs.ContainerImage.fromAsset(config.backendDir, { platform }),
      essential: true,
      portMappings: [{ containerPort: CONTAINER_PORT, protocol: ecs.Protocol.TCP }],
      environment: {
        // The backend rate-limits per client address. Behind a load balancer every request arrives from
        // the ALB, so without this it would see one client and throttle everybody together. With it, the
        // address comes from X-Forwarded-For, trusted only from private (VPC) peers.
        SERVER_FORWARD_HEADERS_STRATEGY: 'native',
        ...(config.insightModel ? { FLEET_PULSE_INSIGHT_MODEL: config.insightModel } : {}),
      },
      secrets,
      stopTimeout: Duration.seconds(30),
      readonlyRootFilesystem: config.readOnlyRootFilesystem,
      linuxParameters,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'fleet-pulse' }),
    });
    if (config.readOnlyRootFilesystem) {
      taskDefinition.addVolume({ name: 'tmp' });
      container.addMountPoints({ containerPath: '/tmp', sourceVolume: 'tmp', readOnly: false });
    }
    acknowledge(
      taskDefinition.obtainExecutionRole(),
      'AwsSolutions-IAM5[Resource::*]',
      'ecr:GetAuthorizationToken does not support resource-level permissions, so its Resource must be "*". ' +
        'Image pull, log writes and secret reads in the same policy are scoped to exact ARNs.',
    );
    acknowledge(
      taskDefinition,
      'AwsSolutions-ECS2',
      'The plain environment variables are SERVER_FORWARD_HEADERS_STRATEGY (a framework switch) and, when set, ' +
        'FLEET_PULSE_INSIGHT_MODEL (a model name). Neither is sensitive. The API key and ingest token are injected ' +
        'from Secrets Manager as ECS secrets, never as environment values.',
    );

    // ---- Security groups ----------------------------------------------------------------
    const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc: this.vpc,
      description: 'Fleet Pulse ALB: internet in on 80/443, out only to the service',
      allowAllOutbound: false,
    });
    albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP from anywhere');
    if (config.certificateArn) {
      albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS from anywhere');
    }
    acknowledge(
      albSecurityGroup,
      'AwsSolutions-EC23',
      'This is the security group of an internet-facing load balancer, so it must accept web traffic from any IPv4 ' +
        'address. It is limited to the listener ports (80, plus 443 with a certificate); the task security group only ' +
        'accepts traffic from this group.',
    );
    const serviceSecurityGroup = new ec2.SecurityGroup(this, 'ServiceSecurityGroup', {
      vpc: this.vpc,
      description: 'Fleet Pulse tasks: in only from the ALB, out only on 443',
      allowAllOutbound: false,
    });
    // ECR, Secrets Manager, CloudWatch Logs and the Anthropic API are all HTTPS.
    serviceSecurityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS to AWS APIs and the model API');

    // ---- ECS service --------------------------------------------------------------------
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc: this.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED, // a cost driver: see README, cost awareness
    });
    this.service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      securityGroups: [serviceSecurityGroup],
      vpcSubnets: { subnetType: natMode ? ec2.SubnetType.PRIVATE_WITH_EGRESS : ec2.SubnetType.PUBLIC },
      assignPublicIp: !natMode,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: Duration.seconds(120),
      enableExecuteCommand: false,
    });
    const scaling = this.service.autoScaleTaskCount({ minCapacity: config.minTasks, maxCapacity: config.maxTasks });
    scaling.scaleOnCpuUtilization('CpuTarget', {
      targetUtilizationPercent: 60,
      scaleOutCooldown: Duration.minutes(1),
      scaleInCooldown: Duration.minutes(5),
    });
    if (config.maxTasks > 1) {
      Validations.of(this).addWarning(
        'fleet-pulse:in-memory-state',
        `maxTasks=${config.maxTasks}: the backend keeps its state in memory, so every task has its own separate data. ` +
          'Clients may see different devices and readings from request to request. See docs/adr/0003-single-task-default.md.',
      );
    }

    // ---- Load balancer ------------------------------------------------------------------
    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: this.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: albSecurityGroup,
      dropInvalidHeaderFields: true,
      idleTimeout: Duration.seconds(60),
    });
    let accessLogBucket: s3.Bucket | undefined;
    if (config.enableAlbAccessLogs) {
      accessLogBucket = new s3.Bucket(this, 'AlbAccessLogs', {
        encryption: s3.BucketEncryption.S3_MANAGED, // ALB log delivery supports SSE-S3 only, not KMS
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        lifecycleRules: [{ expiration: Duration.days(90) }],
        removalPolicy: RemovalPolicy.RETAIN,
      });
      this.loadBalancer.logAccessLogs(accessLogBucket, 'alb');
      acknowledge(
        accessLogBucket,
        'AwsSolutions-S1',
        'This bucket only receives load balancer access logs. Server access logging on a log bucket would add a second ' +
          'log stream about the first one with no one reading it; the bucket is private, TLS-only and expires objects.',
      );
    } else {
      acknowledge(
        this.loadBalancer,
        'AwsSolutions-ELB2',
        'Access logs are opt-in through the enableAlbAccessLogs flag (default off) so a demo stack leaves no retained ' +
          'bucket behind after teardown. Turn the flag on for any shared or long-lived environment.',
      );
    }

    const targetProps: elbv2.AddApplicationTargetsProps = {
      port: CONTAINER_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [this.service],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: HEALTH_PATH,
        healthyHttpCodes: '200',
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    };
    let targetGroup: elbv2.ApplicationTargetGroup;
    if (config.certificateArn) {
      const httpsListener = this.loadBalancer.addListener('Https', {
        port: 443,
        protocol: elbv2.ApplicationProtocol.HTTPS,
        certificates: [elbv2.ListenerCertificate.fromArn(config.certificateArn)],
        sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
        open: false,
      });
      targetGroup = httpsListener.addTargets('Service', targetProps);
      this.loadBalancer.addListener('HttpRedirect', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        open: false,
        defaultAction: elbv2.ListenerAction.redirect({ protocol: 'HTTPS', port: '443', permanent: true }),
      });
    } else {
      // Dev only: no certificate was supplied, so the ALB serves plain HTTP.
      const httpListener = this.loadBalancer.addListener('Http', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        open: false,
      });
      targetGroup = httpListener.addTargets('Service', targetProps);
    }

    // ---- Alarms -------------------------------------------------------------------------
    // CloudWatch alarms cannot publish to a topic encrypted with the AWS managed key alias/aws/sns,
    // so the topic gets its own key and the key policy names CloudWatch.
    const alarmKey = new kms.Key(this, 'AlarmTopicKey', {
      description: 'Encrypts the Fleet Pulse alarm topic; CloudWatch is allowed to use it for alarm notifications.',
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    alarmKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsOfThisAccount',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    this.alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      displayName: 'Fleet Pulse alarms',
      masterKey: alarmKey,
      enforceSSL: true,
    });
    // enforceSSL creates a topic policy, and a topic policy replaces SNS's built-in default one. The
    // alarm action (SnsAction) adds no permission of its own, so without this statement the policy
    // would hold only a Deny and CloudWatch could never publish. See README, Findings.
    this.alarmTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsOfThisAccount',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alarmTopic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:*` },
        },
      }),
    );
    if (config.alarmEmail) {
      this.alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    }
    const alarmAction = new cwActions.SnsAction(this.alarmTopic);
    const alarms: cloudwatch.Alarm[] = [
      new cloudwatch.Alarm(this, 'Target5xxAlarm', {
        alarmDescription: 'The backend itself returned 5xx: at least 5 in a minute, in 3 of the last 5 minutes.',
        metric: targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
          statistic: 'Sum',
          period: Duration.minutes(1),
        }),
        threshold: 5,
        evaluationPeriods: 5,
        datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      new cloudwatch.Alarm(this, 'UnhealthyHostsAlarm', {
        alarmDescription: 'At least one target failed GET /health for 3 consecutive minutes.',
        metric: targetGroup.metrics.unhealthyHostCount({ statistic: 'Maximum', period: Duration.minutes(1) }),
        threshold: 1,
        evaluationPeriods: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      new cloudwatch.Alarm(this, 'HighCpuAlarm', {
        alarmDescription: 'Average task CPU at or above 80% for 15 minutes: scale up or look for a hot loop.',
        metric: this.service.metricCpuUtilization({ statistic: 'Average', period: Duration.minutes(5) }),
        threshold: 80,
        evaluationPeriods: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      new cloudwatch.Alarm(this, 'HighMemoryAlarm', {
        alarmDescription: 'Average task memory at or above 85% for 15 minutes: the heap is close to the container limit.',
        metric: this.service.metricMemoryUtilization({ statistic: 'Average', period: Duration.minutes(5) }),
        threshold: 85,
        evaluationPeriods: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    ];
    for (const alarm of alarms) {
      alarm.addAlarmAction(alarmAction);
      alarm.addOkAction(alarmAction);
    }

    // ---- Outputs ------------------------------------------------------------------------
    const scheme = config.certificateArn ? 'https' : 'http';
    new CfnOutput(this, 'LoadBalancerDnsName', {
      value: this.loadBalancer.loadBalancerDnsName,
      description: config.certificateArn
        ? 'Create a DNS record for the certificate domain that points here.'
        : 'Plain HTTP, dev only: no certificate was supplied.',
    });
    new CfnOutput(this, 'HealthUrl', {
      value: `${scheme}://${this.loadBalancer.loadBalancerDnsName}${HEALTH_PATH}`,
      description: config.certificateArn
        ? 'Reachable by DNS name only after a record matches the certificate; use curl --resolve or the real domain.'
        : 'Should return 200 {"status":"UP"} once the service is healthy.',
    });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'ServiceName', { value: this.service.serviceName });
    new CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    new CfnOutput(this, 'AlarmTopicArn', { value: this.alarmTopic.topicArn });
    new CfnOutput(this, 'AnthropicApiKeySecretArn', {
      value: this.anthropicSecret.secretArn,
      description: 'Set the value with: aws secretsmanager put-secret-value (see README).',
    });
    new CfnOutput(this, 'IngestTokenSecretArn', {
      value: this.ingestSecret.secretArn,
      description: 'Set the value with: aws secretsmanager put-secret-value (see README).',
    });
    if (accessLogBucket) {
      new CfnOutput(this, 'AlbAccessLogBucketName', {
        value: accessLogBucket.bucketName,
        description: 'Retained on stack deletion on purpose; empty and delete it by hand.',
      });
    }
  }

  /**
   * A Secrets Manager secret with no value.
   *
   * The L2 construct generates a random 32-character password when it is not given a value,
   * which would silently put a made-up key into ANTHROPIC_API_KEY. Deleting GenerateSecretString
   * makes CloudFormation create the secret container only. See README, Findings.
   */
  private createEmptySecret(id: string, description: string): secretsmanager.Secret {
    const secret = new secretsmanager.Secret(this, id, { description, removalPolicy: RemovalPolicy.DESTROY });
    (secret.node.defaultChild as secretsmanager.CfnSecret).addPropertyDeletionOverride('GenerateSecretString');
    return secret;
  }
}
