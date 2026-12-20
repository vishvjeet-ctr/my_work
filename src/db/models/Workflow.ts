import mongoose, { Document, Schema } from 'mongoose';

export interface IWorkflow extends Document {
  key: string;
  name: string;
  description: string;
  stages: string[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const WorkflowSchema = new Schema<IWorkflow>(
  {
    key: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    stages: {
      type: [String],
      default: ['script', 'fact_check', 'storyboard', 'voice_scene', 'visual_scene', 'render', 'qa'],
    },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'workflows' }
);

export const WorkflowModel =
  (mongoose.models.Workflow as mongoose.Model<IWorkflow> | undefined) ??
  mongoose.model<IWorkflow>('Workflow', WorkflowSchema);
