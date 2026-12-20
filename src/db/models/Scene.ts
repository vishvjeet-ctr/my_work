import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IScene extends Document {
  jobId: Types.ObjectId;
  rewindEpoch: number;
  sceneId: string;
  sceneIndex: number;
  narrationText: string;
  subtitleText: string;
  visualDescription: string;
  visualStrategy: 'local_sample' | 'stock' | 'ai_image' | 'motion_graphic' | 'diagram';
  onScreenText: string;
  stockSearchQuery: string;
  aiImagePrompt: string;
  isRealisticDepiction: boolean;
  animationType: 'ken_burns_in' | 'ken_burns_out' | 'stock_clip' | 'static_title';
  transitionType: 'cut' | 'crossfade';
  estimatedDurationMs: number;
  actualAudioDurationMs?: number;
  assetRequirements: string[];
  createdAt: Date;
  updatedAt: Date;
}

const SceneSchema = new Schema<IScene>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    rewindEpoch: { type: Number, required: true, default: 0 },
    sceneId: { type: String, required: true },
    sceneIndex: { type: Number, required: true },
    narrationText: { type: String, required: true },
    subtitleText: { type: String, required: true },
    visualDescription: { type: String, required: true },
    visualStrategy: {
      type: String,
      enum: ['local_sample', 'stock', 'ai_image', 'motion_graphic', 'diagram'],
      default: 'stock',
    },
    onScreenText: { type: String, default: '' },
    stockSearchQuery: { type: String, required: true },
    aiImagePrompt: { type: String, required: true },
    isRealisticDepiction: { type: Boolean, default: false },
    animationType: {
      type: String,
      enum: ['ken_burns_in', 'ken_burns_out', 'stock_clip', 'static_title'],
      default: 'ken_burns_in',
    },
    transitionType: { type: String, enum: ['cut', 'crossfade'], default: 'crossfade' },
    estimatedDurationMs: { type: Number, required: true },
    actualAudioDurationMs: { type: Number },
    assetRequirements: { type: [String], default: ['16:9 stock video or image'] },
  },
  { timestamps: true, collection: 'scenes' }
);

SceneSchema.index({ jobId: 1, rewindEpoch: 1, sceneIndex: 1 }, { unique: true });

export const SceneModel =
  (mongoose.models.Scene as mongoose.Model<IScene> | undefined) ??
  mongoose.model<IScene>('Scene', SceneSchema);
