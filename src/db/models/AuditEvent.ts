import mongoose, { Document, Schema } from 'mongoose';

export interface IAuditEvent extends Document {
  auditId: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  previousState?: Record<string, unknown>;
  newState?: Record<string, unknown>;
  reason?: string;
  ip?: string;
  correlationId?: string;
  createdAt: Date;
}

const AuditEventSchema = new Schema<IAuditEvent>(
  {
    auditId: { type: String, required: true, unique: true, index: true },
    actor: { type: String, required: true, index: true },
    action: { type: String, required: true, index: true },
    targetType: { type: String, required: true, index: true },
    targetId: { type: String, required: true, index: true },
    previousState: { type: Schema.Types.Mixed },
    newState: { type: Schema.Types.Mixed },
    reason: { type: String },
    ip: { type: String },
    correlationId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AuditEventSchema.index({ createdAt: -1 });

export const AuditEventModel = mongoose.model<IAuditEvent>('AuditEvent', AuditEventSchema);
