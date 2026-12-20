import mongoose, { Document, Schema } from 'mongoose';

export interface IToolCallRecord extends Document {
  callId: string;
  runId: string;
  parentRunId?: string;
  workflowId?: string;
  agentId: string;
  stageId?: string;
  provider: string;
  modelName?: string;
  toolName: string;
  sanitizedPrompt?: string;
  sanitizedInput?: Record<string, unknown>;
  sanitizedOutput?: Record<string, unknown>;
  inputSummary?: string;
  outputSummary?: string;
  responseMetadata?: Record<string, unknown>;
  artifactKeys: string[];
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  usage?: Record<string, unknown>;
  costUsd: number | null;
  costAvailable: boolean;
  status: 'started' | 'completed' | 'failed';
  errorClassification?: string;
  errorMessage?: string;
  retryAttempt: number;
  createdAt: Date;
}

const ToolCallRecordSchema = new Schema<IToolCallRecord>(
  {
    callId: { type: String, required: true, unique: true, index: true },
    runId: { type: String, required: true, index: true },
    parentRunId: { type: String, index: true },
    workflowId: { type: String, index: true },
    agentId: { type: String, required: true, index: true },
    stageId: { type: String, index: true },
    provider: { type: String, required: true, index: true },
    modelName: { type: String },
    toolName: { type: String, required: true },
    sanitizedPrompt: { type: String },
    sanitizedInput: { type: Schema.Types.Mixed },
    sanitizedOutput: { type: Schema.Types.Mixed },
    inputSummary: { type: String },
    outputSummary: { type: String },
    responseMetadata: { type: Schema.Types.Mixed },
    artifactKeys: { type: [String], required: true, default: [] },
    startedAt: { type: Date, required: true, default: Date.now },
    completedAt: { type: Date, required: true, default: Date.now },
    durationMs: { type: Number, required: true, default: 0 },
    usage: { type: Schema.Types.Mixed },
    costUsd: { type: Number, default: null },
    costAvailable: { type: Boolean, required: true, default: false },
    status: {
      type: String,
      enum: ['started', 'completed', 'failed'],
      required: true,
      default: 'completed',
    },
    errorClassification: { type: String },
    errorMessage: { type: String },
    retryAttempt: { type: Number, required: true, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

ToolCallRecordSchema.index({ runId: 1, createdAt: 1 });

export const ToolCallRecordModel = mongoose.model<IToolCallRecord>(
  'ToolCallRecord',
  ToolCallRecordSchema
);
