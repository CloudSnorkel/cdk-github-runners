import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  _InstanceType,
  EC2Client,
  GetConsoleOutputCommand,
  paginateDescribeInstances,
  RunInstancesCommand,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import * as AWSLambda from 'aws-lambda';
import { ReservedTags } from './lambda-common';
import { customResourceRespond } from './lambda-helpers';

const cfn = new CloudFormationClient();
const ec2 = new EC2Client({ maxAttempts: 10 }); // many probes at once can get throttled
const ssm = new SSMClient();

/**
 * One instance is launched per target. See NetworkCheck in network-check.ts.
 *
 * @internal
 */
export interface NetworkCheckTarget {
  readonly Subnet: string;
  readonly SecurityGroups: string[];
  readonly AssignPublicIp?: string; // 'true' or 'false', as CloudFormation turns booleans into strings anyway
  readonly Hosts: string[];
  readonly Users: string[];
}

// t3.nano is the cheapest Nitro type (GetConsoleOutput Latest needs Nitro), the rest are for AZs that don't have it
const INSTANCE_TYPES: _InstanceType[] = ['t3.nano', 't3a.nano', 'm5.large'];
const MARKER = 'CDKGHR NETWORK CHECK';
// many security groups shouldn't mean hundreds of instances at once, which would hit the vCPU quota
const MAX_INSTANCES = 20;

function userData(hosts: string[]) {
  return `#!/bin/bash
shutdown -h +5 # terminate even if the handler never comes back
# in parallel, so retries don't add up
for host in ${hosts.join(' ')}; do
  echo "${MARKER} $host $(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 -m 10 --retry 3 --retry-all-errors https://$host/)" > /dev/console &
done
wait
echo "${MARKER} DONE" > /dev/console
`;
}

async function launch(target: NetworkCheckTarget, ami: string, stackId: string) {
  for (const instanceType of INSTANCE_TYPES) {
    try {
      const result = await ec2.send(new RunInstancesCommand({
        ImageId: ami,
        InstanceType: instanceType,
        MinCount: 1,
        MaxCount: 1,
        UserData: Buffer.from(userData(target.Hosts)).toString('base64'),
        InstanceInitiatedShutdownBehavior: 'terminate',
        MetadataOptions: { HttpTokens: 'required' },
        NetworkInterfaces: [{
          DeviceIndex: 0,
          SubnetId: target.Subnet,
          Groups: target.SecurityGroups,
          AssociatePublicIpAddress: target.AssignPublicIp === undefined ? undefined : target.AssignPublicIp === 'true',
        }],
        TagSpecifications: [{
          ResourceType: 'instance',
          Tags: [
            { Key: 'Name', Value: `${stackId.split('/')[1]} network check` },
            { Key: ReservedTags.NETWORK_CHECK, Value: stackId },
          ],
        }],
      }));
      return result.Instances![0].InstanceId!;
    } catch (e) {
      if ((e as Error).name === 'Unsupported' || (e as Error).name === 'InsufficientInstanceCapacity') {
        continue;
      }
      throw e;
    }
  }

  throw new Error(`Unable to launch any of ${INSTANCE_TYPES.join(', ')} in ${target.Subnet}`);
}

/**
 * Returns the hosts the target can't reach.
 */
async function probe(target: NetworkCheckTarget, ami: string, stackId: string): Promise<string[]> {
  const instanceId = await launch(target, ami, stackId);
  console.log({
    notice: 'Launched network check instance',
    instanceId,
    ...target,
  });

  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5_000));

    const output = await ec2.send(new GetConsoleOutputCommand({ InstanceId: instanceId, Latest: true }));
    const text = Buffer.from(output.Output ?? '', 'base64').toString();
    if (text.includes(`${MARKER} DONE`)) {
      // the console is only readable while the instance is up, so it can't power itself off when done
      await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
      const reachable = new Set([...text.matchAll(new RegExp(`${MARKER} (\\S+) ([1-9]\\d\\d)`, 'g'))].map(m => m[1]));
      return target.Hosts.filter(host => !reachable.has(host));
    }
  }

  throw new Error(`Network check instance ${instanceId} in ${target.Subnet} didn't report back in time`);
}

async function probeAll(targets: NetworkCheckTarget[], ami: string, stackId: string, context: AWSLambda.Context) {
  const results: PromiseSettledResult<string[]>[] = [];
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      try {
        // a probe can take over 5 minutes and a timeout would leave CloudFormation waiting for an hour
        if (context.getRemainingTimeInMillis() < 7 * 60_000) {
          throw new Error('Ran out of time, too many subnets and security groups to check');
        }
        results[i] = { status: 'fulfilled', value: await probe(targets[i], ami, stackId) };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  };
  // run at most MAX_INSTANCES probes at once, so we don't hit the vCPU quota
  await Promise.all(Array.from({ length: Math.min(MAX_INSTANCES, targets.length) }, worker));
  return results;
}

/**
 * Instances self-terminate. This is a second layer of cleanup to be super sure we don't leave them behind.
 */
async function terminateAll(stackId: string) {
  for await (const page of paginateDescribeInstances({ client: ec2 }, {
    Filters: [
      { Name: `tag:${ReservedTags.NETWORK_CHECK}`, Values: [stackId] },
      { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] },
    ],
  })) {
    const instanceIds = page.Reservations?.flatMap(r => r.Instances?.map(i => i.InstanceId!) ?? []) ?? [];
    if (instanceIds.length > 0) {
      await ec2.send(new TerminateInstancesCommand({ InstanceIds: instanceIds }));
    }
  }
}

/**
 * Rollback sends the old properties again. Failing the check then would leave the stack stuck in UPDATE_ROLLBACK_FAILED when the network broke
 * after the last good deployment.
 */
async function isRollback(stackId: string) {
  const stacks = await cfn.send(new DescribeStacksCommand({ StackName: stackId }));
  return stacks.Stacks?.[0].StackStatus?.endsWith('ROLLBACK_IN_PROGRESS') ?? false;
}

export async function handler(event: AWSLambda.CloudFormationCustomResourceEvent, context: AWSLambda.Context) {
  try {
    console.log({
      notice: 'CloudFormation custom resource request',
      ...event,
      ResponseURL: '...',
    });

    if (event.RequestType === 'Delete' || await isRollback(event.StackId)) {
      // no need to bug the user with checks on delete and definitely not on rollback which can cause UPDATE_ROLLBACK_FAILED
      await customResourceRespond(event, 'SUCCESS', 'OK', 'NetworkCheck', {});
      return;
    }

    const targets = event.ResourceProperties.Targets as NetworkCheckTarget[];
    const ami = (await ssm.send(new GetParameterCommand({
      Name: '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
    }))).Parameter!.Value!;

    let results: PromiseSettledResult<string[]>[];
    try {
      results = await probeAll(targets, ami, event.StackId, context);
    } finally {
      await terminateAll(event.StackId);
    }

    const unreachable = new Set<string>();
    const users = new Set<string>();
    const errors: string[] = [];
    results.forEach((result, i) => {
      const target = targets[i];
      if (result.status === 'rejected') {
        console.error({ notice: 'Unable to check network', ...target, error: `${result.reason}` });
        errors.push(`${result.reason}`);
      } else if (result.value.length > 0) {
        console.error({ notice: 'Network check failed', ...target, unreachable: result.value });
        // kms.us-east-1.amazonaws.com -> kms, so the message stays short
        result.value.forEach(host => unreachable.add(host.split(`.${process.env.AWS_REGION}.`)[0]));
        target.Users.forEach(user => users.add(user));
      }
    });

    if (unreachable.size > 0 || errors.length > 0) {
      // the message can be cut off, so instructions go first and details are in the log
      let reason = 'Network check failed. Add the missing VPC endpoints, NAT gateway, security group rules or NACL rules, or skip it with ' +
        `NetworkCheck.of(scope).skip(). Full details in CloudWatch Logs ${context.logGroupName}:${context.logStreamName}.`;
      if (unreachable.size > 0) {
        reason += ` Unreachable services: ${[...unreachable].join(', ')} from some of ${[...users].join(', ')}.`;
      }
      if (errors.length > 0) {
        reason += ` Unable to check: ${[...new Set(errors)].join(', ')}.`;
      }
      await customResourceRespond(event, 'FAILED', reason, 'NetworkCheck', {});
      return;
    }

    await customResourceRespond(event, 'SUCCESS', 'OK', 'NetworkCheck', {});
  } catch (e) {
    console.error(e);
    await customResourceRespond(event, 'FAILED', (e as Error).message || 'Internal error', 'NetworkCheck', {});
  }
}
