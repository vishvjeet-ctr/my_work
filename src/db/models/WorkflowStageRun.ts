import mongoose, { Document, Schema, Types } from 'mongoose';

export type StageName =
  | 'script'
  | 'fact_check'
  | 'storyboard'
  | 'voice_scene'
  | 'visual_scene'
  | 'render'
  | 'qa';

export type StageRunStatus =
  | 'pending'
  | 'queued'
  | 'leased'
  | 'running'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'superseded';

export interface IWorkflowStageRun extends Document {
  jobId: Types.ObjectId;
  stageName: StageName;
  workUnitKey: string;
  sceneIndex?: number;
  parentStageRunId?: Types.ObjectId;
  rewindEpoch: number;
  status: StageRunStatus;
  attempt: number;
  maxAttempts: number;
  workerId?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: Date | null;
  lastHeartbeatAt?: Date | null;
  idempotencyKey: string;
  inputDigest?: string;
  outputRef?: Record<string, unknown>;
  errorMessage?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WorkflowStageRunSchema = new Schema<IWorkflowStageRun>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    stageName: {
      type: String,
      enum: ['script', 'fact_check', 'storyboard', 'voice_scene', 'visual_scene', 'render', 'qa'],
      required: true,
    },
    workUnitKey: { type: String, required: true, default: 'main' },
    sceneIndex: { type: Number },
    parentStageRunId: { type: Schema.Types.ObjectId, ref: 'WorkflowStageRun' },
    rewindEpoch: { type: Number, required: true, default: 0 },
    status: {
      type: String,
      enum: ['pending', 'queued', 'leased', 'running', 'completed', 'failed', 'dead_letter', 'superseded'],
      required: true,
      default: 'queued',
    },
    attempt: { type: Number, required: true, default: 0 },
    maxAttempts: { type: Number, required: true, default: 3 },
    workerId: { type: String, default: null },
    leaseToken: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null },
    lastHeartbeatAt: { type: Date, default: null },
    idempotencyKey: { type: String, required: true, unique: true },
    inputDigest: { type: String },
    outputRef: { type: Schema.Types.Mixed },
    errorMessage: { type: String },
    startedAt: { type: Date },
    completedAt: { type: Date },
  },
  { timestamps: true, collection: 'workflow_stage_runs' }
);

// Approved Issue C partial unique index: prevents duplicate active/queued execution of the same scene/stage,
// while permitting parallel voice_scene / visual_scene tasks with distinct workUnitKey values.
WorkflowStageRunSchema.index(
  { jobId: 1, stageName: 1, workUnitKey: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['queued', 'leased', 'running'] } },
    name: 'uniq_active_stage_work_unit',
  }
);

// Approved Issue C partial unique index: enforces idempotent single completion per rewindEpoch.
WorkflowStageRunSchema.index(
  { jobId: 1, stageName: 1, workUnitKey: 1, rewindEpoch: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'completed' },
    name: 'uniq_completed_stage_work_unit_epoch',
  }
);

WorkflowStageRunSchema.index({ status: 1, leaseExpiresAt: 1 }, { name: 'idx_stage_lease_recovery' });

export const WorkflowStageRunModel =
  (mongoose.models.WorkflowStageRun as mongoose.Model<IWorkflowStageRun> | undefined) ??
  mongoose.model<IWorkflowStageRun>('WorkflowStageRun', WorkflowStageRunSchema);
