import { Queue } from 'bullmq';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { OutboxEventModel } from '../db/models/index.js';
import { DEFAULT_STAGE_QUEUE_NAME, StageDispatchPayload } from '../queue/bullmq.js';
import { logger } from '../utils/logger.js';

export interface OutboxRelayOptions<TPayload = StageDispatchPayload> {
  queue: Queue<TPayload>;
  targetQueue?: string;
  pollIntervalMs?: number;
  leaseMs?: number;
  relayId?: string;
  /**
   * Optional test seam invoked AFTER publishing to BullMQ and BEFORE marking dispatched in MongoDB.
   * Throwing or simulating process death here tests transactional outbox recovery safely.
   */
  beforeMarkDispatched?: (eventId: string, payload: TPayload) => Promise<void> | void;
}

/**
 * Reliably polls pending/expired OutboxEvent documents and pushes them to BullMQ with stable jobIds,
 * enforcing at-least-once queue delivery backed by MongoDB relay leases.
 */
export class OutboxRelay<TPayload = StageDispatchPayload> {
  private readonly relayId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly targetQueueFilter: Record<string, unknown>;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inTick = false;

  constructor(private readonly options: OutboxRelayOptions<TPayload>) {
    this.relayId = options.relayId ?? `relay_${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 300;
    this.leaseMs = options.leaseMs ?? 15_000;
    this.targetQueueFilter =
      options.targetQueue && options.targetQueue !== DEFAULT_STAGE_QUEUE_NAME
        ? { targetQueue: options.targetQueue }
        : {
            $or: [
              { targetQueue: options.targetQueue ?? DEFAULT_STAGE_QUEUE_NAME },
              { targetQueue: { $exists: false } },
              { targetQueue: null },
            ],
          };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      if (this.running) void this.tick();
    }, this.pollIntervalMs);
    void this.tick();
    logger.info({ relayId: this.relayId, pollIntervalMs: this.pollIntervalMs }, 'OutboxRelay started');
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    while (this.inTick) {
      await new Promise((r) => setTimeout(r, 25));
    }
    logger.info({ relayId: this.relayId }, 'OutboxRelay stopped');
  }

  /**
   * Drains due outbox events once. Callable both manually (`await relay.tick()`) and via timer.
   */
  async tick(): Promise<number> {
    if (this.inTick || mongoose.connection.readyState !== 1) return 0;
    this.inTick = true;
    let dispatchedCount = 0;

    try {
      while (mongoose.connection.readyState === 1) {
        const now = new Date();
        let claim;
        try {
          claim = await OutboxEventModel.findOneAndUpdate(
            {
              $and: [
                this.targetQueueFilter,
                {
                  $or: [
                    { status: 'pending', availableAt: { $lte: now } },
                    { status: 'processing', relayLeaseExpiresAt: { $lte: now } },
                  ],
                },
              ],
            },
            {
              $set: {
                status: 'processing',
                relayWorkerId: this.relayId,
                relayLeaseExpiresAt: new Date(now.getTime() + this.leaseMs),
              },
              $inc: { attempts: 1 },
            },
            { sort: { availableAt: 1, createdAt: 1 }, returnDocument: 'after' }
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.warn({ relayId: this.relayId, err: message }, 'OutboxRelay poll query failed');
          break;
        }

        if (!claim) {
          break;
        }

        const payload = claim.payload as unknown as TPayload;

        try {
          await (this.options.queue as Queue<unknown>).add(claim.eventType, payload, {
            jobId: claim.eventId,
          });

          if (this.options.beforeMarkDispatched) {
            await this.options.beforeMarkDispatched(claim.eventId, payload);
          }

          await OutboxEventModel.updateOne(
            { _id: claim._id, relayWorkerId: this.relayId },
            {
              $set: {
                status: 'dispatched',
                dispatchedAt: new Date(),
                relayLeaseExpiresAt: null,
                relayWorkerId: null,
              },
            }
          );

          dispatchedCount++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const exhausted = claim.attempts >= claim.maxAttempts;
          await OutboxEventModel.updateOne(
            { _id: claim._id },
            {
              $set: {
                status: exhausted ? 'dead_letter' : 'pending',
                availableAt: new Date(Date.now() + Math.min(30_000, claim.attempts * 1000)),
                relayLeaseExpiresAt: null,
                relayWorkerId: null,
                lastError: message,
              },
            }
          );
          logger.error({ eventId: claim.eventId, err: message, exhausted }, 'OutboxRelay dispatch error');
          if (this.options.beforeMarkDispatched) {
            // Stop tick cleanly when crash hook throws during tests
            break;
          }
        }
      }
    } finally {
      this.inTick = false;
    }

    return dispatchedCount;
  }
}
