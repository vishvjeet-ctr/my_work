import mongoose, { Document, Schema } from 'mongoose';
import { DiscoverySourceName } from './CategoryConfig.js';

export interface IClusterSourceRecord {
  provider: DiscoverySourceName;
  url: string;
  title: string;
  domain?: string;
  publishedAt?: Date;
  eventDate?: Date;
  snippet?: string;
  reliabilityScore: number;
  engagement?: {
    points?: number;
    comments?: number;
    views?: number;
    likes?: number;
  };
  fetchedAt: Date;
}

export interface ITrendObservation {
  observedAt: Date;
  sourceCount: number;
  engagementTotal: number;
  freshnessScore: number;
}

export interface ITrendCluster extends Document {
  clusterKey: string;
  categoryKey: string;
  canonicalTitle: string;
  normalizedTokens: string[];
  description: string;
  trendType: 'breaking' | 'rising' | 'viral' | 'evergreen';
  geoScope: string;
  sources: IClusterSourceRecord[];
  observationHistory: ITrendObservation[];
  crossSourceCount: number;
  distinctProviderCount: number;
  avgSourceReliability: number;
  firstDetectedAt: Date;
  lastDetectedAt: Date;
  cooldownUntil?: Date;
  relatedClusterIds: string[];
  status: 'active' | 'selected' | 'cooled_down' | 'rejected';
  createdAt: Date;
  updatedAt: Date;
}

const TrendClusterSchema = new Schema<ITrendCluster>(
  {
    clusterKey: { type: String, required: true, unique: true, index: true },
    categoryKey: { type: String, required: true, index: true },
    canonicalTitle: { type: String, required: true },
    normalizedTokens: { type: [String], default: [] },
    description: { type: String, default: '' },
    trendType: {
      type: String,
      enum: ['breaking', 'rising', 'viral', 'evergreen'],
      default: 'rising',
    },
    geoScope: { type: String, default: 'US' },
    sources: { type: Schema.Types.Mixed, default: [] },
    observationHistory: { type: Schema.Types.Mixed, default: [] },
    crossSourceCount: { type: Number, default: 1 },
    distinctProviderCount: { type: Number, default: 1 },
    avgSourceReliability: { type: Number, default: 50 },
    firstDetectedAt: { type: Date, required: true, index: true },
    lastDetectedAt: { type: Date, required: true, index: true },
    cooldownUntil: { type: Date },
    relatedClusterIds: { type: [String], default: [] },
    status: {
      type: String,
      enum: ['active', 'selected', 'cooled_down', 'rejected'],
      default: 'active',
      index: true,
    },
  },
  { timestamps: true, collection: 'trend_clusters' }
);

TrendClusterSchema.index({ categoryKey: 1, lastDetectedAt: -1 });

export const TrendClusterModel =
  (mongoose.models.TrendCluster as mongoose.Model<ITrendCluster> | undefined) ??
  mongoose.model<ITrendCluster>('TrendCluster', TrendClusterSchema);
