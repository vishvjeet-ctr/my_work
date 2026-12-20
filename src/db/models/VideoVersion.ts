import mongoose, { Document, Schema, Types } from 'mongoose';
import { DisclosureSummary, QAReport } from '../../types/pipeline.js';

export interface IVideoVersion extends Document {
  jobId: Types.ObjectId;
  rewindEpoch: number;
  version: number;
  videoTitle: string;
  descriptionText: string;
  tags: string[];
  storageProvider?: 'b2' | 'r2' | 'local_s3';
  storageBucket?: string;
  masterKey?: string;
  previewKey?: string;
  thumbnailKey?: string;
  subtitlesKey?: string;
  qaReportKey?: string;
  factCheckKey?: string;
  uploadStatus?: 'pending' | 'uploading' | 'completed' | 'failed';
  // Backward-compatible R2 fields preserved during migration
  masterR2Bucket: string;
  masterR2Key: string;
  masterR2Etag?: string;
  previewR2Key: string;
  thumbnailR2Key: string;
  subtitlesR2Key: string;
  compiledCredits: string;
  disclosureSummary: DisclosureSummary;
  qaReport?: QAReport;
  qaPassed?: boolean;
  creativeQaReport?: Record<string, unknown>;
  contactSheetPath?: string;
  approvalStatus?: 'pending_review' | 'awaiting_approval' | 'approved_ready_for_manual_publish' | 'rejected' | 'revision_requested' | 'superseded';
  approvedBy?: string;
  approvedAt?: Date;
  masterDurationMs: number;
  masterSizeBytes: number;
  previewSizeBytes: number;
  createdAt: Date;
  updatedAt: Date;
}

const VideoVersionSchema = new Schema<IVideoVersion>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    rewindEpoch: { type: Number, required: true, default: 0 },
    version: { type: Number, required: true, default: 1 },
    videoTitle: { type: String, required: true },
    descriptionText: { type: String, required: true },
    tags: { type: [String], default: [] },
    storageProvider: { type: String, enum: ['b2', 'r2', 'local_s3'] },
    storageBucket: { type: String },
    masterKey: { type: String },
    previewKey: { type: String },
    thumbnailKey: { type: String },
    subtitlesKey: { type: String },
    qaReportKey: { type: String },
    factCheckKey: { type: String },
    uploadStatus: { type: String, enum: ['pending', 'uploading', 'completed', 'failed'], default: 'completed' },
    masterR2Bucket: { type: String, required: true },
    masterR2Key: { type: String, required: true },
    masterR2Etag: { type: String },
    previewR2Key: { type: String, required: true },
    thumbnailR2Key: { type: String, required: true },
    subtitlesR2Key: { type: String, required: true },
    compiledCredits: { type: String, default: '' },
    disclosureSummary: { type: Schema.Types.Mixed, required: true },
    qaReport: { type: Schema.Types.Mixed },
    qaPassed: { type: Boolean },
    creativeQaReport: { type: Schema.Types.Mixed },
    contactSheetPath: { type: String },
    approvalStatus: {
      type: String,
      enum: ['pending_review', 'awaiting_approval', 'approved_ready_for_manual_publish', 'rejected', 'revision_requested', 'superseded'],
      default: 'awaiting_approval',
    },
    approvedBy: { type: String },
    approvedAt: { type: Date },
    masterDurationMs: { type: Number, required: true },
    masterSizeBytes: { type: Number, required: true },
    previewSizeBytes: { type: Number, required: true },
  },
  { timestamps: true, collection: 'video_versions' }
);

VideoVersionSchema.index({ jobId: 1, rewindEpoch: 1, version: 1 }, { unique: true });

export const VideoVersionModel =
  (mongoose.models.VideoVersion as mongoose.Model<IVideoVersion> | undefined) ??
  mongoose.model<IVideoVersion>('VideoVersion', VideoVersionSchema);
