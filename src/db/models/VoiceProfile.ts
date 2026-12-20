/**
 * Creator & Category VoiceProfile Schema.
 * Adapted from `templates/voice.md` in `youtube-agent-skill`
 * (MIT License, Copyright (c) 2026 Jake Schincariol).
 */
import mongoose, { Document, Schema } from 'mongoose';

export type SupportedVoiceLanguage = 'en' | 'hi' | 'hinglish';

export interface IVoiceProfile extends Document {
  key: string;
  name: string;
  categoryKeys: string[];
  language: SupportedVoiceLanguage;
  audiencePersona: string;
  tone: string;
  vocabularyNotes: string;
  speakingPaceWpm: number;
  formality: 'casual' | 'balanced' | 'formal';
  humorLevel: 'none' | 'subtle' | 'high';
  wordsToAvoid: string[];
  claimsToAvoid: string[];
  narrationPreferences: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const VoiceProfileSchema = new Schema<IVoiceProfile>(
  {
    key: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    categoryKeys: { type: [String], default: [], index: true },
    language: { type: String, enum: ['en', 'hi', 'hinglish'], default: 'en' },
    audiencePersona: { type: String, required: true },
    tone: { type: String, required: true },
    vocabularyNotes: { type: String, default: '' },
    speakingPaceWpm: { type: Number, default: 135, min: 90, max: 190 },
    formality: { type: String, enum: ['casual', 'balanced', 'formal'], default: 'balanced' },
    humorLevel: { type: String, enum: ['none', 'subtle', 'high'], default: 'none' },
    wordsToAvoid: { type: [String], default: [] },
    claimsToAvoid: { type: [String], default: [] },
    narrationPreferences: { type: String, default: '' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'voice_profiles' }
);

export const VoiceProfileModel =
  (mongoose.models.VoiceProfile as mongoose.Model<IVoiceProfile> | undefined) ??
  mongoose.model<IVoiceProfile>('VoiceProfile', VoiceProfileSchema);
