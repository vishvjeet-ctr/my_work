import mongoose, { Document, Schema } from 'mongoose';

export type PlatformConnectionStatus = 'connected' | 'not_configured' | 'error' | 'disabled';

export interface IPlatformConnection extends Document {
  platformId: string;
  displayName: string;
  status: PlatformConnectionStatus;
  capabilities: string[];
  operations: string[];
  requiredScopes: string[];
  accountIdentity?: string;
  channelId?: string;
  rateLimits?: string;
  approvalRequired: boolean;
  enabled: boolean;
  publishingPolicy: string;
  lastHealthCheckAt?: Date;
  lastError?: string;
  updatedAt: Date;
}

const PlatformConnectionSchema = new Schema<IPlatformConnection>(
  {
    platformId: { type: String, required: true, unique: true, index: true },
    displayName: { type: String, required: true },
    status: {
      type: String,
      enum: ['connected', 'not_configured', 'error', 'disabled'],
      required: true,
      default: 'not_configured',
    },
    capabilities: { type: [String], required: true, default: [] },
    operations: { type: [String], required: true, default: [] },
    requiredScopes: { type: [String], required: true, default: [] },
    accountIdentity: { type: String },
    channelId: { type: String },
    rateLimits: { type: String },
    approvalRequired: { type: Boolean, required: true, default: true },
    enabled: { type: Boolean, required: true, default: true },
    publishingPolicy: { type: String, required: true, default: 'human_approval_required' },
    lastHealthCheckAt: { type: Date },
    lastError: { type: String },
  },
  { timestamps: { createdAt: false, updatedAt: true } }
);

export const PlatformConnectionModel = mongoose.model<IPlatformConnection>(
  'PlatformConnection',
  PlatformConnectionSchema
);
