import { randomUUID } from 'node:crypto';
import mongoose, { Document, Schema, Types } from 'mongoose';

export type TelegramApprovalStatus =
  | 'awaiting_approval'
  | 'approved_ready_for_manual_publish'
  | 'rejected'
  | 'revision_requested'
  | 'delivery_failed';

export interface IApprovalHistoryEntry {
  action: string;
  status: TelegramApprovalStatus;
  actor: string;
  timestamp: Date;
  note?: string;
  callbackQueryId?: string;
}

export interface ITelegramApproval extends Document {
  approvalId: string;
  jobId: Types.ObjectId;
  runId: string;
  topicId?: Types.ObjectId;
  videoVersionId: Types.ObjectId;
  versionNumber: number;
  telegramChatId: string;
  telegramMessageId?: number;
  status: TelegramApprovalStatus;
  sentAt?: Date;
  actedAt?: Date;
  decidedByTelegramId?: string;
  rejectionReason?: string;
  awaitingRejectionReasonFromChatId?: string;
  revisionInstructions?: string;
  awaitingRevisionInputFromChatId?: string;
  approvalHistory: IApprovalHistoryEntry[];
  callbackIdempotencyKeys: string[];
  deliveryAttempts: number;
  deliveryMethod?: 'multipart_video' | 'reencoded_video' | 'presigned_preview_link';
  lastDeliveryError?: string;
  nextRetryAt?: Date;
  sendingLockUntil?: Date;
  autoPublishBlocked: boolean;

  // Snapshot metadata for Telegram message & dashboard inspection
  topicTitle: string;
  categoryKey: string;
  videoTitle: string;
  durationMs: number;
  language: string;
  hookText: string;
  trendScore?: number;
  trendExplanation?: string;
  researchSummary?: string;
  verifiedSourcesCount: number;
  technicalQaSummary?: string;
  creativeQaScore?: number;
  creativeQaExplanation?: string;
  qaPassed: boolean;
  creativeQaPassed: boolean;
  b2MasterKey: string;
  b2PreviewKey: string;
  b2Verified: boolean;
  costUsd: number;
  createdAt: Date;
  updatedAt: Date;
}

const ApprovalHistoryEntrySchema = new Schema<IApprovalHistoryEntry>(
  {
    action: { type: String, required: true },
    status: {
      type: String,
      enum: [
        'awaiting_approval',
        'approved_ready_for_manual_publish',
        'rejected',
        'revision_requested',
        'delivery_failed',
      ],
      required: true,
    },
    actor: { type: String, required: true },
    timestamp: { type: Date, required: true, default: () => new Date() },
    note: { type: String },
    callbackQueryId: { type: String },
  },
  { _id: false }
);

const TelegramApprovalSchema = new Schema<ITelegramApproval>(
  {
    approvalId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `apr_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    },
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    runId: { type: String, required: true, index: true },
    topicId: { type: Schema.Types.ObjectId, ref: 'Topic', index: true },
    videoVersionId: { type: Schema.Types.ObjectId, ref: 'VideoVersion', required: true, unique: true },
    versionNumber: { type: Number, required: true, default: 1 },
    telegramChatId: { type: String, required: true, index: true },
    telegramMessageId: { type: Number, index: true },
    status: {
      type: String,
      enum: [
        'awaiting_approval',
        'approved_ready_for_manual_publish',
        'rejected',
        'revision_requested',
        'delivery_failed',
      ],
      required: true,
      default: 'awaiting_approval',
      index: true,
    },
    sentAt: { type: Date },
    actedAt: { type: Date },
    decidedByTelegramId: { type: String },
    rejectionReason: { type: String },
    awaitingRejectionReasonFromChatId: { type: String, index: true },
    revisionInstructions: { type: String },
    awaitingRevisionInputFromChatId: { type: String, index: true },
    approvalHistory: { type: [ApprovalHistoryEntrySchema], default: [] },
    callbackIdempotencyKeys: { type: [String], default: [] },
    deliveryAttempts: { type: Number, required: true, default: 0 },
    deliveryMethod: {
      type: String,
      enum: ['multipart_video', 'reencoded_video', 'presigned_preview_link'],
    },
    lastDeliveryError: { type: String },
    nextRetryAt: { type: Date, index: true },
    sendingLockUntil: { type: Date },
    autoPublishBlocked: { type: Boolean, required: true, default: true },

    topicTitle: { type: String, required: true },
    categoryKey: { type: String, required: true },
    videoTitle: { type: String, required: true },
    durationMs: { type: Number, required: true },
    language: { type: String, required: true, default: 'en' },
    hookText: { type: String, required: true },
    trendScore: { type: Number },
    trendExplanation: { type: String },
    researchSummary: { type: String },
    verifiedSourcesCount: { type: Number, required: true, default: 0 },
    technicalQaSummary: { type: String },
    creativeQaScore: { type: Number },
    creativeQaExplanation: { type: String },
    qaPassed: { type: Boolean, required: true },
    creativeQaPassed: { type: Boolean, required: true },
    b2MasterKey: { type: String, required: true },
    b2PreviewKey: { type: String, required: true },
    b2Verified: { type: Boolean, required: true, default: false },
    costUsd: { type: Number, required: true, default: 0 },
  },
  { timestamps: true, collection: 'telegram_approvals' }
);

TelegramApprovalSchema.index(
  { status: 1, nextRetryAt: 1 },
  { name: 'idx_telegram_delivery_retry' }
);

export const TelegramApprovalModel =
  (mongoose.models.TelegramApproval as mongoose.Model<ITelegramApproval> | undefined) ??
  mongoose.model<ITelegramApproval>('TelegramApproval', TelegramApprovalSchema);
