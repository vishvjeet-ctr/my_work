import mongoose, { Document, Schema } from 'mongoose';

export type DiscoverySourceName = 'gdelt' | 'hacker_news' | 'youtube' | 'tavily';

export interface ICategoryScoringWeights {
  freshness: number;
  growthVelocity: number;
  crossSourceConfirmation: number;
  sourceReliability: number;
  audienceRelevance: number;
  engagementSignals: number;
  competition: number;
  shortsPotential: number;
}

export interface ICategoryConfig extends Document {
  key: string;
  name: string;
  enabled: boolean;
  sources: DiscoverySourceName[];
  keywords: string[];
  youtubeCategoryId?: string;
  gdeltQuery?: string;
  tavilyQuery?: string;
  geoScope: string;
  language: string;
  priority: number;
  scoringWeights: ICategoryScoringWeights;
  refreshIntervalMinutes: number;
  cooldownHours: number;
  sensitivePolicy: boolean;
  approvalRequired: boolean;
  lastDiscoveredAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CategoryConfigSchema = new Schema<ICategoryConfig>(
  {
    key: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    enabled: { type: Boolean, required: true, default: true, index: true },
    sources: {
      type: [String],
      enum: ['gdelt', 'hacker_news', 'youtube', 'tavily'],
      default: ['youtube', 'tavily'],
    },
    keywords: { type: [String], default: [] },
    youtubeCategoryId: { type: String },
    gdeltQuery: { type: String },
    tavilyQuery: { type: String },
    geoScope: { type: String, default: 'US' },
    language: { type: String, default: 'en' },
    priority: { type: Number, default: 5, min: 1, max: 10 },
    scoringWeights: { type: Schema.Types.Mixed, required: true },
    refreshIntervalMinutes: { type: Number, default: 120, min: 5 },
    cooldownHours: { type: Number, default: 48, min: 1 },
    sensitivePolicy: { type: Boolean, required: true, default: false },
    approvalRequired: { type: Boolean, required: true, default: false },
    lastDiscoveredAt: { type: Date },
  },
  { timestamps: true, collection: 'categories' }
);

export const CategoryConfigModel =
  (mongoose.models.CategoryConfig as mongoose.Model<ICategoryConfig> | undefined) ??
  mongoose.model<ICategoryConfig>('CategoryConfig', CategoryConfigSchema);
