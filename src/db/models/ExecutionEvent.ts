import mongoose, { Document, Schema } from 'mongoose';

export type ExecutionEventSeverity = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';

export interface IExecutionEvent extends Document {
  eventId: string;
  sequence: number;
  timestamp: Date;
  eventType: string;
  severity: ExecutionEventSeverity;
  runId: string;
  parentRunId?: string;
  workflowId?: string;
  agentId?: string;
  stageId?: string;
  toolCallId?: string;
  workerId?: string;
  provider?: string;
  modelName?: string;
  correlationId?: string;
  durationMs?: number;
  status?: string;
  retryAttempt?: number;
  inputSummary?: string;
  outputSummary?: string;
  sanitizedPayload?: Record<string, unknown>;
  b2ArtifactKey?: string;
  costUsd?: number;
  usage?: Record<string, unknown>;
  errorClassification?: string;
  errorMessage?: string;
  recoverySuggestion?: string;
}

const ExecutionEventSchema = new Schema<IExecutionEvent>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    sequence: { type: Number, required: true, index: true },
    timestamp: { type: Date, required: true, default: Date.now, index: true },
    eventType: { type: String, required: true, index: true },
    severity: {
      type: String,
      enum: ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'],
      required: true,
      default: 'INFO',
      index: true,
    },
    runId: { type: String, required: true, index: true },
    parentRunId: { type: String, index: true },
    workflowId: { type: String, index: true },
    agentId: { type: String, index: true },
    stageId: { type: String, index: true },
    toolCallId: { type: String, index: true },
    workerId: { type: String, index: true },
    provider: { type: String },
    modelName: { type: String },
    correlationId: { type: String, index: true },
    durationMs: { type: Number },
    status: { type: String },
    retryAttempt: { type: Number },
    inputSummary: { type: String },
    outputSummary: { type: String },
    sanitizedPayload: { type: Schema.Types.Mixed },
    b2ArtifactKey: { type: String },
    costUsd: { type: Number },
    usage: { type: Schema.Types.Mixed },
    errorClassification: { type: String, index: true },
    errorMessage: { type: String },
    recoverySuggestion: { type: String },
  },
  { timestamps: false }
);

ExecutionEventSchema.index({ runId: 1, timestamp: 1 });
ExecutionEventSchema.index({ severity: 1, timestamp: -1 });
ExecutionEventSchema.index({ agentId: 1, timestamp: -1 });

export const ExecutionEventModel = mongoose.model<IExecutionEvent>(
  'ExecutionEvent',
  ExecutionEventSchema
);
