import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IVideoLearning extends Document {
  jobId: Types.ObjectId;
  runId: string;
  topic: string;
  workingTitle: string;
  qaPassed: boolean;
  passedChecksCount: number;
  totalChecksCount: number;
  failedQaChecks: string[];
  flaggedVisualQueries: string[];
  usedStockQueries: string[];
  hookText: string;
  sceneCount: number;
  averageSceneDurationMs: number;
  masterDurationMs: number;
  targetDurationSec: number;
  strengths: string[];
  improvementsForNextVideo: string[];
  operatorFeedback?: string;
  retentionInsight?: Record<string, unknown>;
  recordedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const VideoLearningSchema = new Schema<IVideoLearning>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, unique: true, index: true },
    runId: { type: String, required: true, index: true },
    topic: { type: String, required: true },
    workingTitle: { type: String, required: true },
    qaPassed: { type: Boolean, required: true, default: false },
    passedChecksCount: { type: Number, required: true, default: 0 },
    totalChecksCount: { type: Number, required: true, default: 0 },
    failedQaChecks: { type: [String], default: [] },
    flaggedVisualQueries: { type: [String], default: [] },
    usedStockQueries: { type: [String], default: [] },
    hookText: { type: String, default: '' },
    sceneCount: { type: Number, default: 0 },
    averageSceneDurationMs: { type: Number, default: 0 },
    masterDurationMs: { type: Number, default: 0 },
    targetDurationSec: { type: Number, default: 60 },
    strengths: { type: [String], default: [] },
    improvementsForNextVideo: { type: [String], default: [] },
    operatorFeedback: { type: String },
    retentionInsight: { type: Schema.Types.Mixed },
    recordedAt: { type: Date, default: () => new Date(), index: true },
  },
  { timestamps: true, collection: 'video_learnings' }
);

export const VideoLearningModel =
  (mongoose.models.VideoLearning as mongoose.Model<IVideoLearning> | undefined) ??
  mongoose.model<IVideoLearning>('VideoLearning', VideoLearningSchema);
