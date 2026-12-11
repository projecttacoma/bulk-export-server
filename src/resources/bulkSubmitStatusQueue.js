// Setup for queue which pushes jobs to Redis
const Queue = require('bee-queue');

const queueOptions = {
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379
  },
  removeOnSuccess: true,
  isWorker: false
};

let bulkSubmitStatusQueue;

function enqueueBulkSubmitStatus(trackingId, nextPollAt = new Date()) {
  if (!bulkSubmitStatusQueue) {
    bulkSubmitStatusQueue = new Queue('bulkSubmitStatus', queueOptions);
    bulkSubmitStatusQueue.on('error', err => console.log('queue error: ', err));
  }
  return bulkSubmitStatusQueue.createJob({ trackingId }).delayUntil(nextPollAt).save();
}

module.exports = { enqueueBulkSubmitStatus };
