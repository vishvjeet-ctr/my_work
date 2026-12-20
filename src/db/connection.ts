import mongoose, { ClientSession } from 'mongoose';
import { logger } from '../utils/logger.js';

let connectedUri: string | null = null;

/**
 * Connects Mongoose to MongoDB Replica Set (rs0) cleanly and caches the active connection.
 */
export async function connectMongo(uri: string): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1 && connectedUri === uri) {
    return mongoose;
  }
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15_000,
    maxPoolSize: 20,
  });
  connectedUri = uri;
  logger.info({ db: mongoose.connection.name }, 'Connected to MongoDB replica set');
  return mongoose;
}

/**
 * Cleanly disconnects Mongoose.
 */
export async function disconnectMongo(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  connectedUri = null;
}

/**
 * Executes a callback inside a MongoDB ACID multi-document transaction on replica set rs0.
 */
export async function withMongoTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
