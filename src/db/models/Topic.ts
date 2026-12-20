import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IRelatedYouTubeVideo {
  videoId: string;
  title: string;
  channelName: string;
  url: string;
  publishedAt?: string;
  viewCount?: number;
  likeCount?: number;
  snippet?: string;
  contentGap?: string;
  dataOrigin: 'youtube_data_api_v3' | 'tavily_plus_oembed' | 'mock';
}

export interface ITopicResearchScore {
  overall: number;
  audienceDemand: number;
  competitionGap: number;
  originality: number;
  retentionPotential: number;
  researchFeasibility: number;
}

export interface IExplainableTrendScore {
  overall: number;
  freshness: number;
  growthVelocity: number | null;
  crossSourceConfirmation: number;
  sourceReliability: number;
  audienceRelevance: number;
  engagementSignals: number | null;
  competition: number;
  shortsPotential: number;
  velocityReason: string;
}

export interface ITopic extends Document {
  title: string;
  goal?: string;
  description?: string;
  audience: string;
  language: string;
  targetDurationSec: number;
  narrationStyle: string;
  source: 'manual' | 'research_phase5';
  status: 'awaiting_approval' | 'queued' | 'in_progress' | 'completed' | 'failed' | 'rejected';
  categoryKey?: string;
  trendType?: 'breaking' | 'rising' | 'viral' | 'evergreen';
  clusterId?: Types.ObjectId;
  researchNiche?: string;
  researchScore?: ITopicResearchScore;
  explainableScore?: IExplainableTrendScore;
  contentGapSummary?: string;
  suggestedShortsAngle?: string;
  hookIdea?: string;
  sourceUrls?: string[];
  sourcePublicationDates?: string[];
  eventDate?: string;
  firstDetectedAt?: Date;
  lastDetectedAt?: Date;
  sourceReliability?: number;
  crossSourceCount?: number;
  engagementSignals?: Record<string, number>;
  growthVelocity?: number | null;
  freshnessScore?: number;
  competitionScore?: number;
  geoRelevance?: string;
  factCheckStatus?: 'pending' | 'verified' | 'uncertain' | 'rejected';
  relatedTopicIds?: string[];
  approvalRequired?: boolean;
  approvalState?: 'not_required' | 'awaiting_approval' | 'approved' | 'rejected';
  approvedBy?: string;
  approvedAt?: Date;
  rejectionReason?: string;
  relatedYoutubeVideos?: IRelatedYouTubeVideo[];
  trendingSources?: Array<{ title: string; url: string; snippet?: string; provider?: string; publishedAt?: string }>;
  learnedFromRunIds?: string[];
  telegramApprovalMessageId?: number;
  telegramNotifiedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const TopicSchema = new Schema<ITopic>(
  {
    title: { type: String, required: true },
    goal: { type: String },
    description: { type: String },
    audience: { type: String, default: 'curious general YouTube viewers' },
    language: { type: String, default: 'en' },
    targetDurationSec: { type: Number, required: true, default: 120 },
    narrationStyle: { type: String, default: 'informative, engaging, concise documentary' },
    source: { type: String, enum: ['manual', 'research_phase5'], default: 'manual' },
    status: {
      type: String,
      enum: ['awaiting_approval', 'queued', 'in_progress', 'completed', 'failed', 'rejected'],
      default: 'queued',
      index: true,
    },
    categoryKey: { type: String, index: true },
    trendType: { type: String, enum: ['breaking', 'rising', 'viral', 'evergreen'] },
    clusterId: { type: Schema.Types.ObjectId, ref: 'TrendCluster', index: true },
    researchNiche: { type: String },
    researchScore: { type: Schema.Types.Mixed },
    explainableScore: { type: Schema.Types.Mixed },
    contentGapSummary: { type: String },
    suggestedShortsAngle: { type: String },
    hookIdea: { type: String },
    sourceUrls: { type: [String], default: undefined },
    sourcePublicationDates: { type: [String], default: undefined },
    eventDate: { type: String },
    firstDetectedAt: { type: Date },
    lastDetectedAt: { type: Date },
    sourceReliability: { type: Number },
    crossSourceCount: { type: Number },
    engagementSignals: { type: Schema.Types.Mixed },
    growthVelocity: { type: Number, default: null },
    freshnessScore: { type: Number },
    competitionScore: { type: Number },
    geoRelevance: { type: String },
    factCheckStatus: { type: String, enum: ['pending', 'verified', 'uncertain', 'rejected'], default: 'pending' },
    relatedTopicIds: { type: [String], default: undefined },
    approvalRequired: { type: Boolean, default: false },
    approvalState: {
      type: String,
      enum: ['not_required', 'awaiting_approval', 'approved', 'rejected'],
      default: 'not_required',
      index: true,
    },
    approvedBy: { type: String },
    approvedAt: { type: Date },
    rejectionReason: { type: String },
    relatedYoutubeVideos: { type: [Schema.Types.Mixed], default: undefined },
    trendingSources: { type: [Schema.Types.Mixed], default: undefined },
    learnedFromRunIds: { type: [String], default: undefined },
    telegramApprovalMessageId: { type: Number },
    telegramNotifiedAt: { type: Date },
  },
  { timestamps: true, collection: 'topics' }
);

export const TopicModel =
  (mongoose.models.Topic as mongoose.Model<ITopic> | undefined) ??
  mongoose.model<ITopic>('Topic', TopicSchema);
