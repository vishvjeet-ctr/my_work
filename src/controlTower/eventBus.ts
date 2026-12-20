import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import mongoose from 'mongoose';
import {
  ExecutionEventModel,
  ExecutionEventSeverity,
  IExecutionEvent,
} from '../db/models/index.js';
import { logger } from '../utils/logger.js';
import { sanitizeForControlTower, sanitizeStringForControlTower } from './redactor.js';

export const CONTROL_TOWER_REDIS_CHANNEL = 'ct:events';

export interface ControlTowerStreamEvent {
  eventId: string;
  sequence: number;
  timestamp: string;
  eventType: string;
  severity: ExecutionEventSeverity;
  runId: string;
  parentRunId?: string;
  workflowId?: string;
  agentId?: string;
  stageId?: string;
  toolCallId?: string;
  workerId?: string;
  provider?: string;
  modelName?: string;
  correlationId?: string;
  durationMs?: number;
  status?: string;
  retryAttempt?: number;
  inputSummary?: string;
  outputSummary?: string;
  sanitizedPayload?: Record<string, unknown>;
  b2ArtifactKey?: string;
  costUsd?: number;
  usage?: Record<string, unknown>;
  errorClassification?: string;
  errorMessage?: string;
  recoverySuggestion?: string;
}

export type EmitExecutionEventInput = Omit<
  ControlTowerStreamEvent,
  'eventId' | 'sequence' | 'timestamp'
> & {
  eventId?: string;
  timestamp?: Date | string;
  persist?: boolean;
};

/**
 * Real-time execution telemetry bus combining:
 * - Deterministic secret redaction on every payload
 * - Monotonic sequence IDs + eventId deduplication
 * - Durable MongoDB ExecutionEvent persistence (for non-ephemeral events)
 * - Redis pub/sub cross-process fanout
 * - Bounded in-memory replay + Mongo fallback for SSE `Last-Event-ID`
 */
export class ControlTowerEventBus extends EventEmitter {
  private sequence = Date.now() * 100;
  private readonly seenIds = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly replayBuffer: ControlTowerStreamEvent[] = [];
  private readonly maxReplaySize = 500;
  private readonly maxSeenSize = 2000;
  private redisPub: Redis | null = null;
  private redisSub: Redis | null = null;
  private closed = false;

  attachRedis(pub: Redis, sub?: Redis): void {
    this.redisPub = pub;
    if (sub && sub !== this.redisSub) {
      this.redisSub = sub;
      void sub.subscribe(CONTROL_TOWER_REDIS_CHANNEL).catch((err) => {
        logger.warn({ err: String(err) }, 'ControlTowerEventBus Redis subscribe failed');
      });
      sub.on('message', (channel, raw) => {
        if (channel !== CONTROL_TOWER_REDIS_CHANNEL || this.closed) return;
        try {
          const parsed = JSON.parse(raw) as ControlTowerStreamEvent;
          if (!parsed?.eventId || this.isDuplicate(parsed.eventId)) return;
          this.rememberAndFanOut(sanitizeForControlTower(parsed));
        } catch {
          // Ignore malformed pub/sub payloads
        }
      });
    }
  }

  private isDuplicate(eventId: string): boolean {
    return this.seenIds.has(eventId);
  }

  private rememberAndFanOut(evt: ControlTowerStreamEvent): void {
    if (this.seenIds.has(evt.eventId)) return;
    this.seenIds.add(evt.eventId);
    this.seenOrder.push(evt.eventId);
    if (this.seenOrder.length > this.maxSeenSize) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenIds.delete(oldest);
    }

    this.replayBuffer.push(evt);
    if (this.replayBuffer.length > this.maxReplaySize) {
      this.replayBuffer.shift();
    }

    this.emit('event', evt);
  }

  /**
   * Emits a fully sanitized telemetry event, persists to Mongo when connected,
   * fans out locally to SSE subscribers, and publishes to Redis when attached.
   */
  async publish(input: EmitExecutionEventInput): Promise<ControlTowerStreamEvent> {
    const eventId = input.eventId ?? `ct_evt_${Date.now()}_${randomUUID().slice(0, 8)}`;
    if (this.isDuplicate(eventId)) {
      const existing = this.replayBuffer.find((e) => e.eventId === eventId);
      if (existing) return existing;
    }

    this.sequence += 1;
    const seq = this.sequence;
    const tsIso =
      input.timestamp instanceof Date
        ? input.timestamp.toISOString()
        : typeof input.timestamp === 'string'
          ? input.timestamp
          : new Date().toISOString();

    const evt: ControlTowerStreamEvent = {
      eventId,
      sequence: seq,
      timestamp: tsIso,
      eventType: input.eventType,
      severity: input.severity,
      runId: input.runId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      ...(input.workflowId ? { workflowId: input.workflowId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.stageId ? { stageId: input.stageId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.workerId ? { workerId: input.workerId } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.modelName ? { modelName: input.modelName } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.retryAttempt !== undefined ? { retryAttempt: input.retryAttempt } : {}),
      ...(input.inputSummary
        ? { inputSummary: sanitizeStringForControlTower(input.inputSummary, 1000) }
        : {}),
      ...(input.outputSummary
        ? { outputSummary: sanitizeStringForControlTower(input.outputSummary, 1000) }
        : {}),
      ...(input.sanitizedPayload
        ? { sanitizedPayload: sanitizeForControlTower(input.sanitizedPayload) }
        : {}),
      ...(input.b2ArtifactKey ? { b2ArtifactKey: input.b2ArtifactKey } : {}),
      ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
      ...(input.usage ? { usage: sanitizeForControlTower(input.usage) } : {}),
      ...(input.errorClassification ? { errorClassification: input.errorClassification } : {}),
      ...(input.errorMessage
        ? { errorMessage: sanitizeStringForControlTower(input.errorMessage, 1200) }
        : {}),
      ...(input.recoverySuggestion ? { recoverySuggestion: input.recoverySuggestion } : {}),
    };

    const shouldPersist = input.persist !== false && evt.severity !== 'DEBUG';
    if (shouldPersist && mongoose.connection.readyState === 1) {
      await ExecutionEventModel.updateOne(
        { eventId: evt.eventId },
        {
          $setOnInsert: {
            ...evt,
            timestamp: new Date(evt.timestamp),
          },
        },
        { upsert: true }
      ).catch((err) => {
        logger.warn({ err: String(err), eventId: evt.eventId }, 'Failed to persist ExecutionEvent');
      });
    }

    this.rememberAndFanOut(evt);

    if (this.redisPub && this.redisPub.status === 'ready') {
      void this.redisPub
        .publish(CONTROL_TOWER_REDIS_CHANNEL, JSON.stringify(evt))
        .catch(() => undefined);
    }

    return evt;
  }

  /**
   * Replays missed events for SSE `Last-Event-ID` reconnection from in-memory ring buffer
   * and falls back to MongoDB when the gap exceeds buffer capacity.
   */
  async getReplaySince(
    lastSequence: number,
    filters?: { runId?: string; agentId?: string; severity?: string }
  ): Promise<ControlTowerStreamEvent[]> {
    const matches = (e: ControlTowerStreamEvent): boolean => {
      if (e.sequence <= lastSequence) return false;
      if (filters?.runId && e.runId !== filters.runId) return false;
      if (filters?.agentId && e.agentId !== filters.agentId) return false;
      if (filters?.severity && e.severity !== filters.severity) return false;
      return true;
    };

    const earliestInBuffer = this.replayBuffer[0]?.sequence ?? Number.MAX_SAFE_INTEGER;
    if (lastSequence >= earliestInBuffer || mongoose.connection.readyState !== 1) {
      return this.replayBuffer.filter(matches);
    }

    const query: Record<string, unknown> = { sequence: { $gt: lastSequence } };
    if (filters?.runId) query.runId = filters.runId;
    if (filters?.agentId) query.agentId = filters.agentId;
    if (filters?.severity) query.severity = filters.severity;

    const docs = (await ExecutionEventModel.find(query)
      .sort({ sequence: 1 })
      .limit(250)
      .lean()) as unknown as IExecutionEvent[];

    return docs.map((d) => ({
      eventId: d.eventId,
      sequence: d.sequence,
      timestamp: new Date(d.timestamp).toISOString(),
      eventType: d.eventType,
      severity: d.severity,
      runId: d.runId,
      parentRunId: d.parentRunId,
      workflowId: d.workflowId,
      agentId: d.agentId,
      stageId: d.stageId,
      toolCallId: d.toolCallId,
      workerId: d.workerId,
      provider: d.provider,
      modelName: d.modelName,
      correlationId: d.correlationId,
      durationMs: d.durationMs,
      status: d.status,
      retryAttempt: d.retryAttempt,
      inputSummary: d.inputSummary,
      outputSummary: d.outputSummary,
      sanitizedPayload: d.sanitizedPayload,
      b2ArtifactKey: d.b2ArtifactKey,
      costUsd: d.costUsd,
      usage: d.usage,
      errorClassification: d.errorClassification,
      errorMessage: d.errorMessage,
      recoverySuggestion: d.recoverySuggestion,
    }));
  }

  getBufferSnapshot(limit = 40): ControlTowerStreamEvent[] {
    return this.replayBuffer.slice(-limit);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.removeAllListeners();
    if (this.redisSub) {
      await this.redisSub.unsubscribe(CONTROL_TOWER_REDIS_CHANNEL).catch(() => undefined);
    }
  }
}

export const controlTowerBus = new ControlTowerEventBus();
