import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_iam as iam, aws_lambda as lambda } from 'aws-cdk-lib';
import { Construct, IConstruct } from 'constructs';
import { ReservedTags } from './lambda-common';
import { NetworkCheckFunction } from './network-check-function';
import { singletonLogGroup, SingletonLogType } from './utils';

/**
 * Services needed to pull an image from our ECR repositories.
 *
 * @internal
 */
export const ECR_PULL_SERVICES = ['api.ecr', `${cdk.Aws.ACCOUNT_ID}.dkr.ecr`, 's3'];

/**
 * @internal
 */
export interface NetworkCheckProps {
  readonly subnetIds: string[];
  readonly securityGroups: ec2.ISecurityGroup[];

  /**
   * Host name prefixes of the AWS services that must be reachable, like `kms` for `kms.<region>.amazonaws.com`.
   */
  readonly services: string[];

  /**
   * Whether the real compute gets a public IP.
   *
   * @default subnet default
   */
  readonly assignPublicIp?: boolean;
}

interface Target {
  readonly subnet: string;
  readonly securityGroups: string[];
  readonly assignPublicIp?: boolean;
  readonly services: Set<string>;
  readonly users: Set<string>;
}

/**
 * Deployment check that runners and management functions in a VPC can reach the AWS services they need.
 *
 * Every stack with such resources gets a custom resource that launches a small instance for each subnet and security group combination, with the
 * same network settings, and fails the deployment with a list of anything unreachable. It catches missing VPC endpoints, routes, firewalls and DNS
 * the same way runners would hit them.
 *
 * The scope can be an app, a stage, a stack, or a single construct like a runner provider.
 *
 * ```typescript
 * NetworkCheck.of(stack).skip();
 * ```
 */
export class NetworkCheck {
  /**
   * Network check settings for everything this library creates in the given scope.
   */
  public static of(scope: IConstruct) {
    return new NetworkCheck(scope);
  }

  private constructor(private readonly scope: IConstruct) {
  }

  /**
   * Skip the check for everything in this scope. Use it when the check fails, but you know for sure the network is actually reachable. This can be
   * useful when you have strict SCP blocking our network check instances, or when the checks take too long, and you know the network is fine.
   */
  public skip() {
    SKIPPED.add(this.scope);
  }
}

const SKIPPED = new WeakSet<IConstruct>();
const PENDING = new WeakMap<cdk.Stack, { dependent: Construct; props: NetworkCheckProps }[]>();

/**
 * Make `dependent` wait for a successful network check.
 *
 * @internal
 */
export function requireNetworkCheck(dependent: Construct, props: NetworkCheckProps) {
  if (props.services.length == 0) {
    return;
  }

  const stack = cdk.Stack.of(dependent);
  let pending = PENDING.get(stack);
  if (!pending) {
    pending = [];
    PENDING.set(stack, pending);
    // skip() can be called after providers are created, so the check is only added once the app is done
    cdk.Aspects.of(stack).add(new NetworkCheckAspect(stack, pending), { priority: cdk.AspectPriority.MUTATING });
  }
  pending.push({ dependent, props });
}

class NetworkCheckAspect implements cdk.IAspect {
  private done = false;

  constructor(private readonly stack: cdk.Stack, private readonly pending: { dependent: Construct; props: NetworkCheckProps }[]) {
  }

  visit(node: IConstruct) {
    // synth can run more than once, like in tests
    if (node !== this.stack || this.done) {
      return;
    }
    this.done = true;

    const required = this.pending.filter(r => !r.dependent.node.scopes.some(scope => SKIPPED.has(scope)));
    if (required.length > 0) {
      const checker = new NetworkChecker(this.stack, 'Network Check-dcc036c8-876b-451e-a2c1-552f9e06e9e1');
      required.forEach(r => checker.add(r.dependent, r.props));
    }
  }
}

class NetworkChecker extends Construct {
  private readonly targets = new Map<string, Target>();
  private readonly resource: cdk.CustomResource;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    const handler = new NetworkCheckFunction(this, 'Handler', {
      description: 'Custom resource handler that checks runners can reach AWS services from their VPC',
      timeout: cdk.Duration.minutes(15),
      logGroup: singletonLogGroup(this, SingletonLogType.RUNNER_IMAGE_BUILD),
      loggingFormat: lambda.LoggingFormat.JSON,
      initialPolicy: [
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [cdk.Stack.of(this).formatArn({
            service: 'ssm',
            account: '',
            resource: 'parameter',
            resourceName: 'aws/service/ami-amazon-linux-latest/*',
          })],
        }),
        new iam.PolicyStatement({
          actions: ['cloudformation:DescribeStacks'],
          resources: [cdk.Stack.of(this).stackId],
        }),
        new iam.PolicyStatement({
          actions: ['ec2:RunInstances', 'ec2:DescribeInstances'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          actions: ['ec2:CreateTags'],
          resources: ['*'],
          conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
        }),
        new iam.PolicyStatement({
          actions: ['ec2:GetConsoleOutput', 'ec2:TerminateInstances'],
          resources: [cdk.Stack.of(this).formatArn({ service: 'ec2', resource: 'instance', resourceName: '*' })],
          conditions: { StringEquals: { [`aws:ResourceTag/${ReservedTags.NETWORK_CHECK}`]: cdk.Stack.of(this).stackId } },
        }),
      ],
    });

    this.resource = new cdk.CustomResource(this, 'Resource', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::NetworkCheck',
      properties: {
        Targets: cdk.Lazy.any({
          produce: () => [...this.targets.values()].map(target => ({
            Subnet: target.subnet,
            SecurityGroups: target.securityGroups,
            AssignPublicIp: target.assignPublicIp,
            Hosts: [...target.services].map(service => `${service}.${cdk.Aws.REGION}.${cdk.Aws.URL_SUFFIX}`),
            Users: [...target.users],
          })),
        }),
      },
    });
  }

  add(dependent: Construct, props: NetworkCheckProps) {
    const securityGroups = props.securityGroups.map(sg => sg.securityGroupId).sort();
    // a security group created with allowAllOutbound lets everything out, so all such sets test the same thing and can share an instance
    const allOutbound = props.securityGroups.some(sg => sg instanceof ec2.SecurityGroup && sg.allowAllOutbound);

    for (const subnet of props.subnetIds) {
      const key = [subnet, allOutbound ? 'all' : securityGroups.join(','), props.assignPublicIp].join('|');
      let target = this.targets.get(key);
      if (!target) {
        target = { subnet, securityGroups, assignPublicIp: props.assignPublicIp, services: new Set(), users: new Set() };
        this.targets.set(key, target);
      }
      props.services.forEach(service => target!.services.add(service));
      target.users.add(dependent.node.path);
    }

    dependent.node.addDependency(this.resource);
  }
}
