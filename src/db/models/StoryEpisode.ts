import mongoose, { Document, Schema, Types } from 'mongoose';

export type EpisodeProductionStatus =
  | 'pending'
  | 'producing'
  | 'rendered'
  | 'qa_passed'
  | 'qa_failed'
  | 'ready_for_review'
  | 'approved'
  | 'uploaded_private'
  | 'scheduled'
  | 'published'
  | 'rejected'
  | 'regeneration_required'
  | 'failed';

export type EpisodeYouTubeUploadStatus =
  | 'not_uploaded'
  | 'uploading'
  | 'uploaded_private'
  | 'scheduled'
  | 'published'
  | 'upload_failed';

export type EpisodeApprovalStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'regeneration_required'
  | 'invalidated';

export interface IEpisodeApprovalHistoryEntry {
  action: string;
  previousState: EpisodeApprovalStatus;
  newState: EpisodeApprovalStatus;
  episodeVersion: number;
  adminTelegramId: string;
  timestamp: Date;
  note?: string;
  callbackQueryId?: string;
}

export interface IStoryEpisode extends Document {
  episodeId: string;
  seriesId: Types.ObjectId;
  seriesKey: string;
  episodeNumber: number;
  title: string;
  synopsis: string;
  recap?: string;
  script: Record<string, unknown>;
  sceneBreakdown: Array<Record<string, unknown>>;
  visualAssets: Array<Record<string, unknown>>;
  audioAssets: Array<Record<string, unknown>>;
  thumbnail?: Record<string, unknown>;
  finalVideo?: {
    masterLocalPath?: string;
    previewLocalPath?: string;
    storageProvider?: 'b2' | 'r2' | 'local_s3';
    storageBucket?: string;
    masterKey?: string;
    previewKey?: string;
    subtitlesKey?: string;
    masterSizeBytes?: number;
    previewSizeBytes?: number;
    checksumSha256?: string;
  };
  manifest?: Record<string, unknown>;
  duration: number;
  technicalQa?: Record<string, unknown>;
  creativeQa?: Record<string, unknown>;
  storyQa?: Record<string, unknown>;
  audioQa?: Record<string, unknown>;
  copyrightQa?: Record<string, unknown>;
  renderVersion: number;
  approvedVersion?: number;
  approvalStatus: EpisodeApprovalStatus;
  approvalHistory: IEpisodeApprovalHistoryEntry[];
  telegramChatId?: string;
  telegramMessageId?: number;
  telegramSentAt?: Date;
  callbackIdempotencyKeys: string[];
  rejectionReason?: string;
  revisionInstructions?: string;
  awaitingInputFromChatId?: string;
  awaitingInputMode?: 'rejection_reason' | 'revision_instructions';
  productionStatus: EpisodeProductionStatus;
  youtubeUploadStatus: EpisodeYouTubeUploadStatus;
  youtubeVideoId?: string;
  youtubeUploadResponse?: Record<string, unknown>;
  youtubeIdempotencyKey?: string;
  scheduledPublishAt?: Date;
  publishedAt?: Date;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const EpisodeApprovalHistorySchema = new Schema<IEpisodeApprovalHistoryEntry>(
  {
    action: { type: String, required: true },
    previousState: {
      type: String,
      enum: ['pending', 'awaiting_approval', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
    },
    newState: {
      type: String,
      enum: ['pending', 'awaiting_approval', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
    },
    episodeVersion: { type: Number, required: true },
    adminTelegramId: { type: String, required: true },
    timestamp: { type: Date, required: true, default: () => new Date() },
    note: { type: String },
    callbackQueryId: { type: String },
  },
  { _id: false }
);

const StoryEpisodeSchema = new Schema<IStoryEpisode>(
  {
    episodeId: { type: String, required: true, unique: true, index: true },
    seriesId: { type: Schema.Types.ObjectId, ref: 'StorySeries', required: true, index: true },
    seriesKey: { type: String, required: true, index: true },
    episodeNumber: { type: Number, required: true, min: 1, max: 10 },
    title: { type: String, required: true },
    synopsis: { type: String, required: true },
    recap: { type: String },
    script: { type: Schema.Types.Mixed, required: true },
    sceneBreakdown: { type: Schema.Types.Mixed, default: [] },
    visualAssets: { type: Schema.Types.Mixed, default: [] },
    audioAssets: { type: Schema.Types.Mixed, default: [] },
    thumbnail: { type: Schema.Types.Mixed },
    finalVideo: { type: Schema.Types.Mixed },
    manifest: { type: Schema.Types.Mixed },
    duration: { type: Number, required: true, default: 90 },
    technicalQa: { type: Schema.Types.Mixed },
    creativeQa: { type: Schema.Types.Mixed },
    storyQa: { type: Schema.Types.Mixed },
    audioQa: { type: Schema.Types.Mixed },
    copyrightQa: { type: Schema.Types.Mixed },
    renderVersion: { type: Number, required: true, default: 1 },
    approvedVersion: { type: Number },
    approvalStatus: {
      type: String,
      enum: ['pending', 'awaiting_approval', 'approved', 'rejected', 'regeneration_required', 'invalidated'],
      required: true,
      default: 'pending',
      index: true,
    },
    approvalHistory: { type: [EpisodeApprovalHistorySchema], default: [] },
    telegramChatId: { type: String },
    telegramMessageId: { type: Number },
    telegramSentAt: { type: Date },
    callbackIdempotencyKeys: { type: [String], default: [] },
    rejectionReason: { type: String },
    revisionInstructions: { type: String },
    awaitingInputFromChatId: { type: String },
    awaitingInputMode: { type: String, enum: ['rejection_reason', 'revision_instructions'] },
    productionStatus: {
      type: String,
      enum: [
        'pending',
        'producing',
        'rendered',
        'qa_passed',
        'qa_failed',
        'ready_for_review',
        'approved',
        'uploaded_private',
        'scheduled',
        'published',
        'rejected',
        'regeneration_required',
        'failed',
      ],
      required: true,
      default: 'pending',
      index: true,
    },
    youtubeUploadStatus: {
      type: String,
      enum: ['not_uploaded', 'uploading', 'uploaded_private', 'scheduled', 'published', 'upload_failed'],
      required: true,
      default: 'not_uploaded',
      index: true,
    },
    youtubeVideoId: { type: String, index: true },
    youtubeUploadResponse: { type: Schema.Types.Mixed },
    youtubeIdempotencyKey: { type: String, unique: true, sparse: true },
    scheduledPublishAt: { type: Date, index: true },
    publishedAt: { type: Date },
    lastError: { type: String },
  },
  { timestamps: true, collection: 'story_episodes' }
);

StoryEpisodeSchema.index({ seriesId: 1, episodeNumber: 1 }, { unique: true });
StoryEpisodeSchema.index({ awaitingInputFromChatId: 1, updatedAt: -1 });

export const StoryEpisodeModel =
  (mongoose.models.StoryEpisode as mongoose.Model<IStoryEpisode> | undefined) ??
  mongoose.model<IStoryEpisode>('StoryEpisode', StoryEpisodeSchema);
