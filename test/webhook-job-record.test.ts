import * as crypto from 'crypto';

const mockSfnSend = jest.fn();
const mockSqsSend = jest.fn();

jest.mock('@aws-sdk/client-sqs', () => {
  const actual = jest.requireActual('@aws-sdk/client-sqs');
  return {
    ...actual,
    SQSClient: jest.fn().mockImplementation(() => ({ send: mockSqsSend })),
  };
});

jest.mock('@aws-sdk/client-sfn', () => {
  const actual = jest.requireActual('@aws-sdk/client-sfn');
  return {
    ...actual,
    SFNClient: jest.fn().mockImplementation(() => ({ send: mockSfnSend })),
  };
});

jest.mock('../src/lambda-helpers', () => ({
  getSecretJsonValue: async () => ({ webhookSecret: 'secret' }),
}));

const mockRecordControlledJob = jest.fn();
const mockControlledJobRunnerName = jest.fn();

jest.mock('../src/lambda-tracker', () => ({
  recordControlledJob: (...args: unknown[]) => mockRecordControlledJob(...args),
  controlledJobRunnerName: (...args: unknown[]) => mockControlledJobRunnerName(...args),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('fs', () => require('./providers-file').fsWithProvidersFile());

import { providersFile } from './providers-file';
import { handler } from '../src/webhook-handler.lambda';


function webhookEvent(payload: any): any {
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', 'secret').update(Buffer.from(body, 'utf8')).digest('hex');

  return {
    body,
    isBase64Encoded: false,
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'workflow_job',
      'x-github-delivery': 'ea8a0021-6ba6-4986-9102-51c567e55733',
      'x-hub-signature-256': `sha256=${signature}`,
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.WEBHOOK_SECRET_ARN = 'arn:secret';
  process.env.STEP_FUNCTION_ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:runners';
  providersFile.providers = { 'Stack/Provider': ['self-hosted', 'linux'] };
  process.env.REQUIRE_SELF_HOSTED_LABEL = '1';
  process.env.PROVIDER_SELECTOR_ARN = '';
  process.env.RUNNER_TRACKER_TABLE = 'tracker';
  process.env.JOB_ASSIGNMENT_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/reports';
  process.env.IDLE_REAPER_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/reaper';
  mockSfnSend.mockResolvedValue({ executionArn: 'arn:execution' });
  mockSqsSend.mockResolvedValue({});
});

test('queued job is recorded before the runner is started', async () => {
  const result: any = await handler(webhookEvent({
    action: 'queued',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    installation: { id: 42 },
    workflow_job: { id: 1234, labels: ['self-hosted', 'linux'], html_url: 'https://job' },
  }));

  const runnerName = 'my-repo-ea8a0021-6ba6-4986-9102-51c567e55733';
  expect(result.statusCode).toBe(202);
  expect(result.body).toBe(runnerName);

  expect(mockRecordControlledJob).toHaveBeenCalledTimes(1);
  expect(mockRecordControlledJob.mock.calls[0][0]).toMatchObject({
    owner: 'my-org', repo: 'my-repo', jobId: 1234, installationId: 42,
  });
  expect(mockRecordControlledJob.mock.calls[0][1]).toBe(runnerName);

  // recorded before the execution starts, so we can never have a runner we don't know about
  expect(mockRecordControlledJob.mock.invocationCallOrder[0]).toBeLessThan(mockSfnSend.mock.invocationCallOrder[0]);
  expect(mockSfnSend.mock.calls[0][0].input.name).toBe(runnerName);
});

test('self-hosted label is case-insensitive like the rest of GitHub labels', async () => {
  const result: any = await handler(webhookEvent({
    action: 'queued',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 1234, labels: ['Self-Hosted', 'Linux'], html_url: 'https://job' },
  }));

  expect(result.statusCode).toBe(202);
  expect(mockSfnSend).toHaveBeenCalledTimes(1);
});

test('failure to record a job does not stop the runner', async () => {
  mockRecordControlledJob.mockRejectedValue(new Error('DynamoDB is having a bad day'));

  const result: any = await handler(webhookEvent({
    action: 'queued',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 1234, labels: ['self-hosted', 'linux'], html_url: 'https://job' },
  }));

  expect(result.statusCode).toBe(202);
  expect(mockSfnSend).toHaveBeenCalledTimes(1);
});

test('redelivered queued events do not start a second runner', async () => {
  const { ExecutionAlreadyExists } = jest.requireActual('@aws-sdk/client-sfn');
  mockSfnSend.mockRejectedValue(new ExecutionAlreadyExists({ message: 'already', $metadata: {} }));

  const result: any = await handler(webhookEvent({
    action: 'queued',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 1234, labels: ['self-hosted', 'linux'], html_url: 'https://job' },
  }));

  expect(result.statusCode).toBe(200);
  expect(result.body).toMatch('already started');
});

test('in_progress on one of our runners is reported to the stolen runner detector', async () => {
  // GitHub signs this one, so it is the trustworthy half of the reporting, and it carries the job id already
  const result: any = await handler(webhookEvent({
    action: 'in_progress',
    repository: { name: 'other-repo', owner: { login: 'other-org' } },
    workflow_job: { id: 5678, run_id: 999, runner_name: 'my-repo-1234', runner_group_name: 'Default', labels: ['linux'] },
  }));

  expect(result.statusCode).toBe(200);
  expect(mockSfnSend).not.toHaveBeenCalled();
  expect(mockRecordControlledJob).not.toHaveBeenCalled();
  expect(mockSqsSend).toHaveBeenCalledTimes(1);
  // same key the log path uses, so the queue keeps whichever of the two lands first
  expect(mockSqsSend.mock.calls[0][0].input.MessageDeduplicationId).toEqual('my-repo-1234');
  expect(mockSqsSend.mock.calls[0][0].input.MessageGroupId).toEqual('my-repo-1234');
  expect(JSON.parse(mockSqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
    kind: 'report',
    runnerName: 'my-repo-1234',
    repo: 'other-org/other-repo',
    workflowId: 999,
    jobId: 5678,
  });
});

test('in_progress on a GitHub hosted runner is not reported', async () => {
  // none of our runners were involved, so there is nothing to check
  await handler(webhookEvent({
    action: 'in_progress',
    repository: { name: 'other-repo', owner: { login: 'other-org' } },
    workflow_job: { id: 5678, run_id: 999, runner_name: 'GitHub Actions 5', runner_group_name: 'GitHub Actions', labels: ['ubuntu-latest'] },
  }));

  expect(mockSqsSend).not.toHaveBeenCalled();
});

test.each(['completed', 'waiting'])('%s events of a job with a runner are ignored', async (action) => {
  // runners tell us what they picked up, so the webhook only cares about queued jobs
  const result: any = await handler(webhookEvent({
    action,
    repository: { name: 'other-repo', owner: { login: 'other-org' } },
    workflow_job: { id: 5678, runner_name: 'my-repo-1234', labels: ['linux'] },
  }));

  expect(result.statusCode).toBe(200);
  expect(mockSfnSend).not.toHaveBeenCalled();
  expect(mockRecordControlledJob).not.toHaveBeenCalled();
});

test('canceled job that never got a runner gets its runner reaped right away', async () => {
  mockControlledJobRunnerName.mockResolvedValue('my-repo-1234');

  const result: any = await handler(webhookEvent({
    action: 'completed',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    installation: { id: 42 },
    workflow_job: { id: 5678, conclusion: 'cancelled', runner_name: null, labels: ['self-hosted', 'linux'] },
  }));

  expect(result.statusCode).toBe(200);
  expect(mockControlledJobRunnerName).toHaveBeenCalledWith(5678);
  expect(mockSqsSend).toHaveBeenCalledTimes(1);
  expect(mockSqsSend.mock.calls[0][0].input.QueueUrl).toBe('https://sqs.us-east-1.amazonaws.com/123456789012/reaper');
  expect(mockSqsSend.mock.calls[0][0].input.DelaySeconds).toBe(0);
  expect(JSON.parse(mockSqsSend.mock.calls[0][0].input.MessageBody)).toEqual({
    executionArn: 'arn:aws:states:us-east-1:123456789012:execution:runners:my-repo-1234',
    runnerName: 'my-repo-1234',
    owner: 'my-org',
    repo: 'my-repo',
    installationId: 42,
    maxIdleSeconds: 0,
    jobCanceled: true,
  });
});

test.each([
  ['canceled after it got a runner', { conclusion: 'cancelled', runner_name: 'my-repo-1234' }],
  ['finished', { conclusion: 'success', runner_name: null }],
])('job %s leaves runners alone', async (_, job) => {
  mockControlledJobRunnerName.mockResolvedValue('my-repo-1234');

  await handler(webhookEvent({
    action: 'completed',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 5678, labels: ['self-hosted', 'linux'], ...job },
  }));

  expect(mockControlledJobRunnerName).not.toHaveBeenCalled();
  expect(mockSqsSend).not.toHaveBeenCalled();
});

test('canceled job we did not start a runner for is ignored', async () => {
  mockControlledJobRunnerName.mockResolvedValue(undefined);

  await handler(webhookEvent({
    action: 'completed',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 5678, conclusion: 'cancelled', runner_name: null, labels: ['ubuntu-latest'] },
  }));

  expect(mockSqsSend).not.toHaveBeenCalled();
});

test('failure to reap the runner of a canceled job does not fail the webhook', async () => {
  mockControlledJobRunnerName.mockRejectedValue(new Error('DynamoDB is having a bad day'));

  const result: any = await handler(webhookEvent({
    action: 'completed',
    repository: { name: 'my-repo', owner: { login: 'my-org' } },
    workflow_job: { id: 5678, conclusion: 'cancelled', runner_name: null, labels: ['self-hosted', 'linux'] },
  }));

  expect(result.statusCode).toBe(200);
});
