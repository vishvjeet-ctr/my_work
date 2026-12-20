import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IAsset extends Document {
  jobId: Types.ObjectId;
  assetKey: string;
  assetType: 'voiceover' | 'stock_video' | 'stock_image' | 'ai_image' | 'motion_graphic' | 'local_sample' | 'bgm' | 'thumbnail';
  sourceType: 'stock_pexels' | 'stock_pixabay' | 'ai_generated' | 'bang_motion' | 'kokoro_tts' | 'mock_placeholder' | 'local_library';
  provider: string;
  externalId?: string;
  sourceUrl?: string;
  creatorName?: string;
  creatorUrl?: string;
  licenseType: string;
  licenseUrl?: string;
  attributionRequired: boolean;
  requiredCreditText?: string;
  isAiGenerated: boolean;
  isRealistic: boolean;
  requiresDisclosure: boolean;
  disclosureReason?: string;
  localPath: string;
  storageProvider?: 'b2' | 'r2' | 'local_s3';
  storageBucket?: string;
  storageKey?: string;
  storageEtag?: string;
  originalFilename?: string;
  mimeType?: string;
  uploadStatus?: 'pending' | 'uploading' | 'completed' | 'failed';
  uploadedAt?: Date;
  // Backward-compatible R2 fields preserved during migration
  r2Bucket?: string;
  r2Key?: string;
  r2Etag?: string;
  r2UploadedAt?: Date;
  checksumSha256: string;
  width?: number;
  height?: number;
  sampleRateHz?: number;
  durationMs?: number;
  fileSizeBytes?: number;
  createdAt: Date;
  updatedAt: Date;
}

const AssetSchema = new Schema<IAsset>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    assetKey: { type: String, required: true },
    assetType: {
      type: String,
      enum: ['voiceover', 'stock_video', 'stock_image', 'ai_image', 'motion_graphic', 'local_sample', 'bgm', 'thumbnail'],
      required: true,
    },
    sourceType: {
      type: String,
      enum: ['stock_pexels', 'stock_pixabay', 'ai_generated', 'bang_motion', 'kokoro_tts', 'mock_placeholder', 'local_library'],
      required: true,
    },
    provider: { type: String, required: true },
    externalId: { type: String },
    sourceUrl: { type: String },
    creatorName: { type: String },
    creatorUrl: { type: String },
    licenseType: { type: String, required: true },
    licenseUrl: { type: String },
    attributionRequired: { type: Boolean, default: false },
    requiredCreditText: { type: String },
    isAiGenerated: { type: Boolean, default: false },
    isRealistic: { type: Boolean, default: false },
    requiresDisclosure: { type: Boolean, default: false },
    disclosureReason: { type: String },
    localPath: { type: String, required: true },
    storageProvider: { type: String, enum: ['b2', 'r2', 'local_s3'] },
    storageBucket: { type: String },
    storageKey: { type: String, index: true },
    storageEtag: { type: String },
    originalFilename: { type: String },
    mimeType: { type: String },
    uploadStatus: { type: String, enum: ['pending', 'uploading', 'completed', 'failed'], default: 'pending' },
    uploadedAt: { type: Date },
    r2Bucket: { type: String },
    r2Key: { type: String, index: true },
    r2Etag: { type: String },
    r2UploadedAt: { type: Date },
    checksumSha256: { type: String, required: true },
    width: { type: Number },
    height: { type: Number },
    sampleRateHz: { type: Number },
    durationMs: { type: Number },
    fileSizeBytes: { type: Number },
  },
  { timestamps: true, collection: 'assets' }
);

AssetSchema.index({ jobId: 1, assetKey: 1 }, { unique: true });

export const AssetModel =
  (mongoose.models.Asset as mongoose.Model<IAsset> | undefined) ??
  mongoose.model<IAsset>('Asset', AssetSchema);
