import mongoose, { Document, Schema, Types } from 'mongoose';

export type StoryStageName =
  | 'story_research'
  | 'trend_analysis'
  | 'story_bible'
  | 'fact_check'
  | 'character_refs'
  | 'episode_scene_plan'
  | 'episode_images'
  | 'episode_audio'
  | 'episode_animation'
  | 'episode_render'
  | 'episode_qa'
  | 'series_continuity_qa'
  | 'telegram_dispatch';

export type StoryStageRunStatus =
  | 'pending'
  | 'queued'
  | 'leased'
  | 'running'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'superseded';

export interface IStoryStageRun extends Document {
  seriesObjectId: Types.ObjectId;
  seriesId: string;
  episodeNumber?: number;
  renderVersion: number;
  stageName: StoryStageName;
  workUnitKey: string;
  stageVersion: number;
  status: StoryStageRunStatus;
  attempt: number;
  maxAttempts: number;
  workerId?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: Date | null;
  lastHeartbeatAt?: Date | null;
  idempotencyKey: string;
  artifactRefs?: Record<string, unknown>;
  errorMessage?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const StoryStageRunSchema = new Schema<IStoryStageRun>(
  {
    seriesObjectId: { type: Schema.Types.ObjectId, ref: 'StorySeries', required: true, index: true },
    seriesId: { type: String, required: true, index: true },
    episodeNumber: { type: Number },
    renderVersion: { type: Number, required: true, default: 1 },
    stageName: {
      type: String,
      enum: [
        'story_research',
        'trend_analysis',
        'story_bible',
        'fact_check',
        'character_refs',
        'episode_scene_plan',
        'episode_images',
        'episode_audio',
        'episode_animation',
        'episode_render',
        'episode_qa',
        'series_continuity_qa',
        'telegram_dispatch',
      ],
      required: true,
    },
    workUnitKey: { type: String, required: true, default: 'main' },
    stageVersion: { type: Number, required: true, default: 0 },
    status: {
      type: String,
      enum: ['pending', 'queued', 'leased', 'running', 'completed', 'failed', 'dead_letter', 'superseded'],
      required: true,
      default: 'queued',
      index: true,
    },
    attempt: { type: Number, required: true, default: 0 },
    maxAttempts: { type: Number, required: true, default: 3 },
    workerId: { type: String, default: null },
    leaseToken: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null },
    lastHeartbeatAt: { type: Date, default: null },
    idempotencyKey: { type: String, required: true, unique: true },
    artifactRefs: { type: Schema.Types.Mixed },
    errorMessage: { type: String },
    startedAt: { type: Date },
    completedAt: { type: Date },
  },
  { timestamps: true, collection: 'story_stage_runs' }
);

// Prevent two workers from ever holding or queuing an active run for the same series stage & work unit
StoryStageRunSchema.index(
  { seriesObjectId: 1, stageName: 1, workUnitKey: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['queued', 'leased', 'running'] } },
    name: 'uniq_active_story_stage_unit',
  }
);

StoryStageRunSchema.index({ status: 1, leaseExpiresAt: 1 }, { name: 'idx_story_stage_lease_recovery' });

export const StoryStageRunModel =
  (mongoose.models.StoryStageRun as mongoose.Model<IStoryStageRun> | undefined) ??
  mongoose.model<IStoryStageRun>('StoryStageRun', StoryStageRunSchema);
