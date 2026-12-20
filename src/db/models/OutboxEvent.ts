import mongoose, { Document, Schema, Types } from 'mongoose';

export type OutboxStatus = 'pending' | 'processing' | 'dispatched' | 'dead_letter';

export interface IOutboxEvent extends Document {
  eventId: string;
  eventType: string;
  targetQueue: string;
  jobId?: Types.ObjectId;
  stageRunId?: Types.ObjectId;
  seriesObjectId?: Types.ObjectId;
  storyStageRunId?: Types.ObjectId;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  relayWorkerId?: string | null;
  relayLeaseExpiresAt?: Date | null;
  availableAt: Date;
  dispatchedAt?: Date;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const OutboxEventSchema = new Schema<IOutboxEvent>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, default: 'stage.dispatch' },
    targetQueue: { type: String, default: 'yt-factory-stages', index: true },
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: false, index: true },
    stageRunId: { type: Schema.Types.ObjectId, ref: 'WorkflowStageRun', required: false, index: true },
    seriesObjectId: { type: Schema.Types.ObjectId, ref: 'StorySeries', required: false, index: true },
    storyStageRunId: { type: Schema.Types.ObjectId, ref: 'StoryStageRun', required: false, index: true },
    payload: { type: Schema.Types.Mixed, required: true },
    status: {
      type: String,
      enum: ['pending', 'processing', 'dispatched', 'dead_letter'],
      default: 'pending',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 10 },
    relayWorkerId: { type: String, default: null },
    relayLeaseExpiresAt: { type: Date, default: null },
    availableAt: { type: Date, default: () => new Date(), index: true },
    dispatchedAt: { type: Date },
    lastError: { type: String },
  },
  { timestamps: true, collection: 'outbox_events' }
);

OutboxEventSchema.index({ status: 1, availableAt: 1, relayLeaseExpiresAt: 1 }, { name: 'idx_outbox_poll' });

export const OutboxEventModel =
  (mongoose.models.OutboxEvent as mongoose.Model<IOutboxEvent> | undefined) ??
  mongoose.model<IOutboxEvent>('OutboxEvent', OutboxEventSchema);
