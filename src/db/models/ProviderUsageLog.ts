import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IProviderUsageLog extends Document {
  jobId: Types.ObjectId;
  stageRunId?: Types.ObjectId;
  stage: string;
  provider: string;
  operation: string;
  modelId?: string;
  unitType: 'tokens' | 'credits' | 'chars' | 'megapixels' | 'requests' | 'compute_ms';
  inputUnits: number;
  outputUnits: number;
  estimatedCostUsd: number;
  computeTimeMs?: number;
  isRetry: boolean;
  isMock: boolean;
  recordedAt: Date;
}

const ProviderUsageLogSchema = new Schema<IProviderUsageLog>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    stageRunId: { type: Schema.Types.ObjectId, ref: 'WorkflowStageRun', index: true },
    stage: { type: String, required: true },
    provider: { type: String, required: true },
    operation: { type: String, required: true },
    modelId: { type: String },
    unitType: {
      type: String,
      enum: ['tokens', 'credits', 'chars', 'megapixels', 'requests', 'compute_ms'],
      required: true,
    },
    inputUnits: { type: Number, required: true },
    outputUnits: { type: Number, required: true },
    estimatedCostUsd: { type: Number, required: true },
    computeTimeMs: { type: Number },
    isRetry: { type: Boolean, default: false },
    isMock: { type: Boolean, default: false },
    recordedAt: { type: Date, required: true, default: () => new Date() },
  },
  { collection: 'provider_usage_logs' }
);

export const ProviderUsageLogModel =
  (mongoose.models.ProviderUsageLog as mongoose.Model<IProviderUsageLog> | undefined) ??
  mongoose.model<IProviderUsageLog>('ProviderUsageLog', ProviderUsageLogSchema);
