import mongoose, { Document, Schema } from 'mongoose';

export interface ITelegramProcessedUpdate extends Document {
  updateId: number;
  updateType: 'message' | 'callback_query' | 'other';
  action: string;
  processedAt: Date;
}

const TelegramProcessedUpdateSchema = new Schema<ITelegramProcessedUpdate>(
  {
    updateId: { type: Number, required: true, unique: true, index: true },
    updateType: {
      type: String,
      enum: ['message', 'callback_query', 'other'],
      required: true,
      default: 'other',
    },
    action: { type: String, required: true },
    processedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
      expires: 60 * 60 * 24 * 14, // Retain 14 days for idempotent update deduplication
    },
  },
  { timestamps: false, collection: 'telegram_processed_updates' }
);

export const TelegramProcessedUpdateModel =
  (mongoose.models.TelegramProcessedUpdate as mongoose.Model<ITelegramProcessedUpdate> | undefined) ??
  mongoose.model<ITelegramProcessedUpdate>('TelegramProcessedUpdate', TelegramProcessedUpdateSchema);
