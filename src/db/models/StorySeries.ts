import mongoose, { Document, Schema, Types } from 'mongoose';

export type SeriesProductionStatus =
  | 'researching'
  | 'generating_bible'
  | 'generating_characters'
  | 'producing_episodes'
  | 'qa_pending'
  | 'awaiting_approval'
  | 'partially_approved'
  | 'approved'
  | 'uploading_youtube'
  | 'partially_scheduled'
  | 'scheduled'
  | 'published'
  | 'rejected'
  | 'regeneration_required'
  | 'paused'
  | 'failed';

export type SeriesApprovalStatus =
  | 'not_ready'
  | 'awaiting_approval'
  | 'partially_approved'
  | 'approved'
  | 'rejected'
  | 'regeneration_required'
  | 'invalidated';

export interface ISeriesApprovalHistoryEntry {
  action: string;
  previousState: SeriesApprovalStatus;
  newState: SeriesApprovalStatus;
  seriesVersion: number;
  adminTelegramId: string;
  timestamp: Date;
  note?: string;
  callbackQueryId?: string;
}

export interface IStorySeries extends Document {
  seriesId: string;
  dateKey: string;
  mode: 'mock' | 'live';
  title: string;
  englishTitle: string;
  language: string;
  theme: Record<string, unknown>;
  researchSources: Array<Record<string, unknown>>;
  researchTimestamp: Date;
  originalityReport: Record<string, unknown>;
  storyBible: Record<string, unknown>;
  visualStyleLock: Record<string, unknown>;
  characterReferences: string[];
  episodeIds: Types.ObjectId[];
  currentVersion: number;
  approvedVersion?: number;
  approvalMode: 'whole_series' | 'per_episode';
  productionStatus: SeriesProductionStatus;
  approvalStatus: SeriesApprovalStatus;
  approvalHistory: ISeriesApprovalHistoryEntry[];
  telegramChatId?: string;
  telegramMessageId?: number;
  telegramSentAt?: Date;
  callbackIdempotencyKeys: string[];
  awaitingRevisionInputFromChatId?: string;
  pendingRevisionScope?: string;
  totalEstimatedCost: number;
  totalActualCost: number;
  maxBudgetUsd: number;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const SeriesApprovalHistorySchema = new Schema<ISeriesApprovalHistoryEntry>(
  {
    action: { type: String, required: true },
    previousState: {
      type: String,
      enum: ['not_ready', 'awaiting_approval', 'partially_approved', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
    },
    newState: {
      type: String,
      enum: ['not_ready', 'awaiting_approval', 'partially_approved', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
    },
    seriesVersion: { type: Number, required: true },
    adminTelegramId: { type: String, required: true },
    timestamp: { type: Date, required: true, default: () => new Date() },
    note: { type: String },
    callbackQueryId: { type: String },
  },
  { _id: false }
);

const StorySeriesSchema = new Schema<IStorySeries>(
  {
    seriesId: { type: String, required: true, unique: true, index: true },
    dateKey: { type: String, required: true, index: true },
    mode: { type: String, enum: ['mock', 'live'], required: true, default: 'mock' },
    title: { type: String, required: true, default: 'Pending Story Title' },
    englishTitle: { type: String, required: true, default: 'Pending Story Title' },
    language: { type: String, required: true, default: 'hi' },
    theme: { type: Schema.Types.Mixed, default: {} },
    researchSources: { type: Schema.Types.Mixed, default: [] },
    researchTimestamp: { type: Date, required: true, default: () => new Date() },
    originalityReport: { type: Schema.Types.Mixed, default: {} },
    storyBible: { type: Schema.Types.Mixed, default: {} },
    visualStyleLock: { type: Schema.Types.Mixed, default: {} },
    characterReferences: { type: [String], default: [] },
    episodeIds: [{ type: Schema.Types.ObjectId, ref: 'StoryEpisode' }],
    currentVersion: { type: Number, required: true, default: 1 },
    approvedVersion: { type: Number },
    approvalMode: {
      type: String,
      enum: ['whole_series', 'per_episode'],
      required: true,
      default: 'per_episode',
    },
    productionStatus: {
      type: String,
      enum: [
        'researching',
        'generating_bible',
        'generating_characters',
        'producing_episodes',
        'qa_pending',
        'awaiting_approval',
        'partially_approved',
        'approved',
        'uploading_youtube',
        'partially_scheduled',
        'scheduled',
        'published',
        'rejected',
        'regeneration_required',
        'paused',
        'failed',
      ],
      required: true,
      default: 'researching',
      index: true,
    },
    approvalStatus: {
      type: String,
      enum: ['not_ready', 'awaiting_approval', 'partially_approved', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
      default: 'not_ready',
      index: true,
    },
    approvalHistory: { type: [SeriesApprovalHistorySchema], default: [] },
    telegramChatId: { type: String },
    telegramMessageId: { type: Number },
    telegramSentAt: { type: Date },
    callbackIdempotencyKeys: { type: [String], default: [] },
    awaitingRevisionInputFromChatId: { type: String },
    pendingRevisionScope: { type: String },
    totalEstimatedCost: { type: Number, required: true, default: 0 },
    totalActualCost: { type: Number, required: true, default: 0 },
    maxBudgetUsd: { type: Number, required: true, default: 5.0 },
    lastError: { type: String },
  },
  { timestamps: true, collection: 'story_series' }
);

export const StorySeriesModel =
  (mongoose.models.StorySeries as mongoose.Model<IStorySeries> | undefined) ??
  mongoose.model<IStorySeries>('StorySeries', StorySeriesSchema);
