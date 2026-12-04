const { client } = require('../util/mongo.js');
const { pollBulkSubmitStatus } = require('../util/bulkSubmit');
const Queue = require('bee-queue');

console.log(`bulk-submit-status-worker-${process.pid}: Bulk Submit Status Worker Started!`);

const bulkSubmitStatusQueue = new Queue('bulkSubmitStatus', {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  activateDelayedJobs: true,
  removeOnSuccess: true
});

// Each Redis job polls the receiver once for the given tracking ID.
bulkSubmitStatusQueue.process(async job => {
  const { trackingId } = job.data;
  console.log(`bulk-submit-status-worker-${process.pid}: Processing Request: ${trackingId}`);
  await client.connect();
  try {
    await pollBulkSubmitStatus(trackingId);
    console.log(`bulk-submit-status-worker-${process.pid}: Finished Status Poll: ${trackingId}`);
  } finally {
    await client.close();
  }
});

bulkSubmitStatusQueue.on('failed', (job, error) => {
  console.error(`bulk-submit-status-worker-${process.pid}: Failed Status Poll: ${job.data.trackingId}`, error.message);
});
