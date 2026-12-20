import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { StageName, StoryStageName } from '../db/models/index.js';

export const DEFAULT_STAGE_QUEUE_NAME = 'yt-factory-stages';
export const DEFAULT_STORY_QUEUE_NAME = 'yt-factory-story';

export interface StageDispatchPayload {
  eventId: string;
  jobId: string;
  runId: string;
  stageRunId: string;
  stageName: StageName;
  workUnitKey: string;
  rewindEpoch: number;
}

export interface StoryStageDispatchPayload {
  eventId: string;
  seriesObjectId: string;
  seriesId: string;
  storyStageRunId: string;
  stageName: StoryStageName;
  workUnitKey: string;
  episodeNumber?: number;
  renderVersion: number;
  stageVersion: number;
}

/**
 * Creates a Redis connection configured safely for BullMQ workers and queues.
 */
export function createRedisConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy: (times: number) => Math.min(times * 250, 3000),
  });
}

/**
 * Creates a BullMQ Queue instance using a dedicated Redis connection.
 */
export function createStageQueue(
  redisConnection: Redis,
  queueName = DEFAULT_STAGE_QUEUE_NAME
): Queue<StageDispatchPayload> {
  return new Queue<StageDispatchPayload>(queueName, {
    connection: redisConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}

/**
 * Creates the dedicated BullMQ Queue for resumable 5-episode AI Animated Story Series stages.
 */
export function createStoryStageQueue(
  redisConnection: Redis,
  queueName = DEFAULT_STORY_QUEUE_NAME
): Queue<StoryStageDispatchPayload> {
  return new Queue<StoryStageDispatchPayload>(queueName, {
    connection: redisConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });
}
