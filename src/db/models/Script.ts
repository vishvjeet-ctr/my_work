import mongoose, { Document, Schema, Types } from 'mongoose';
import { FactCheckReport, ScriptDocument } from '../../types/pipeline.js';

export interface IScript extends Document {
  jobId: Types.ObjectId;
  rewindEpoch: number;
  version: number;
  scriptDocument: ScriptDocument;
  hookReport?: Record<string, unknown>;
  voiceProfileKey?: string;
  factCheckReport?: FactCheckReport;
  factCheckedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ScriptSchema = new Schema<IScript>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    rewindEpoch: { type: Number, required: true, default: 0 },
    version: { type: Number, required: true, default: 1 },
    scriptDocument: { type: Schema.Types.Mixed, required: true },
    hookReport: { type: Schema.Types.Mixed },
    voiceProfileKey: { type: String },
    factCheckReport: { type: Schema.Types.Mixed },
    factCheckedAt: { type: Date },
  },
  { timestamps: true, collection: 'scripts' }
);

ScriptSchema.index({ jobId: 1, rewindEpoch: 1, version: 1 }, { unique: true });

export const ScriptModel =
  (mongoose.models.Script as mongoose.Model<IScript> | undefined) ??
  mongoose.model<IScript>('Script', ScriptSchema);
