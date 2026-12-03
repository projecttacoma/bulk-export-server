const FHIRClient = require('./fhirClient');
const axios = require('axios');
const { db } = require('./mongo');
const { v4: uuidv4 } = require('uuid');
const { enqueueBulkSubmitStatus } = require('../resources/bulkSubmitStatusQueue');

const BULK_SUBMIT_STATUS_COLLECTION = db.collection('bulkSubmitStatuses');

// "The submitter SHALL match a system and value specified by the Data Consumer
// (coordinated out-of-band or in an implementation guide specific to a use case)."
// For proof-of-concept, just identify as bulk-export-server.
const SUBMITTER_IDENTIFIER = {
  system: 'urn:ietf:rfc:3986',
  value: 'https://github.com/projecttacoma/bulk-export-server'
};

/**
 * Invoke the $bulk-submit operation to submit the given bulk export content to the given endpoint.
 * @param {string} bulkSubmitEndpoint Base URL for the FHIR server to invoke $bulk-submit on
 * @param {string} bulkExportId Identifier for the bulk export to submit
 * @return response object from the $bulk-submit call
 */
const performBulkSubmit = async (bulkSubmitEndpoint, bulkExportId) => {
  const dataConsumerBaseUrl = bulkSubmitEndpoint.replace(/\/+$/, ''); // remove trailing slash, if any
  const submission = {
    _id: uuidv4(), // mongo primary key
    bulkExportId,
    dataConsumerBaseUrl,
    submitter: SUBMITTER_IDENTIFIER,
    submissionId: bulkExportId,
    phase: 'submitting',
    createdAt: new Date()
  };
  await BULK_SUBMIT_STATUS_COLLECTION.insertOne(submission);

  const client = new DBLoggingFHIRClient(submission._id, dataConsumerBaseUrl);
  let response;
  try {
    response = await client.post(dataConsumerBaseUrl + '/$bulk-submit', constructParameters(submission));
  } catch (error) {
    await updateWithError(submission._id, error);
    throw error;
  }

  await updateSubmission(submission._id, { phase: 'submitted' });
  if (response.status === 200) {
    // TODO: should this happen here, or in the caller of this function?
    await performBulkSubmitStatus(submission, client);
  }
  return response;
};

const identityParameters = ({ submitter, submissionId }) => [
  { name: 'submitter', valueIdentifier: submitter },
  { name: 'submissionId', valueString: submissionId }
];

const constructParameters = submission => ({
  resourceType: 'Parameters',
  parameter: [
    {
      name: 'manifestUrl',
      valueUrl: `${process.env.BULK_BASE_URL}/bulkstatus/${submission.bulkExportId}`
    },
    {
      name: 'submissionStatus',
      valueCoding: { system: 'http://hl7.org/fhir/event-status', code: 'completed' }
    },
    ...identityParameters(submission),
    { name: 'fhirBaseUrl', valueUrl: process.env.BULK_BASE_URL }
  ]
});

// Invoke the $bulk-submit-status operation to start a tracking loop for the completed $bulk-submit
const performBulkSubmitStatus = async (submission, client) => {
  const { _id, dataConsumerBaseUrl } = submission;
  try {
    const response = await client.post(
      dataConsumerBaseUrl + '/$bulk-submit-status',
      {
        resourceType: 'Parameters',
        parameter: identityParameters(submission)
      },
      { headers: { Prefer: 'respond-async' } }
    );
    if (response.status !== 202 || !response.headers?.['content-location']) {
      throw new Error('Expected HTTP 202 and a Content-Location URL.');
    }

    const pollingUrl = response.headers['content-location'];
    await updateSubmission(_id, { phase: 'polling', pollingUrl, nextPollAt: new Date() });

    await enqueueBulkSubmitStatus(_id);
  } catch (e) {
    await updateWithError(_id, e);
  }
};

/**
 * GET the polling URL associated with the given bulk-submission, and handle its response.
 * @param {string} _id Persistent identifier for the bulk-submission
 */
const pollBulkSubmitStatus = async _id => {
  const submission = await BULK_SUBMIT_STATUS_COLLECTION.findOne({ _id, phase: 'polling' });
  if (!submission) return;

  try {
    const { dataConsumerBaseUrl, pollingUrl } = submission;
    const client = new DBLoggingFHIRClient(_id, dataConsumerBaseUrl);
    const response = await client.get(pollingUrl, {
      headers: { Accept: 'application/json' }
    });

    if (response.status === 202) {
      // still In-Progress
      // https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---in-progress-status
      const partialManifest = response.data;
      if (partialManifest) {
        await fetchBulkSubmitResponse(client, partialManifest);
      }

      const retryAfter = response.headers?.['retry-after'];
      const nextPollAt = pollAgainAt(retryAfter);
      // the request was already logged so just enqueue the next poll
      await enqueueBulkSubmitStatus(_id, nextPollAt);

    } else if (response.status === 200) {
      // processing complete
      // https://hl7.org/fhir/uv/bulkdata/4.0.0-202609-ballot/en/submit.html#response---complete-status
      const manifest = response.data;
      await fetchBulkSubmitResponse(client, manifest);
      await updateSubmission(_id, { phase: 'completed', nextPollAt: null } );
    } else {
      throw new Error('Unexpected HTTP ' + response.status + ' from the status endpoint.');
    }
  } catch (error) {
    // TODO 1 : error 429 = too many requests.

    // TODO 2: the inferno bulk data test kit will return a 500 error if polled between the 2 "User Action Required" steps of the sequence.
    // this prevents fetching the final manifest in the end step.
    // theoretically this should stop processing, but for testing purposes, comment the "updateWithError" line and uncomment the "enqueueBulkSubmitStatus" line
    await updateWithError(_id, error);
    // await enqueueBulkSubmitStatus(_id, Date.now() + 5000); // wait 5 seconds and try again
  }
};

// download one manifest's output and outcome files
const fetchBulkSubmitResponse = async (fhirClient, manifest) => {
  const client = manifest.requiresAccessToken ? fhirClient : axios; // TODO: integrate the non-token branch into DBLoggingFHIRClient
  const headers = { Accept: manifest.outputFormat ?? 'application/fhir+ndjson' };
  const download = async file => {
    // NOTE: the client may be a FHIRClient configured for a specific baseURL, where the file URL is somewhere else.
    // In a production application, this should be limited to only the same origin, or a preconfigured list of known good origins per baseURL.
    const { data } = await client.get(file.url, { headers });
    return { ...file, data };
  };

  // For now, just download the files, these requests will be stored in the DB via the logging fhirclient.
  await Promise.all((manifest.output ?? []).map(download));
  // optional manifest.output fields not currently used:
  // type, continuesInFile, count, fileSize, manifestUrl
  await Promise.all((manifest.outcome ?? []).map(download));
  // other manifest.outcome fields not currently used:
  // manifestUrl(required), count, fileSize, countSeverity{code, count}

  // other manifest fields not currently used:
  // manifestType, transactionTime, outputOrganizedBy, outputOrganizedByDetail, deleted, link
};

const updateSubmission = (_id, changes) => {
  return BULK_SUBMIT_STATUS_COLLECTION.updateOne(
    { _id },
    {
      $set: { ...changes, updatedAt: new Date() }
    }
  );
};

const updateWithError = async (_id, e) => {
  await updateSubmission(_id, { phase: 'error', error: sanitizedError(e), nextPollAt: null } );
}

const pollAgainAt = retryAfter => {
  // TODO: exponential backoff?
  const now = Date.now();

  if (retryAfter == null) {
    return new Date(now + 5000);
  }

  let retryAt;
  // Retry-After can be seconds or an HTTP date
  if (/^\d+$/.test(retryAfter)) {
    // numeric
    retryAt = now + Number(retryAfter) * 1000;
  } else {
    retryAt = Date.parse(retryAfter);
  }

  if (!Number.isFinite(retryAt) || retryAt < now) {
    return new Date(now + 5000);
  }
  return new Date(retryAt);
};

const sanitizedResponse = (response) => {
  if (!response) return null;
  // keep only the relevant fields. putting in a raw Response can cause serialization errors
  return { status: response.status, headers: response.headers, data: response.data };
}

const sanitizedError = (e) => {
  if (!e) return null;
  // keep only the relevant fields. putting in a raw Error can cause serialization errors
  return { message: e.message };
}

class DBLoggingFHIRClient extends FHIRClient {
  _id;
  constructor(_id, baseUrl, logger = console) {
    super(baseUrl, logger);
    this._id = _id;
  }
  async request(config, retried = false) {
    const requestedAt = Date.now();
    try {
      const response = await super.request(config, retried);
      await this.insert(requestedAt, config, response, null);
      return response;
    } catch (error) {
      const response = error.cause?.response ?? error.response; // try to extract a response from the AxiosError
      await this.insert(requestedAt, config, response, error);
      throw error;
    }
  }

  async insert(requestedAt, request, response, error) {
    await BULK_SUBMIT_STATUS_COLLECTION.updateOne(
      { _id: this._id },
      {
        $push: {
          requests: { 
            requestedAt,
            short: `${request.method} ${request.url}`,
            request, 
            response: sanitizedResponse(response), 
            error: sanitizedError(error) }
        }
      }
    );
  }
}

module.exports = { performBulkSubmit, pollBulkSubmitStatus };
