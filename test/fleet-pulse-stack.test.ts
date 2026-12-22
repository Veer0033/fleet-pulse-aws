import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { FleetPulseStack } from '../lib/fleet-pulse-stack';
import {
  TEST_CERT_ARN,
  TEST_ENV,
  asArray,
  buildMain,
  mainConfig,
  policyStatements,
  type Built,
} from './helpers';

type Json = Record<string, any>;

/** Logical ids of the resources of one type. */
const idsOf = (template: Template, type: string): string[] => Object.keys(template.findResources(type));

/** The statements of every policy attached to the role with this logical id. */
function statementsAttachedTo(template: Template, roleLogicalId: string): Json[] {
  const out: Json[] = [];
  for (const policy of Object.values(template.findResources('AWS::IAM::Policy'))) {
    const roles: Json[] = (policy.Properties as Json).Roles ?? [];
    if (roles.some((r) => r.Ref === roleLogicalId)) out.push(...(policy.Properties as Json).PolicyDocument.Statement);
  }
  return out;
}

/** The logical id behind a `{ "Fn::GetAtt": [id, "Arn"] }` reference. */
const getAttTarget = (ref: Json): string => (ref['Fn::GetAtt'] as string[])[0] as string;

describe('FleetPulseStack, default configuration (private subnets, plain HTTP, nothing injected)', () => {
  let built: Built<FleetPulseStack>;
  let template: Template;
  beforeAll(() => {
    built = buildMain();
    template = built.template;
  });

  describe('network', () => {
    it('spans two availability zones with one public and one private subnet in each', () => {
      const subnets = Object.values(template.findResources('AWS::EC2::Subnet')).map((s) => s.Properties as Json);
      expect(subnets).toHaveLength(4);
      expect(new Set(subnets.map((s) => JSON.stringify(s.AvailabilityZone))).size).toBe(2);
    });

    it('uses one NAT gateway and keeps the tasks off public IPs', () => {
      template.resourceCountIs('AWS::EC2::NatGateway', 1);
      template.hasResourceProperties('AWS::ECS::Service', {
        NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'DISABLED' } },
      });
    });

    it('never auto-assigns public IPs to instances launched in any subnet', () => {
      for (const subnet of Object.values(template.findResources('AWS::EC2::Subnet'))) {
        expect((subnet.Properties as Json).MapPublicIpOnLaunch).toBe(false);
      }
    });

    it('records rejected traffic in a flow log whose log group has a retention period', () => {
      template.hasResourceProperties('AWS::EC2::FlowLog', {
        ResourceType: 'VPC',
        TrafficType: 'REJECT',
        LogDestinationType: 'cloud-watch-logs',
      });
      template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 14 });
    });

    it('adds the free S3 gateway endpoint so image layers do not cross the NAT gateway', () => {
      template.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Gateway' });
    });
  });

  describe('container and task definition', () => {
    it('is a Fargate task sized 0.5 vCPU / 1 GiB on ARM64 Linux', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        RequiresCompatibilities: ['FARGATE'],
        NetworkMode: 'awsvpc',
        Cpu: '512',
        Memory: '1024',
        RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      });
    });

    it('exposes only container port 8080, as the backend contract says', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: [Match.objectLike({ Name: 'app', Essential: true, PortMappings: [{ ContainerPort: 8080, Protocol: 'tcp' }] })],
      });
    });

    it('stages the backendDir directory as a linux/arm64 image asset', () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(built.app.outdir, 'FleetPulse.assets.json'), 'utf8')) as Json;
      const images = Object.values(manifest.dockerImages as Json);
      expect(images).toHaveLength(1);
      expect(images[0].source.platform).toBe('linux/arm64');
      const staged = path.join(built.app.outdir, images[0].source.directory as string, 'Dockerfile');
      expect(fs.readFileSync(staged, 'utf8')).toContain('EXPOSE 8080');
    });

    it('sets no API key, no token and no model unless asked to, only the forwarded-headers switch', () => {
      const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
      const [container] = (taskDef?.Properties as Json).ContainerDefinitions as Json[];
      expect(container?.Environment).toEqual([{ Name: 'SERVER_FORWARD_HEADERS_STRATEGY', Value: 'native' }]);
      expect(container?.Secrets).toBeUndefined();
    });

    it('runs the container with a read-only root filesystem, a writable /tmp volume and no Linux capabilities', () => {
      const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
      const properties = taskDef?.Properties as Json;
      const [container] = properties.ContainerDefinitions as Json[];
      expect(container?.ReadonlyRootFilesystem).toBe(true);
      expect(container?.LinuxParameters).toEqual({ Capabilities: { Drop: ['ALL'] } });
      expect(container?.MountPoints).toEqual([{ ContainerPath: '/tmp', SourceVolume: 'tmp', ReadOnly: false }]);
      expect(properties.Volumes).toEqual([{ Name: 'tmp' }]);
      expect(container?.Privileged).toBeUndefined();
    });

    it('sends container logs to a log group that keeps them for 30 days', () => {
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: [
          Match.objectLike({
            LogConfiguration: { LogDriver: 'awslogs', Options: Match.objectLike({ 'awslogs-stream-prefix': 'fleet-pulse' }) },
          }),
        ],
      });
      template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
    });

    it('keeps every log group to 30 days or less (omitting retention silently means 731 days in CDK)', () => {
      const groups = Object.values(template.findResources('AWS::Logs::LogGroup'));
      expect(groups.length).toBeGreaterThanOrEqual(2);
      for (const group of groups) {
        expect((group.Properties as Json).RetentionInDays).toBeGreaterThan(0);
        expect((group.Properties as Json).RetentionInDays).toBeLessThanOrEqual(30);
      }
    });
  });

  describe('service', () => {
    it('rolls back automatically when a deployment cannot reach steady state', () => {
      template.hasResourceProperties('AWS::ECS::Service', {
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
          MinimumHealthyPercent: 100,
          MaximumPercent: 200,
        },
      });
    });

    it('waits for the JVM-sized startup before counting health checks and disables ECS Exec', () => {
      template.hasResourceProperties('AWS::ECS::Service', {
        HealthCheckGracePeriodSeconds: 120,
        EnableExecuteCommand: false,
        LaunchType: 'FARGATE',
      });
    });

    it('is capped at one task by default because state lives in memory', () => {
      template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
        MinCapacity: 1,
        MaxCapacity: 1,
        ServiceNamespace: 'ecs',
      });
      expect(Annotations.fromStack(built.stack).findWarning('*', Match.stringLikeRegexp('separate data'))).toHaveLength(0);
    });
  });

  describe('load balancer', () => {
    it('is internet-facing and drops malformed headers', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
        Scheme: 'internet-facing',
        Type: 'application',
        LoadBalancerAttributes: Match.arrayWith([{ Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' }]),
      });
    });

    it('serves HTTP on port 80 only, and has no HTTPS listener, when no certificate is supplied (dev only)', () => {
      const listeners = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::Listener')).map((l) => l.Properties as Json);
      expect(listeners).toHaveLength(1);
      expect(listeners[0]).toMatchObject({ Port: 80, Protocol: 'HTTP' });
      expect(listeners[0]?.DefaultActions[0].Type).toBe('forward');
      expect(listeners[0]?.Certificates).toBeUndefined();
    });

    it('health-checks GET /health expecting 200 on the container port', () => {
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        Port: 8080,
        Protocol: 'HTTP',
        TargetType: 'ip',
        HealthCheckPath: '/health',
        Matcher: { HttpCode: '200' },
        HealthCheckIntervalSeconds: 15,
        HealthCheckTimeoutSeconds: 5,
        HealthyThresholdCount: 2,
        UnhealthyThresholdCount: 3,
      });
    });

    it('writes no access logs unless the flag is on', () => {
      template.resourceCountIs('AWS::S3::Bucket', 0);
      const [alb] = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'));
      const keys = ((alb?.Properties as Json).LoadBalancerAttributes as Json[]).map((a) => a.Key);
      expect(keys).not.toContain('access_logs.s3.enabled');
    });
  });

  describe('network access between the pieces', () => {
    it('lets the internet reach the load balancer on port 80 only', () => {
      const [alb] = Object.values(template.findResources('AWS::EC2::SecurityGroup', { Properties: { GroupDescription: Match.stringLikeRegexp('ALB') } }));
      const ingress = (alb?.Properties as Json).SecurityGroupIngress as Json[];
      expect(ingress).toHaveLength(1);
      expect(ingress[0]).toMatchObject({ CidrIp: '0.0.0.0/0', FromPort: 80, ToPort: 80 });
      expect((alb?.Properties as Json).SecurityGroupEgress).toBeUndefined();
    });

    it('lets only the load balancer security group reach the tasks, on 8080, and never a CIDR block', () => {
      const ingress = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress')).map((r) => r.Properties as Json);
      expect(ingress).toHaveLength(1);
      expect(ingress[0]).toMatchObject({ FromPort: 8080, ToPort: 8080, IpProtocol: 'tcp' });
      expect(ingress[0]?.SourceSecurityGroupId).toBeDefined();
      expect(ingress[0]?.CidrIp).toBeUndefined();
    });

    it('lets the tasks call out only on 443 (AWS APIs and the model API)', () => {
      const [tasks] = Object.values(template.findResources('AWS::EC2::SecurityGroup', { Properties: { GroupDescription: Match.stringLikeRegexp('tasks') } }));
      const egress = (tasks?.Properties as Json).SecurityGroupEgress as Json[];
      expect(egress).toHaveLength(1);
      expect(egress[0]).toMatchObject({ FromPort: 443, ToPort: 443, IpProtocol: 'tcp' });
    });
  });

  describe('secrets', () => {
    it('creates both secrets without a value: no generated password, no literal in the template', () => {
      const secrets = Object.values(template.findResources('AWS::SecretsManager::Secret')).map((s) => s.Properties as Json);
      expect(secrets).toHaveLength(2);
      for (const secret of secrets) {
        expect(secret.GenerateSecretString).toBeUndefined();
        expect(secret.SecretString).toBeUndefined();
      }
    });

    it('attaches no resource policy to the secrets, so nothing is shared outside the account', () => {
      template.resourceCountIs('AWS::SecretsManager::ResourcePolicy', 0);
    });

    it('has no secret-looking value anywhere in the template', () => {
      const text = JSON.stringify(template.toJSON());
      expect(text).not.toMatch(/sk-ant-|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY/);
    });
  });

  describe('IAM', () => {
    it('gives the container a task role that trusts only ECS tasks and holds no permissions', () => {
      const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
      const roleId = getAttTarget((taskDef?.Properties as Json).TaskRoleArn);
      const role = template.toJSON().Resources[roleId] as Json;
      expect(role.Properties.AssumeRolePolicyDocument.Statement).toHaveLength(1);
      expect(role.Properties.AssumeRolePolicyDocument.Statement[0]).toMatchObject({
        Action: 'sts:AssumeRole',
        Effect: 'Allow',
        Principal: { Service: 'ecs-tasks.amazonaws.com' },
      });
      expect(role.Properties.ManagedPolicyArns).toBeUndefined();
      expect(role.Properties.Policies).toBeUndefined();
      expect(statementsAttachedTo(template, roleId)).toEqual([]);
    });

    it('limits the execution role to ECR pull and log writes; "*" appears only for the ECR token call', () => {
      const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
      const roleId = getAttTarget((taskDef?.Properties as Json).ExecutionRoleArn);
      const statements = statementsAttachedTo(template, roleId);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        const actions = asArray<string>(statement.Action);
        if (asArray(statement.Resource).includes('*')) {
          expect(actions).toEqual(['ecr:GetAuthorizationToken']);
        } else {
          expect(actions.every((a) => /^(ecr|logs):/.test(a))).toBe(true);
        }
      }
    });

    it('has no IAM users or access keys anywhere in the main stack', () => {
      template.resourceCountIs('AWS::IAM::User', 0);
      template.resourceCountIs('AWS::IAM::AccessKey', 0);
    });
  });

  describe('alarms and notifications', () => {
    const alarmFor = (metricName: string) => ({
      MetricName: metricName,
      AlarmActions: [built.stack.resolve(built.stack.alarmTopic.topicArn)],
      OKActions: [built.stack.resolve(built.stack.alarmTopic.topicArn)],
    });

    it('alarms on target 5xx responses', () => {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        ...alarmFor('HTTPCode_Target_5XX_Count'),
        Namespace: 'AWS/ApplicationELB',
        Statistic: 'Sum',
        Threshold: 5,
        EvaluationPeriods: 5,
        DatapointsToAlarm: 3,
        TreatMissingData: 'notBreaching',
      });
    });

    it('alarms on unhealthy hosts', () => {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        ...alarmFor('UnHealthyHostCount'), // sic: CloudWatch spells the ALB metric with a capital H
        Namespace: 'AWS/ApplicationELB',
        Statistic: 'Maximum',
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      });
    });

    it('alarms on high CPU and high memory of the service', () => {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', { ...alarmFor('CPUUtilization'), Namespace: 'AWS/ECS', Threshold: 80 });
      template.hasResourceProperties('AWS::CloudWatch::Alarm', { ...alarmFor('MemoryUtilization'), Namespace: 'AWS/ECS', Threshold: 85 });
      template.resourceCountIs('AWS::CloudWatch::Alarm', 4);
    });

    it('encrypts the alarm topic with a rotating key that CloudWatch may use, and refuses non-TLS publishers', () => {
      template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
      template.hasResourceProperties('AWS::KMS::Key', {
        EnableKeyRotation: true,
        KeyPolicy: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Principal: { Service: 'cloudwatch.amazonaws.com' },
              Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
              Condition: { StringEquals: { 'aws:SourceAccount': TEST_ENV.account } },
            }),
          ]),
        },
      });
      template.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
          ]),
        },
      });
    });

    it('lets CloudWatch alarms of this account publish to the topic: the policy is not a bare Deny', () => {
      const [policy] = Object.values(template.findResources('AWS::SNS::TopicPolicy'));
      const statements = (policy?.Properties as Json).PolicyDocument.Statement as Json[];
      const allow = statements.find((s) => s.Effect === 'Allow');
      expect(allow).toMatchObject({
        Action: 'sns:Publish',
        Principal: { Service: 'cloudwatch.amazonaws.com' },
        Condition: { StringEquals: { 'aws:SourceAccount': TEST_ENV.account } },
      });
      // Only alarms of this account and region (the partition part of the ARN is a token).
      expect(JSON.stringify(allow?.Condition.ArnLike)).toContain(`:cloudwatch:${TEST_ENV.region}:${TEST_ENV.account}:alarm:*`);
    });

    it('creates no email subscription (and so contains no address) unless alarmEmail is set', () => {
      template.resourceCountIs('AWS::SNS::Subscription', 0);
    });
  });

  describe('tags and outputs', () => {
    it('tags the resources with project, component, environment, owner tool and repository', () => {
      // CloudFormation tags come out sorted by key, and arrayWith is order-sensitive.
      const expected = [
        { Key: 'Component', Value: 'backend' },
        { Key: 'Environment', Value: 'dev' },
        { Key: 'ManagedBy', Value: 'aws-cdk' },
        { Key: 'Project', Value: 'fleet-pulse' },
        { Key: 'Repository', Value: 'Veer0033/fleet-pulse-aws' },
      ];
      for (const type of ['AWS::EC2::VPC', 'AWS::ECS::Cluster', 'AWS::ElasticLoadBalancingV2::LoadBalancer', 'AWS::SecretsManager::Secret']) {
        template.hasResourceProperties(type, { Tags: Match.arrayWith(expected) });
      }
    });

    it('publishes the values an operator needs after deploy', () => {
      for (const name of [
        'LoadBalancerDnsName',
        'HealthUrl',
        'ClusterName',
        'ServiceName',
        'LogGroupName',
        'AlarmTopicArn',
        'AnthropicApiKeySecretArn',
        'IngestTokenSecretArn',
      ]) {
        template.hasOutput(name, {});
      }
      expect((template.findOutputs('HealthUrl') as Json).HealthUrl.Value['Fn::Join'][1][0]).toBe('http://');
    });
  });
});

describe('FleetPulseStack, optional behaviour', () => {
  it('serves HTTPS with a modern TLS policy and redirects port 80 when a certificate ARN is supplied', () => {
    const { template } = buildMain({ certificateArn: TEST_CERT_ARN });
    const listeners = Object.values(template.findResources('AWS::ElasticLoadBalancingV2::Listener')).map((l) => l.Properties as Json);
    expect(listeners).toHaveLength(2);
    const https = listeners.find((l) => l.Port === 443);
    const http = listeners.find((l) => l.Port === 80);
    expect(https).toMatchObject({
      Protocol: 'HTTPS',
      SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
      Certificates: [{ CertificateArn: TEST_CERT_ARN }],
    });
    expect(http?.DefaultActions).toEqual([
      { Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } },
    ]);
    expect(http?.DefaultActions[0].Type).not.toBe('forward');
  });

  it('opens port 443 on the load balancer security group only when there is a certificate', () => {
    const { template } = buildMain({ certificateArn: TEST_CERT_ARN });
    const [alb] = Object.values(template.findResources('AWS::EC2::SecurityGroup', { Properties: { GroupDescription: Match.stringLikeRegexp('ALB') } }));
    const ports = ((alb?.Properties as Json).SecurityGroupIngress as Json[]).map((r) => r.FromPort as number).sort((a, b) => a - b);
    expect(ports).toEqual([80, 443]);
  });

  it('creates a private, encrypted, TLS-only, retained log bucket and turns on ALB access logs when the flag is set', () => {
    const { template } = buildMain({ enableAlbAccessLogs: true });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([{ Key: 'access_logs.s3.enabled', Value: 'true' }]),
    });
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: {
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 90, Status: 'Enabled' })] },
      },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]),
      },
    });
    template.hasOutput('AlbAccessLogBucketName', {});
  });

  it('runs tasks in public subnets with public IPs, and creates no NAT gateway, in public networkMode', () => {
    const { template } = buildMain({ networkMode: 'public' });
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
    expect(Object.keys(template.findResources('AWS::EC2::Subnet'))).toHaveLength(2);
    template.hasResourceProperties('AWS::ECS::Service', {
      NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'ENABLED' } },
    });
  });

  it('still allows only the load balancer to reach the tasks when they have public IPs', () => {
    const { template } = buildMain({ networkMode: 'public' });
    const ingress = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress')).map((r) => r.Properties as Json);
    expect(ingress).toHaveLength(1);
    expect(ingress[0]?.CidrIp).toBeUndefined();
    const taskGroups = Object.values(template.findResources('AWS::EC2::SecurityGroup', { Properties: { GroupDescription: Match.stringLikeRegexp('tasks') } }));
    expect((taskGroups[0]?.Properties as Json).SecurityGroupIngress).toBeUndefined();
  });

  it('injects the two secrets by reference only, scopes the execution role to exactly those ARNs, and sets the model name', () => {
    const { template } = buildMain({
      injectSecrets: new Set(['anthropic', 'ingest']),
      insightModel: 'example-model-id',
    });
    const secretIds = idsOf(template, 'AWS::SecretsManager::Secret');
    expect(secretIds).toHaveLength(2);
    const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    const [container] = (taskDef?.Properties as Json).ContainerDefinitions as Json[];
    expect(container?.Environment).toEqual([
      { Name: 'SERVER_FORWARD_HEADERS_STRATEGY', Value: 'native' },
      { Name: 'FLEET_PULSE_INSIGHT_MODEL', Value: 'example-model-id' },
    ]);
    expect(container?.Secrets).toHaveLength(2);
    expect(new Set((container?.Secrets as Json[]).map((s) => s.Name))).toEqual(new Set(['ANTHROPIC_API_KEY', 'FLEET_PULSE_INGEST_TOKEN']));
    expect(new Set((container?.Secrets as Json[]).map((s) => s.ValueFrom.Ref))).toEqual(new Set(secretIds));

    const secretStatements = policyStatements(template)
      .map((p) => p.statement)
      .filter((s) => asArray<string>(s.Action as string | string[]).some((a) => a.startsWith('secretsmanager:')));
    expect(secretStatements.length).toBeGreaterThan(0);
    const referenced = new Set<string>();
    for (const statement of secretStatements) {
      const resources = asArray(statement.Resource as Json | Json[]);
      expect(resources).not.toContain('*');
      for (const resource of resources) referenced.add((resource as Json).Ref as string);
    }
    expect(referenced).toEqual(new Set(secretIds));
    // No secret-bearing name is ever given a literal value.
    for (const entry of (container?.Environment as Json[]) ?? []) expect(entry.Name).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD/);
  });

  it('leaves the root filesystem writable, with no extra volume, when readOnlyRootFilesystem is false', () => {
    const { template } = buildMain({ readOnlyRootFilesystem: false });
    const [taskDef] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    const [container] = (taskDef?.Properties as Json).ContainerDefinitions as Json[];
    expect(container?.ReadonlyRootFilesystem).toBe(false);
    expect(container?.MountPoints).toBeUndefined();
    expect((taskDef?.Properties as Json).Volumes).toBeUndefined();
    expect(container?.LinuxParameters).toEqual({ Capabilities: { Drop: ['ALL'] } }); // capabilities stay dropped
  });

  it('subscribes the supplied alarm address, and only that one', () => {
    const { template } = buildMain({ alarmEmail: 'ops@example.com' });
    template.resourceCountIs('AWS::SNS::Subscription', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
  });

  it('raises autoscaling bounds, adds CPU target tracking and warns about per-task state when maxTasks > 1', () => {
    const { template, stack } = buildMain({ maxTasks: 3 });
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', { MinCapacity: 1, MaxCapacity: 3 });
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
      PolicyType: 'TargetTrackingScaling',
      TargetTrackingScalingPolicyConfiguration: {
        TargetValue: 60,
        PredefinedMetricSpecification: { PredefinedMetricType: 'ECSServiceAverageCPUUtilization' },
      },
    });
    expect(Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('separate data'))).toHaveLength(1);
  });

  it('builds a linux/amd64 image for an x86_64 task when asked', () => {
    const { template, app } = buildMain({ cpuArchitecture: 'x86_64' });
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { RuntimePlatform: { CpuArchitecture: 'X86_64' } });
    const manifest = JSON.parse(fs.readFileSync(path.join(app.outdir, 'FleetPulse.assets.json'), 'utf8')) as Json;
    expect((Object.values(manifest.dockerImages as Json)[0] as Json).source.platform).toBe('linux/amd64');
  });

  it('needs no context lookups when the account is left out, so the deploy role does not need the CDK lookup role', () => {
    const app = new App();
    const stack = new FleetPulseStack(app, 'FleetPulse', { env: { region: 'eu-central-1' }, config: mainConfig() });
    const template = Template.fromStack(stack);
    expect(app.synth().manifest.missing ?? []).toEqual([]);
    expect(JSON.stringify(template.toJSON())).toContain('Fn::GetAZs');
  });

  it('fails early with an actionable message when backendDir has no Dockerfile', () => {
    const missing = path.join(__dirname, 'fixtures', 'does-not-exist');
    expect(() => new FleetPulseStack(new App(), 'Broken', { env: TEST_ENV, config: mainConfig({ backendDir: missing }) })).toThrow(
      /No Dockerfile at .*does-not-exist.*backendDir/s,
    );
  });
});
