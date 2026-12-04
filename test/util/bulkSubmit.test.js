/* eslint jest/expect-expect: ["error", { "assertFunctionNames": ["expect", "expectStatusKickoffError", "expectMinimumPollingDelay", "expectPollingToStop"] }] */
const { randomUUID } = require('node:crypto');
const fastify = require('fastify');
const build = require('../../src/server/app');
const { db, client } = require('../../src/util/mongo');
const { BULKSTATUS_COMPLETED } = require('../../src/util/mongo.controller');
const { performBulkSubmit, pollBulkSubmitStatus } = require('../../src/util/bulkSubmit');
const { enqueueBulkSubmitStatus } = require('../../src/resources/bulkSubmitStatusQueue');
const exportQueue = require('../../src/resources/exportQueue');
const TokenManager = require('../../src/util/tokenManager');

jest.mock('../../src/resources/bulkSubmitStatusQueue', () => ({
  enqueueBulkSubmitStatus: jest.fn().mockResolvedValue(undefined)
}));

const submissions = db.collection('bulkSubmitStatuses');
const exportsCollection = db.collection('bulkExportStatuses');
const defaultFormat = 'application/fhir+ndjson';
const partialOutput = { resourceType: 'Patient', id: 'partial' };
const finalOutput = { resourceType: 'Patient', id: 'final' };
const outcome = { resourceType: 'OperationOutcome', issue: [] };

describe('$bulk-submit status-tracking', () => {
  const app = build();
  const mockDataConsumer = fastify();
  let mockDataConsumerBaseURL;
  let pollingUrl;
  let exportId;
  let requests;
  let submitStatus;
  let statusResponse;
  let pollResponse;

  beforeAll(async () => {
    mockDataConsumer.addContentTypeParser(
      'application/fhir+json',
      { parseAs: 'string' },
      mockDataConsumer.getDefaultJsonParser('error', 'error')
    );
    mockDataConsumer.addHook('preHandler', async request => {
      requests.push({
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: request.body
      });
    });
    mockDataConsumer.post('/fhir/$bulk-submit', (_, reply) => reply.code(submitStatus).send({}));
    mockDataConsumer.post('/fhir/$bulk-submit-status', (_, reply) => {
      return reply.code(statusResponse.status).headers(statusResponse.headers).send();
    });
    mockDataConsumer.get('/poll', (_, reply) =>
      reply.code(pollResponse.status).headers(pollResponse.headers).send(pollResponse.body)
    );
    mockDataConsumer.get('/partial.ndjson', (_, reply) =>
      reply.type(defaultFormat).send(JSON.stringify(partialOutput) + '\n')
    );
    mockDataConsumer.get('/final.ndjson', (_, reply) =>
      reply.type(defaultFormat).send(JSON.stringify(finalOutput) + '\n')
    );
    mockDataConsumer.get('/outcome.ndjson', (_, reply) =>
      reply.type(defaultFormat).send(JSON.stringify(outcome) + '\n')
    );
    const address = await mockDataConsumer.listen({ host: '127.0.0.1', port: 0 }); // Note: this is a real socket listener
    mockDataConsumerBaseURL = `${address}/fhir`;
    pollingUrl = `${address}/poll`;
    await client.connect();
  });

  beforeEach(() => {
    exportId = randomUUID();
    requests = [];
    submitStatus = 200;
    statusResponse = { status: 202, headers: { 'Content-Location': pollingUrl } };
    pollResponse = { status: 202, headers: {} };
    enqueueBulkSubmitStatus.mockClear();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await submissions.deleteMany({ bulkExportId: exportId });
    await exportsCollection.deleteOne({ id: exportId });
  });

  afterAll(async () => {
    await Promise.all([app.close(), mockDataConsumer.close(), client.close(), exportQueue.close()]);
  });

  const getSubmission = () => submissions.findOne({ bulkExportId: exportId });

  async function startPolling() {
    await performBulkSubmit(mockDataConsumerBaseURL, exportId);
    const submission = await getSubmission();
    expect(submission).toMatchObject({ phase: 'polling', pollingUrl });
    enqueueBulkSubmitStatus.mockClear();
    return submission._id;
  }

  test('starts status tracking from kickoff-import and downloads partial and final results', async () => {
    jest.spyOn(TokenManager, 'getToken').mockResolvedValue({ bearerToken: 'Bearer test-token' });
    await exportsCollection.insertOne({ id: exportId, status: BULKSTATUS_COMPLETED });

    const response = await app.inject({
      method: 'POST',
      url: `/bulkstatus/${exportId}/kickoff-import`,
      headers: { 'Content-Type': 'application/fhir+json' },
      payload: {
        resourceType: 'Parameters',
        parameter: [{ name: 'bulkSubmitEndpoint', valueUrl: `${mockDataConsumerBaseURL}/` }]
      }
    });

    expect(response.statusCode).toBe(200);
    const identity = [
      {
        name: 'submitter',
        valueIdentifier: {
          system: 'urn:ietf:rfc:3986',
          value: 'https://github.com/projecttacoma/bulk-export-server'
        }
      },
      { name: 'submissionId', valueString: exportId }
    ];
    expect(requests).toMatchObject([
      {
        method: 'POST',
        path: '/fhir/$bulk-submit',
        body: {
          resourceType: 'Parameters',
          parameter: expect.arrayContaining([
            { name: 'manifestUrl', valueUrl: `${process.env.BULK_BASE_URL}/bulkstatus/${exportId}` },
            ...identity
          ])
        }
      },
      {
        method: 'POST',
        path: '/fhir/$bulk-submit-status',
        headers: {
          'content-type': 'application/fhir+json',
          prefer: 'respond-async',
          authorization: 'Bearer test-token'
        },
        body: { resourceType: 'Parameters', parameter: identity }
      }
    ]);
    const submission = await getSubmission();
    expect(submission).toMatchObject({ phase: 'polling', pollingUrl, nextPollAt: expect.any(Date) });
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledTimes(1);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledWith(submission._id);
    enqueueBulkSubmitStatus.mockClear();

    const origin = new URL(pollingUrl).origin;
    pollResponse.body = {
      requiresAccessToken: true,
      output: [{ type: 'Patient', url: `${origin}/partial.ndjson` }]
    };
    await pollBulkSubmitStatus(submission._id);

    const inProgress = await getSubmission();
    expect(inProgress).toMatchObject({ phase: 'polling', nextPollAt: expect.any(Date) });
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledTimes(1);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledWith(submission._id, inProgress.nextPollAt);
    enqueueBulkSubmitStatus.mockClear();

    const outputFormat = 'application/ndjson';
    pollResponse = {
      status: 200,
      headers: {},
      body: {
        requiresAccessToken: false,
        outputFormat,
        output: [{ type: 'Patient', url: `${origin}/final.ndjson` }],
        outcome: [{ url: `${origin}/outcome.ndjson` }]
      }
    };
    await pollBulkSubmitStatus(submission._id);
    await pollBulkSubmitStatus(submission._id);

    expect(requests.slice(2)).toMatchObject([
      { method: 'GET', path: '/poll', headers: { accept: 'application/json', authorization: 'Bearer test-token' } },
      {
        method: 'GET',
        path: '/partial.ndjson',
        headers: { accept: defaultFormat, authorization: 'Bearer test-token' }
      },
      { method: 'GET', path: '/poll', headers: { accept: 'application/json' } },
      { method: 'GET', path: '/final.ndjson', headers: { accept: outputFormat } },
      { method: 'GET', path: '/outcome.ndjson', headers: { accept: outputFormat } }
    ]);
    expect(requests.slice(-2).map(request => request.headers.authorization)).toEqual([undefined, undefined]);
    const completed = await getSubmission();
    expect(completed).toMatchObject({ phase: 'completed', nextPollAt: null });
    expect(completed.requests.map(entry => entry.response.status)).toEqual([200, 202, 202, 200, 200, 200, 200]);
    expect(
      completed.requests.filter(entry => entry.request.url.endsWith('.ndjson')).map(entry => entry.response.data)
    ).toEqual([partialOutput, finalOutput, outcome]);
    expect(enqueueBulkSubmitStatus).not.toHaveBeenCalled();
  });

  test('does not start status tracking when the submit response is still pending', async () => {
    submitStatus = 202;

    const response = await performBulkSubmit(mockDataConsumerBaseURL, exportId);

    expect(response.status).toBe(202);
    expect(requests.map(request => request.path)).toEqual(['/fhir/$bulk-submit']);
    expect(await getSubmission()).toMatchObject({ phase: 'submitted' });
    expect(enqueueBulkSubmitStatus).not.toHaveBeenCalled();
  });

  async function expectStatusKickoffError(status, headers = {}) {
    statusResponse = { status, headers };

    const response = await performBulkSubmit(mockDataConsumerBaseURL, exportId);

    expect(response.status).toBe(200);
    expect(await getSubmission()).toMatchObject({
      phase: 'error',
      nextPollAt: null,
      error: { message: expect.stringContaining('Content-Location') },
      requests: [{ response: { status: 200 } }, { response: { status } }]
    });
    expect(enqueueBulkSubmitStatus).not.toHaveBeenCalled();
  }

  test('records a status kickoff error for HTTP 200 with Content-Location', async () => {
    await expectStatusKickoffError(200, { 'Content-Location': pollingUrl });
  });

  test('records a status kickoff error for HTTP 202 without Content-Location', async () => {
    await expectStatusKickoffError(202);
  });

  async function expectMinimumPollingDelay(retryAfter) {
    const trackingId = await startPolling();
    if (retryAfter !== undefined) pollResponse.headers['Retry-After'] = retryAfter;

    const beforePoll = Date.now();
    await pollBulkSubmitStatus(trackingId);
    const afterPoll = Date.now();

    const submission = await getSubmission();
    expect(submission.phase).toBe('polling');
    expect(submission.nextPollAt.getTime()).toBeGreaterThanOrEqual(beforePoll + 5000);
    expect(submission.nextPollAt.getTime()).toBeLessThanOrEqual(afterPoll + 5000);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledTimes(1);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledWith(trackingId, submission.nextPollAt);
  }

  test('uses a five-second delay on HTTP 202 with missing Retry-After', async () => {
    await expectMinimumPollingDelay();
  });

  test('uses a five-second delay on HTTP 202 with invalid Retry-After', async () => {
    await expectMinimumPollingDelay('invalid');
  });

  test('uses a five-second delay on HTTP 202 with Retry-After under five seconds', async () => {
    await expectMinimumPollingDelay('1');
  });

  test('honors a future HTTP date in Retry-After on HTTP 202', async () => {
    const trackingId = await startPolling();
    const retryAfter = new Date(Date.now() + 60_000).toUTCString();
    pollResponse.headers['Retry-After'] = retryAfter;

    await pollBulkSubmitStatus(trackingId);

    const nextPollAt = new Date(retryAfter);
    expect(await getSubmission()).toMatchObject({ phase: 'polling', nextPollAt });
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledTimes(1);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledWith(trackingId, nextPollAt);
  });

  test('records HTTP 429 and reschedules using Retry-After in seconds', async () => {
    const trackingId = await startPolling();
    pollResponse = { status: 429, headers: { 'Retry-After': '20' }, body: { resourceType: 'OperationOutcome' } };

    const beforePoll = Date.now();
    await pollBulkSubmitStatus(trackingId);
    const afterPoll = Date.now();

    const submission = await getSubmission();
    expect(submission.phase).toBe('polling');
    expect(submission.nextPollAt.getTime()).toBeGreaterThanOrEqual(beforePoll + 20_000);
    expect(submission.nextPollAt.getTime()).toBeLessThanOrEqual(afterPoll + 20_000);
    expect(submission.requests.at(-1)).toMatchObject({
      response: { status: 429, data: pollResponse.body },
      error: { message: expect.stringContaining('429') }
    });
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledTimes(1);
    expect(enqueueBulkSubmitStatus).toHaveBeenCalledWith(trackingId, submission.nextPollAt);
  });

  async function expectPollingToStop(status) {
    const trackingId = await startPolling();
    pollResponse.status = status;

    await pollBulkSubmitStatus(trackingId);

    const submission = await getSubmission();
    expect(submission).toMatchObject({
      phase: 'error',
      nextPollAt: null,
      error: { message: expect.stringContaining(String(status)) }
    });
    expect(submission.requests.at(-1).response.status).toBe(status);
    expect(enqueueBulkSubmitStatus).not.toHaveBeenCalled();
  }

  test('stops polling and records the error after HTTP 204', async () => {
    await expectPollingToStop(204);
  });

  test('stops polling and records the error after HTTP 500', async () => {
    await expectPollingToStop(500);
  });
});
