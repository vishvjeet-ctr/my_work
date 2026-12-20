import mongoose, { Document, Schema, Types } from 'mongoose';

export interface ISceneAsset extends Document {
  jobId: Types.ObjectId;
  rewindEpoch: number;
  sceneIndex: number;
  assetId: Types.ObjectId;
  assetKey: string;
  role: 'voiceover' | 'primary_visual' | 'overlay_visual' | 'sfx';
  sortOrder: number;
  clipStartMs: number;
  clipDurationMs: number;
  createdAt: Date;
}

const SceneAssetSchema = new Schema<ISceneAsset>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    rewindEpoch: { type: Number, required: true, default: 0 },
    sceneIndex: { type: Number, required: true },
    assetId: { type: Schema.Types.ObjectId, ref: 'Asset', required: true },
    assetKey: { type: String, required: true },
    role: { type: String, enum: ['voiceover', 'primary_visual', 'overlay_visual', 'sfx'], required: true },
    sortOrder: { type: Number, default: 0 },
    clipStartMs: { type: Number, default: 0 },
    clipDurationMs: { type: Number, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'scene_assets' }
);

SceneAssetSchema.index({ jobId: 1, rewindEpoch: 1, sceneIndex: 1, role: 1, sortOrder: 1 }, { unique: true });

export const SceneAssetModel =
  (mongoose.models.SceneAsset as mongoose.Model<ISceneAsset> | undefined) ??
  mongoose.model<ISceneAsset>('SceneAsset', SceneAssetSchema);
