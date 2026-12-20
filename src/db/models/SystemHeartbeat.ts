import mongoose, { Document, Schema } from 'mongoose';

export interface ISystemHeartbeat extends Document {
  workerId: string;
  role: string;
  queueName: string;
  hostname: string;
  pid: number;
  cpuLoad?: number;
  memoryMb?: number;
  activeRunIds: string[];
  lastHeartbeatAt: Date;
  status: 'online' | 'stale' | 'offline';
}

const SystemHeartbeatSchema = new Schema<ISystemHeartbeat>(
  {
    workerId: { type: String, required: true, unique: true, index: true },
    role: { type: String, required: true },
    queueName: { type: String, required: true, index: true },
    hostname: { type: String, required: true },
    pid: { type: Number, required: true },
    cpuLoad: { type: Number },
    memoryMb: { type: Number },
    activeRunIds: { type: [String], required: true, default: [] },
    lastHeartbeatAt: { type: Date, required: true, default: Date.now, index: true },
    status: {
      type: String,
      enum: ['online', 'stale', 'offline'],
      required: true,
      default: 'online',
    },
  },
  { timestamps: false }
);

export const SystemHeartbeatModel = mongoose.model<ISystemHeartbeat>(
  'SystemHeartbeat',
  SystemHeartbeatSchema
);
