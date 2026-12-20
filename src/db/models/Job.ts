import mongoose, { Document, Schema, Types } from 'mongoose';
import { TopicInput } from '../../types/pipeline.js';

export type JobStatus =
  | 'queued'
  | 'running'
  | 'paused_budget'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'cancelled';

export interface IJob extends Document {
  runId: string;
  workflowKey: string;
  topicId: Types.ObjectId;
  mode: 'mock' | 'live';
  status: JobStatus;
  currentStage: string;
  rewindEpoch: number;
  maxBudgetUsd: number;
  totalCostUsd: number;
  topicSnapshot: TopicInput;
  researchBrief?: Record<string, unknown>;
  outputSummary?: {
    storageProvider?: 'b2' | 'r2' | 'local_s3';
    storageBucket?: string;
    masterKey?: string;
    previewKey?: string;
    thumbnailKey?: string;
    subtitlesKey?: string;
    qaReportKey?: string;
    factCheckKey?: string;
    masterR2Key?: string;
    previewR2Key?: string;
    thumbnailR2Key?: string;
    subtitlesR2Key?: string;
    qaPassed?: boolean;
    masterDurationMs?: number;
  };
  lastError?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const JobSchema = new Schema<IJob>(
  {
    runId: { type: String, required: true, unique: true, index: true },
    workflowKey: { type: String, required: true, default: 'youtube_longform_v1' },
    topicId: { type: Schema.Types.ObjectId, ref: 'Topic', required: true, index: true },
    mode: { type: String, enum: ['mock', 'live'], required: true },
    status: {
      type: String,
      enum: ['queued', 'running', 'paused_budget', 'awaiting_approval', 'completed', 'failed', 'dead_letter', 'cancelled'],
      default: 'queued',
      index: true,
    },
    currentStage: { type: String, default: 'script' },
    rewindEpoch: { type: Number, default: 0 },
    maxBudgetUsd: { type: Number, required: true, default: 2.0 },
    totalCostUsd: { type: Number, required: true, default: 0 },
    topicSnapshot: { type: Schema.Types.Mixed, required: true },
    researchBrief: { type: Schema.Types.Mixed },
    outputSummary: {
      storageProvider: { type: String, enum: ['b2', 'r2', 'local_s3'] },
      storageBucket: { type: String },
      masterKey: { type: String },
      previewKey: { type: String },
      thumbnailKey: { type: String },
      subtitlesKey: { type: String },
      qaReportKey: { type: String },
      factCheckKey: { type: String },
      masterR2Key: { type: String },
      previewR2Key: { type: String },
      thumbnailR2Key: { type: String },
      subtitlesR2Key: { type: String },
      qaPassed: { type: Boolean },
      masterDurationMs: { type: Number },
    },
    lastError: { type: String },
    startedAt: { type: Date },
    completedAt: { type: Date },
  },
  { timestamps: true, collection: 'jobs' }
);

export const JobModel =
  (mongoose.models.Job as mongoose.Model<IJob> | undefined) ??
  mongoose.model<IJob>('Job', JobSchema);
