import mongoose, { Document, Schema } from 'mongoose';

export interface IAgentDefinition extends Document {
  agentId: string;
  name: string;
  description: string;
  role: string;
  platform: string;
  workflowKey: string;
  stageNames: string[];
  provider: string;
  modelName: string;
  configVersion: number;
  enabled: boolean;
  paused: boolean;
  queueName: string;
  permissions: string[];
  concurrency: number;
  timeoutMs: number;
  maxRetries: number;
  costLimitUsd: number;
  parentAgentId?: string;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const AgentDefinitionSchema = new Schema<IAgentDefinition>(
  {
    agentId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    description: { type: String, required: true },
    role: { type: String, required: true },
    platform: { type: String, required: true, index: true },
    workflowKey: { type: String, required: true, index: true },
    stageNames: { type: [String], required: true, default: [] },
    provider: { type: String, required: true },
    modelName: { type: String, required: true },
    configVersion: { type: Number, required: true, default: 1 },
    enabled: { type: Boolean, required: true, default: true },
    paused: { type: Boolean, required: true, default: false },
    queueName: { type: String, required: true },
    permissions: { type: [String], required: true, default: [] },
    concurrency: { type: Number, required: true, default: 2, min: 1, max: 20 },
    timeoutMs: { type: Number, required: true, default: 120000, min: 5000 },
    maxRetries: { type: Number, required: true, default: 3, min: 0, max: 10 },
    costLimitUsd: { type: Number, required: true, default: 2.0, min: 0 },
    parentAgentId: { type: String },
    updatedBy: { type: String },
  },
  { timestamps: true }
);

export const AgentDefinitionModel = mongoose.model<IAgentDefinition>(
  'AgentDefinition',
  AgentDefinitionSchema
);
