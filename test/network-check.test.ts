import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_events as events } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as AWSLambda from 'aws-lambda';

const mockCfnSend = jest.fn();
const mockSsmSend = jest.fn();

jest.mock('@aws-sdk/client-cloudformation', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudformation');
  return {
    ...actual,
    CloudFormationClient: jest.fn().mockImplementation(() => ({
      send: mockCfnSend,
    })),
  };
});
const mockEc2Send = jest.fn();

jest.mock('@aws-sdk/client-ssm', () => {
  const actual = jest.requireActual('@aws-sdk/client-ssm');
  return {
    ...actual,
    SSMClient: jest.fn().mockImplementation(() => ({
      send: mockSsmSend,
    })),
  };
});

jest.mock('@aws-sdk/client-ec2', () => {
  const actual = jest.requireActual('@aws-sdk/client-ec2');
  return {
    ...actual,
    EC2Client: jest.fn().mockImplementation(() => ({
      send: mockEc2Send,
    })),
    // the real paginator only accepts a real client, so this is one page through the mock
    paginateDescribeInstances: async function* (config: any, input: any) {
      yield await config.client.send(new actual.DescribeInstancesCommand(input));
    },
  };
});

jest.mock('../src/lambda-helpers', () => ({
  customResourceRespond: jest.fn().mockResolvedValue(undefined),
}));

import { AlwaysOnWarmRunner, CodeBuildRunnerProvider, FargateRunnerProvider, GitHubRunners, LambdaRunnerProvider, NetworkCheck, ScheduledWarmRunner } from '../src';
import { customResourceRespond } from '../src/lambda-helpers';
import { handler } from '../src/network-check.lambda';

function vpcStack() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'test');
  const vpc = new ec2.Vpc(stack, 'vpc', { maxAzs: 2 });
  return { stack, vpc };
}

describe('NetworkCheck construct', () => {
  test('providers sharing a network share instances', () => {
    const { stack, vpc } = vpcStack();

    // each gets its own default security group, which allows all outbound traffic
    new CodeBuildRunnerProvider(stack, 'CodeBuild 1', { vpc });
    new CodeBuildRunnerProvider(stack, 'CodeBuild 2', { vpc });
    new FargateRunnerProvider(stack, 'Fargate', { vpc });

    const template = Template.fromStack(stack);
    template.resourceCountIs('Custom::NetworkCheck', 1);
    const targets = Object.values(template.findResources('Custom::NetworkCheck'))[0].Properties.Targets;

    // CodeBuild shares 2 private subnets, Fargate uses 2 public subnets
    expect(targets).toHaveLength(4);
    expect(targets[0].Users).toEqual(['test/CodeBuild 1/CodeBuild', 'test/CodeBuild 2/CodeBuild']);
    expect(targets[0].AssignPublicIp).toBe('false');
    expect(targets[2].Users).toEqual(['test/Fargate/task']);
    expect(targets[2].AssignPublicIp).toBe('true');

    template.hasResource('AWS::CodeBuild::Project', {
      DependsOn: Match.arrayWith([Match.stringLikeRegexp('NetworkCheck')]),
    });
  });

  test('custom security groups get their own instances', () => {
    const { stack, vpc } = vpcStack();
    const sg1 = ec2.SecurityGroup.fromSecurityGroupId(stack, 'sg1', 'sg-1');
    const sg2 = ec2.SecurityGroup.fromSecurityGroupId(stack, 'sg2', 'sg-2');

    new CodeBuildRunnerProvider(stack, 'CodeBuild 1', { vpc, securityGroups: [sg1] });
    new CodeBuildRunnerProvider(stack, 'CodeBuild 2', { vpc, securityGroups: [sg2] });

    const targets = Object.values(Template.fromStack(stack).findResources('Custom::NetworkCheck'))[0].Properties.Targets;
    expect(targets).toHaveLength(4);
  });

  test('management functions in a VPC are checked', () => {
    const { stack, vpc } = vpcStack();

    new GitHubRunners(stack, 'runners', {
      vpc,
      providers: [new LambdaRunnerProvider(stack, 'Lambda')],
    });

    const targets = Object.values(Template.fromStack(stack).findResources('Custom::NetworkCheck'))[0].Properties.Targets;
    expect(targets).toHaveLength(2);
    expect(targets[0].Users).toContain('test/runners/status');
  });

  test.each([
    ['scheduled', false],
    ['always on', true],
  ])('S3 is needed with %s warm runners: %s', (type, needsS3) => {
    const { stack, vpc } = vpcStack();
    const provider = new LambdaRunnerProvider(stack, 'Lambda');
    const runners = new GitHubRunners(stack, 'runners', { vpc, providers: [provider] });
    const props = { runners, provider, count: 1, owner: 'my-org', registrationLevel: 'org' as const };

    if (type == 'scheduled') {
      new ScheduledWarmRunner(stack, 'warm', { ...props, schedule: events.Schedule.cron({ hour: '8', minute: '0' }), duration: cdk.Duration.hours(8) });
    } else {
      new AlwaysOnWarmRunner(stack, 'warm', props);
    }

    const targets = Object.values(Template.fromStack(stack).findResources('Custom::NetworkCheck'))[0].Properties.Targets;
    expect(JSON.stringify(targets[0].Hosts).includes('"s3."')).toBe(needsS3);
  });

  test('no VPC, no check', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'test');

    new GitHubRunners(stack, 'runners', {
      providers: [new CodeBuildRunnerProvider(stack, 'CodeBuild')],
    });

    Template.fromStack(stack).resourceCountIs('Custom::NetworkCheck', 0);
  });

  test.each(['app', 'stack', 'provider'])('skip() on the %s skips the check', (scope) => {
    const { stack, vpc } = vpcStack();
    const provider = new CodeBuildRunnerProvider(stack, 'CodeBuild', { vpc });

    // after the provider, which is the order people will likely write it
    NetworkCheck.of(scope == 'app' ? stack.node.root : scope == 'stack' ? stack : provider).skip();

    Template.fromStack(stack).resourceCountIs('Custom::NetworkCheck', 0);
  });

  test('skip() on one provider keeps the check for others', () => {
    const { stack, vpc } = vpcStack();
    const skipped = new CodeBuildRunnerProvider(stack, 'Skipped', { vpc });
    new CodeBuildRunnerProvider(stack, 'Checked', { vpc });

    NetworkCheck.of(skipped).skip();

    const targets = Object.values(Template.fromStack(stack).findResources('Custom::NetworkCheck'))[0].Properties.Targets;
    expect(targets[0].Users).toEqual(['test/Checked/CodeBuild']);
  });
});

describe('NetworkCheck handler', () => {
  const event = (targets: any[]): AWSLambda.CloudFormationCustomResourceEvent => ({
    RequestType: 'Update',
    PhysicalResourceId: 'NetworkCheck',
    OldResourceProperties: {},
    ResponseURL: 'https://example.com',
    StackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/test/123',
    RequestId: 'request',
    ResourceType: 'Custom::NetworkCheck',
    LogicalResourceId: 'NetworkCheck',
    ResourceProperties: { ServiceToken: 'token', Targets: targets },
    ServiceToken: 'token',
  });

  const target = {
    Subnet: 'subnet-1',
    SecurityGroups: ['sg-1'],
    Hosts: ['states.us-east-1.amazonaws.com', 'kms.us-east-1.amazonaws.com'],
    Users: ['test/Provider'],
  };

  const context = {
    logGroupName: '/aws/lambda/check',
    logStreamName: '2026/11/29/[$LATEST]abc',
    getRemainingTimeInMillis: () => 15 * 60_000,
  } as AWSLambda.Context;

  function console_(...lines: string[]) {
    return { Output: Buffer.from(lines.join('\n')).toString('base64') };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.AWS_REGION = 'us-east-1';
    jest.spyOn(global, 'setTimeout').mockImplementation((fn: any) => {
      fn();
      return 0 as any;
    });
    mockSsmSend.mockResolvedValue({ Parameter: { Value: 'ami-123' } });
    mockCfnSend.mockResolvedValue({ Stacks: [{ StackStatus: 'UPDATE_IN_PROGRESS' }] });
  });

  function mockEc2(consoleOutput: any) {
    mockEc2Send.mockImplementation(async (command: any) => {
      switch (command.constructor.name) {
        case 'RunInstancesCommand':
          return { Instances: [{ InstanceId: 'i-123' }] };
        case 'GetConsoleOutputCommand':
          return consoleOutput;
        case 'DescribeInstancesCommand':
          return { Reservations: [{ Instances: [{ InstanceId: 'i-123' }] }] };
        default:
          return {};
      }
    });
  }

  test('passes when all hosts answer', async () => {
    mockEc2(console_(
      'CDKGHR NETWORK CHECK states.us-east-1.amazonaws.com 404',
      'CDKGHR NETWORK CHECK kms.us-east-1.amazonaws.com 400',
      'CDKGHR NETWORK CHECK DONE',
    ));

    await handler(event([target]), context);

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'OK', 'NetworkCheck', {});
    const run = mockEc2Send.mock.calls.find(c => c[0].constructor.name === 'RunInstancesCommand');
    expect(run[0].input.TagSpecifications[0].Tags).toContainEqual({ Key: 'Name', Value: 'test network check' });
    const terminate = mockEc2Send.mock.calls.find(c => c[0].constructor.name === 'TerminateInstancesCommand');
    expect(terminate[0].input).toEqual({ InstanceIds: ['i-123'] });
  });

  test('fails with the unreachable hosts', async () => {
    mockEc2(console_(
      'CDKGHR NETWORK CHECK states.us-east-1.amazonaws.com 404',
      'CDKGHR NETWORK CHECK kms.us-east-1.amazonaws.com 000',
      'CDKGHR NETWORK CHECK DONE',
    ));

    await handler(event([target]), context);

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'FAILED',
      'Network check failed. Add the missing VPC endpoints, NAT gateway, security group rules or NACL rules, or skip it with ' +
      'NetworkCheck.of(scope).skip(). Full details in CloudWatch Logs /aws/lambda/check:2026/11/29/[$LATEST]abc. Unreachable services: kms from some of test/Provider.',
      'NetworkCheck', {});
  });

  test('no more than 20 instances at once', async () => {
    let running = 0;
    let maxRunning = 0;
    let id = 0;
    mockEc2Send.mockImplementation(async (command: any) => {
      switch (command.constructor.name) {
        case 'RunInstancesCommand':
          maxRunning = Math.max(maxRunning, ++running);
          return { Instances: [{ InstanceId: `i-${id++}` }] };
        case 'GetConsoleOutputCommand':
          return console_('CDKGHR NETWORK CHECK states.us-east-1.amazonaws.com 404', 'CDKGHR NETWORK CHECK kms.us-east-1.amazonaws.com 400', 'CDKGHR NETWORK CHECK DONE');
        case 'TerminateInstancesCommand':
          running -= command.input.InstanceIds.length;
          return {};
        default:
          return { Reservations: [] };
      }
    });

    await handler(event(Array(50).fill(target)), context);

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'OK', 'NetworkCheck', {});
    expect(id).toBe(50);
    expect(maxRunning).toBe(20);
  });

  test('stops launching when out of time', async () => {
    mockEc2(console_());

    await handler(event([target]), { ...context, getRemainingTimeInMillis: () => 60_000 });

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'FAILED',
      expect.stringContaining('Unable to check: Error: Ran out of time, too many subnets and security groups to check.'), 'NetworkCheck', {});
    expect(mockEc2Send.mock.calls.some(c => c[0].constructor.name === 'RunInstancesCommand')).toBe(false);
  });

  test('rollback passes without checking', async () => {
    mockCfnSend.mockResolvedValue({ Stacks: [{ StackStatus: 'UPDATE_ROLLBACK_IN_PROGRESS' }] });
    mockEc2(console_());

    await handler(event([target]), context);

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'SUCCESS', 'OK', 'NetworkCheck', {});
    expect(mockEc2Send).not.toHaveBeenCalled();
  });

  test('terminates instances when launch fails', async () => {
    mockEc2Send.mockImplementation(async (command: any) => {
      switch (command.constructor.name) {
        case 'RunInstancesCommand':
          throw Object.assign(new Error('not allowed'), { name: 'UnauthorizedOperation' });
        case 'DescribeInstancesCommand':
          return { Reservations: [] };
        default:
          return {};
      }
    });

    await handler(event([target]), context);

    expect(customResourceRespond).toHaveBeenCalledWith(expect.anything(), 'FAILED',
      expect.stringContaining('Unable to check: UnauthorizedOperation: not allowed.'), 'NetworkCheck', {});
    expect(mockEc2Send.mock.calls.some(c => c[0].constructor.name === 'DescribeInstancesCommand')).toBe(true);
  });
});
