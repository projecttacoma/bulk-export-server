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

// Submit a completed export, then start status tracking on the same receiver.
async function performBulkSubmit(bulkSubmitEndpoint, bulkExportId) {
  const receiverBaseUrl = bulkSubmitEndpoint.replace(/\/+$/, ''); // remove trailing slash, if any
  const client = new FHIRClient(receiverBaseUrl);
  const submission = {
    _id: uuidv4(),
    bulkExportId,
    receiverBaseUrl,
    submitter: SUBMITTER_IDENTIFIER,
    submissionId: bulkExportId,
    phase: 'submitting',
    createdAt: new Date()
  };
  await BULK_SUBMIT_STATUS_COLLECTION.insertOne(submission);

  let response;
  try {
    response = await client.post(receiverBaseUrl + '/$bulk-submit', constructParameters(submission));
  } catch (error) {
    await recordFailure(submission._id, 'submit-failed', error);
    throw error;
  }

  await updateSubmission(submission._id, { phase: 'submitted', submitStatus: response.status });
  if (response.status === 200) {
    // TODO: should this happen here, or in the caller of this function?
    await performBulkSubmitStatus(submission, client);
  }
  return response;
}

const identityParameters = ({ submitter, submissionId }) => [
  { name: 'submitter', valueIdentifier: submitter },
  { name: 'submissionId', valueString: submissionId }
];

const constructParameters = submission => ({
  resourceType: 'Parameters',
  parameter: [
    {
      name: 'manifestUrl',
      valueUrl: process.env.BULK_BASE_URL + '/bulkstatus/' + submission.bulkExportId
    },
    {
      name: 'submissionStatus',
      valueCoding: { system: 'http://hl7.org/fhir/event-status', code: 'completed' }
    },
    ...identityParameters(submission),
    { name: 'fhirBaseUrl', valueUrl: process.env.BULK_BASE_URL }
  ]
});

// Request an async status report and save the polling URL before enqueueing the first poll.
async function performBulkSubmitStatus(submission, client) {
  const { _id, receiverBaseUrl } = submission;
  try {
    const response = await client.post(
      receiverBaseUrl + '/$bulk-submit-status',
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
    await recordFailure(_id, 'status-kickoff-failed', e);
  }
}

async function pollBulkSubmitStatus(trackingId) {
  const submission = await BULK_SUBMIT_STATUS_COLLECTION.findOne({ _id: trackingId, phase: 'polling' });
  if (!submission) return;

  try {
    const { receiverBaseUrl, pollingUrl } = submission;
    const response = await new FHIRClient(receiverBaseUrl).get(pollingUrl, {
      headers: { Accept: 'application/json' }
    });

    if (response.status === 202) {
      // Still processing
      const retryAfter = response.headers?.['retry-after'];
      const nextPollAt = pollAgainAt(retryAfter);

      const xProgressHeader = response.headers?.['x-progress'];
      const partialManifest = response.data;

      const statusUpdateState = { nextPollAt };
      let fetchedResults = null;
      if (partialManifest) {
        statusUpdateState['partialManifest'] = partialManifest;
        fetchedResults = await fetchBulkSubmitResponse(receiverBaseUrl, partialManifest);
      }

      if (xProgressHeader) {
        statusUpdateState['progress'] = xProgressHeader;
      }

      await updateSubmission(trackingId, statusUpdateState, fetchedResults);
      await enqueueBulkSubmitStatus(trackingId, nextPollAt);
    } else if (response.status === 200) {
      // All processing complete
      const manifest = response.data;
      const fetchedResults = await fetchBulkSubmitResponse(receiverBaseUrl, manifest);
      await updateSubmission(
        trackingId,
        { phase: 'completed', manifest, expires: response.headers?.expires, nextPollAt: null },
        fetchedResults
      );
    } else {
      throw new Error('Unexpected HTTP ' + response.status + ' from the status endpoint.');
    }
  } catch (error) {
    await recordFailure(trackingId, 'poll-failed', error);
  }
}

// download one manifest's output and outcome files
async function fetchBulkSubmitResponse(baseURL, manifest) {
  const client = manifest.requiresAccessToken ? new FHIRClient(baseURL) : axios;
  const headers = { Accept: manifest.outputFormat ?? 'application/fhir+ndjson' };
  const download = async file => {
    // NOTE: the client may be a FHIRClient configured for a specific baseURL, where the file URL is somewhere else.
    // In a production application, this should be limited to only the same origin, or a preconfigured list of known good origins per baseURL.
    const { data } = await client.get(file.url, { headers });
    return { ...file, data };
  };

  const outputs = await Promise.all((manifest.output ?? []).map(download));
  // optional manifest.output fields not currently used:
  // type, continuesInFile, count, fileSize, manifestUrl
  const outcomes = await Promise.all((manifest.outcome ?? []).map(download));
  // other manifest.outcome fields not currently used:
  // manifestUrl(required), count, fileSize, countSeverity{code, count}

  // other manifest fields not currently used:
  // manifestType, transactionTime, outputOrganizedBy, outputOrganizedByDetail, deleted, link

  return { manifest, outputs, outcomes };
}

// Append each manifest and its files so later polls preserve earlier results.
function updateSubmission(_id, changes, batch) {
  return BULK_SUBMIT_STATUS_COLLECTION.updateOne(
    { _id },
    {
      $set: { ...changes, updatedAt: new Date() },
      ...(batch && { $push: { resultBatches: batch } })
    }
  );
}

function recordFailure(trackingId, phase, error) {
  const response = error.cause?.response ?? error.response;
  return updateSubmission(trackingId, {
    phase,
    nextPollAt: null,
    error: response ? { status: response.status, outcome: response.data } : { message: error.message }
  });
}

function pollAgainAt(retryAfter) {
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
}

module.exports = { performBulkSubmit, pollBulkSubmitStatus };
