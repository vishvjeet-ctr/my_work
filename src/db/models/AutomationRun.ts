import mongoose, { Document, Schema } from 'mongoose';

export type AutomationRunStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'WAITING'
  | 'WAITING_FOR_APPROVAL'
  | 'PAUSED'
  | 'RETRYING'
  | 'BLOCKED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'DEAD_LETTER';

export interface IAutomationRun extends Document {
  runId: string;
  parentRunId?: string;
  workflowId: string;
  workflowName: string;
  platform: string;
  triggerType: string;
  status: AutomationRunStatus;
  currentStage?: string;
  currentAction?: string;
  assignedAgentId?: string;
  childRunIds: string[];
  totalStages: number;
  completedStages: number;
  startedAt: Date;
  completedAt?: Date;
  errorCount: number;
  lastError?: string;
  actualCostUsd: number;
  estimatedCostUsd: number;
  sourceModel?: string;
  sourceRefId?: string;
  b2TraceKey?: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const AutomationRunSchema = new Schema<IAutomationRun>(
  {
    runId: { type: String, required: true, unique: true, index: true },
    parentRunId: { type: String, index: true },
    workflowId: { type: String, required: true, index: true },
    workflowName: { type: String, required: true },
    platform: { type: String, required: true, index: true },
    triggerType: { type: String, required: true, default: 'manual' },
    status: {
      type: String,
      enum: [
        'QUEUED',
        'RUNNING',
        'WAITING',
        'WAITING_FOR_APPROVAL',
        'PAUSED',
        'RETRYING',
        'BLOCKED',
        'COMPLETED',
        'FAILED',
        'CANCELLED',
        'DEAD_LETTER',
      ],
      required: true,
      index: true,
    },
    currentStage: { type: String },
    currentAction: { type: String },
    assignedAgentId: { type: String, index: true },
    childRunIds: { type: [String], required: true, default: [] },
    totalStages: { type: Number, required: true, default: 1 },
    completedStages: { type: Number, required: true, default: 0 },
    startedAt: { type: Date, required: true, default: Date.now, index: true },
    completedAt: { type: Date },
    errorCount: { type: Number, required: true, default: 0 },
    lastError: { type: String },
    actualCostUsd: { type: Number, required: true, default: 0 },
    estimatedCostUsd: { type: Number, required: true, default: 0 },
    sourceModel: { type: String },
    sourceRefId: { type: String, index: true },
    b2TraceKey: { type: String },
    correlationId: { type: String, required: true, index: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);

AutomationRunSchema.index({ platform: 1, status: 1, startedAt: -1 });

export const AutomationRunModel = mongoose.model<IAutomationRun>(
  'AutomationRun',
  AutomationRunSchema
);
