import * as AWSLambda from 'aws-lambda';

const mockWrite = jest.fn();

jest.mock('https', () => ({
  request: jest.fn().mockImplementation((_options: any, callback: () => void) => ({
    on: jest.fn(),
    write: mockWrite,
    end: callback,
  })),
}));

import { customResourceRespond } from '../src/lambda-helpers';

test('long custom resource reasons are cut to fit the response limit', async () => {
  const event = {
    RequestType: 'Create',
    ResponseURL: 'https://example.com/response',
    StackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/test/123',
    RequestId: 'request',
    LogicalResourceId: 'Resource',
  } as AWSLambda.CloudFormationCustomResourceEvent;

  await customResourceRespond(event, 'FAILED', 'x'.repeat(10000), 'id', {});

  const body = JSON.parse(mockWrite.mock.calls[0][0]);
  expect(body.Reason).toHaveLength(3500);
  expect(body.Reason.endsWith('...')).toBe(true);
  expect(mockWrite.mock.calls[0][0].length).toBeLessThan(4096);
});
