import mongoose, { Document, Schema, Types } from 'mongoose';

export interface ICharacterAsset extends Document {
  characterId: string;
  seriesId: Types.ObjectId;
  seriesKey: string;
  name: string;
  role: string;
  description: Record<string, unknown>;
  referenceImages: Array<{
    angleOrExpression: string;
    localPath: string;
    storageProvider?: 'b2' | 'r2' | 'local_s3';
    storageBucket?: string;
    storageKey?: string;
    prompt: string;
    seed: number;
    checksumSha256: string;
  }>;
  voiceProfile: {
    voiceProfileKey: string;
    kokoroVoiceId: string;
    speakingRate: number;
    pitchShiftSemitones?: number;
    voiceDescription: string;
  };
  visualConsistencyData: {
    fixedSeed: number;
    styleLockPrompt: string;
    negativePrompt: string;
    paletteHexes: string[];
    expressionStates: string[];
  };
  createdAt: Date;
  updatedAt: Date;
}

const CharacterAssetSchema = new Schema<ICharacterAsset>(
  {
    characterId: { type: String, required: true },
    seriesId: { type: Schema.Types.ObjectId, ref: 'StorySeries', required: true, index: true },
    seriesKey: { type: String, required: true, index: true },
    name: { type: String, required: true },
    role: { type: String, required: true },
    description: { type: Schema.Types.Mixed, required: true },
    referenceImages: { type: Schema.Types.Mixed, default: [] },
    voiceProfile: { type: Schema.Types.Mixed, required: true },
    visualConsistencyData: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, collection: 'character_assets' }
);

CharacterAssetSchema.index({ seriesId: 1, characterId: 1 }, { unique: true });

export const CharacterAssetModel =
  (mongoose.models.CharacterAsset as mongoose.Model<ICharacterAsset> | undefined) ??
  mongoose.model<ICharacterAsset>('CharacterAsset', CharacterAssetSchema);
