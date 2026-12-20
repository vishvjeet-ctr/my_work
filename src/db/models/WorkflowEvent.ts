import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IWorkflowEvent extends Document {
  jobId: Types.ObjectId;
  stageRunId?: Types.ObjectId;
  stageName?: string;
  workUnitKey?: string;
  eventType: string;
  actor: string;
  payload?: Record<string, unknown>;
  createdAt: Date;
}

const WorkflowEventSchema = new Schema<IWorkflowEvent>(
  {
    jobId: { type: Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
    stageRunId: { type: Schema.Types.ObjectId, ref: 'WorkflowStageRun', index: true },
    stageName: { type: String },
    workUnitKey: { type: String },
    eventType: { type: String, required: true, index: true },
    actor: { type: String, required: true, default: 'orchestrator' },
    payload: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'workflow_events' }
);

export const WorkflowEventModel =
  (mongoose.models.WorkflowEvent as mongoose.Model<IWorkflowEvent> | undefined) ??
  mongoose.model<IWorkflowEvent>('WorkflowEvent', WorkflowEventSchema);
