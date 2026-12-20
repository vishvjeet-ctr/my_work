import mongoose, { Document, Schema } from 'mongoose';

export interface IFactoryControl extends Document {
  key: string;
  paused: boolean;
  dailyTargetCount: number;
  dailyScheduleCron: string;
  trendScanIntervalMinutes: number;
  timezone: string;
  dailyRunCounts: Record<string, number>;
  lastTrendScanAt?: Date;
  lastDailyGenerationAt?: Date;
  emergencyStop?: boolean;
  emergencyStopReason?: string;
  emergencyStoppedAt?: Date;
  maxConcurrentWorkflows?: number;
  globalBudgetUsd?: number;
  workerConcurrency?: number;
  disabledPlatforms?: string[];
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const FactoryControlSchema = new Schema<IFactoryControl>(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    paused: { type: Boolean, required: true, default: false },
    dailyTargetCount: { type: Number, required: true, default: 1 },
    dailyScheduleCron: { type: String, required: true, default: '0 9 * * *' },
    trendScanIntervalMinutes: { type: Number, required: true, default: 120 },
    timezone: { type: String, required: true, default: 'Asia/Kolkata' },
    dailyRunCounts: { type: Schema.Types.Mixed, default: {} },
    lastTrendScanAt: { type: Date },
    lastDailyGenerationAt: { type: Date },
    emergencyStop: { type: Boolean, default: false },
    emergencyStopReason: { type: String },
    emergencyStoppedAt: { type: Date },
    maxConcurrentWorkflows: { type: Number, default: 2 },
    globalBudgetUsd: { type: Number, default: 25 },
    workerConcurrency: { type: Number, default: 2 },
    disabledPlatforms: { type: [String], default: [] },
    updatedBy: { type: String },
  },
  { timestamps: true, collection: 'factory_control' }
);

export const FactoryControlModel =
  (mongoose.models.FactoryControl as mongoose.Model<IFactoryControl> | undefined) ??
  mongoose.model<IFactoryControl>('FactoryControl', FactoryControlSchema);
