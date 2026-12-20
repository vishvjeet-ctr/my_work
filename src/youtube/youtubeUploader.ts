import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Types } from 'mongoose';
import { AppEnv, assertYouTubeOAuthEnv } from '../config/env.js';
import { runWithControlTowerContext } from '../controlTower/context.js';
import { emitStageLifecycleEvent, recordActiveBoundaryCall } from '../controlTower/telemetryHooks.js';
import { IStoryEpisode, IStorySeries, StoryEpisodeModel, StorySeriesModel } from '../db/models/index.js';
import { createObjectStorage } from '../storage/factory.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { syncSeriesAggregateStatuses } from '../story/seriesState.js';
import { fetchWithRetry } from '../utils/http.js';

export interface YouTubeUploadAdapter {
  uploadPrivateAndSchedule(params: {
    videoPath: string;
    title: string;
    description: string;
    tags: string[];
    publishAtIso: string;
    defaultLanguage?: string;
  }): Promise<{
    videoId: string;
    privacyStatus: 'private' | 'public';
    publishAt?: string;
    scheduled: boolean;
    rawResponse: Record<string, unknown>;
    scheduleError?: string;
  }>;
}

interface GoogleOAuthTokenResponse {
  access_token?: string;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/**
 * Exchanges a YouTube OAuth 2.0 refresh token for a short-lived access token.
 */
export async function refreshYouTubeAccessToken(env: AppEnv): Promise<string> {
  const startedAt = new Date();
  assertYouTubeOAuthEnv(env);
  const body = new URLSearchParams({
    client_id: env.YOUTUBE_CLIENT_ID!,
    client_secret: env.YOUTUBE_CLIENT_SECRET!,
    refresh_token: env.YOUTUBE_REFRESH_TOKEN!,
    grant_type: 'refresh_token',
  });

  try {
    const res = await fetchWithRetry(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      },
      { timeoutMs: 20_000, maxRetries: 2, label: 'YouTube OAuth token refresh' }
    );

    const data = (await res.json()) as GoogleOAuthTokenResponse;
    if (!res.ok || !data.access_token) {
      throw new Error(
        `YouTube OAuth token refresh failed (${res.status}): ${data.error_description ?? data.error ?? 'unknown error'}`
      );
    }

    await recordActiveBoundaryCall({
      provider: 'youtube',
      modelName: 'oauth2',
      toolName: 'refreshAccessToken',
      startedAt,
      status: 'completed',
      inputSummary: 'OAuth 2.0 refresh_token exchange',
      outputSummary: `Access token obtained (expiresIn=${data.expires_in ?? 'unknown'}s)`,
      sanitizedOutput: { tokenType: data.token_type, expiresIn: data.expires_in },
      costUsd: 0,
      costAvailable: true,
    }).catch(() => undefined);

    return data.access_token;
  } catch (err) {
    await recordActiveBoundaryCall({
      provider: 'youtube',
      modelName: 'oauth2',
      toolName: 'refreshAccessToken',
      startedAt,
      status: 'failed',
      inputSummary: 'OAuth 2.0 refresh_token exchange',
      outputSummary: 'YouTube OAuth refresh failed',
      costUsd: null,
      costAvailable: false,
      error: err,
    }).catch(() => undefined);
    throw err;
  }
}

/**
 * Performs a safe read-only YouTube Data API v3 channel verification (zero uploads or mutations).
 */
export async function verifyYouTubeChannelReadOnly(env: AppEnv): Promise<{
  channelId: string;
  channelTitle: string;
}> {
  const startedAt = new Date();
  const accessToken = await refreshYouTubeAccessToken(env);
  try {
    const channelRes = await fetchWithRetry(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      { headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: 15_000, maxRetries: 1, label: 'YouTube channels.list(mine=true)' }
    );
    if (!channelRes.ok) {
      throw new Error(`YouTube channels.list failed with HTTP ${channelRes.status}`);
    }
    const json = (await channelRes.json()) as {
      items?: Array<{ id?: string; snippet?: { title?: string } }>;
    };
    const ch = json.items?.[0];
    const channelId = ch?.id ?? env.YOUTUBE_CHANNEL_ID ?? 'unknown';
    const channelTitle = ch?.snippet?.title ?? 'Authenticated YouTube Channel';

    await recordActiveBoundaryCall({
      provider: 'youtube',
      modelName: 'data-api-v3',
      toolName: 'channels.list',
      startedAt,
      status: 'completed',
      inputSummary: 'channels.list?part=snippet&mine=true (read-only)',
      outputSummary: `Verified channel ${channelTitle} (${channelId})`,
      sanitizedOutput: { channelId, channelTitle },
      usage: { quotaUnits: 1 },
      costUsd: 0,
      costAvailable: true,
    }).catch(() => undefined);

    return { channelId, channelTitle };
  } catch (err) {
    await recordActiveBoundaryCall({
      provider: 'youtube',
      modelName: 'data-api-v3',
      toolName: 'channels.list',
      startedAt,
      status: 'failed',
      inputSummary: 'channels.list?part=snippet&mine=true (read-only)',
      outputSummary: 'YouTube channel verification failed',
      costUsd: null,
      costAvailable: false,
      error: err,
    }).catch(() => undefined);
    throw err;
  }
}

/**
 * Ensures vertical 9:16 episode metadata always satisfies YouTube Shorts discovery conventions
 * (adds `#Shorts` hashtag in description and `'Shorts'` / `'YouTubeShorts'` in tags).
 */
export function ensureShortsSnippetMetadata(params: {
  title: string;
  description: string;
  tags: string[];
}): { title: string; description: string; tags: string[] } {
  const title = params.title.trim().slice(0, 100);
  const rawDesc = params.description.trim();
  const hasShortsTag = /#shorts\b/i.test(rawDesc) || /#shorts\b/i.test(title);
  const footer = hasShortsTag ? '' : '\n\n#Shorts #HindiStory #AnimatedShorts';
  const baseMax = Math.max(0, 4900 - footer.length);
  const description = `${rawDesc.slice(0, baseMax)}${footer}`.trim().slice(0, 4900);

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of ['Shorts', 'YouTubeShorts', ...params.tags]) {
    const clean = tag.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(clean);
    if (tags.length >= 15) break;
  }

  return { title, description, tags };
}

/**
 * Official YouTube Data API v3 resumable uploader.
 * Defaults to privacyStatus='private' + future publishAt timestamp;
 * uploads as privacyStatus='public' only when YOUTUBE_UPLOAD_PRIVACY='public' after Telegram approval.
 */
export class YouTubeDataApiV3Uploader implements YouTubeUploadAdapter {
  constructor(private readonly env: AppEnv) {}

  private async runResumableUpload(params: {
    accessToken: string;
    videoBuffer: Buffer;
    title: string;
    description: string;
    tags: string[];
    privacyStatus: 'private' | 'public';
    publishAtIso?: string;
    defaultLanguage: string;
  }): Promise<{ videoId: string; rawResponse: Record<string, unknown> }> {
    const normalized = ensureShortsSnippetMetadata({
      title: params.title,
      description: params.description,
      tags: params.tags,
    });
    const metadata = {
      snippet: {
        title: normalized.title,
        description: normalized.description,
        tags: normalized.tags,
        categoryId: '24', // Entertainment
        defaultLanguage: params.defaultLanguage,
        defaultAudioLanguage: params.defaultLanguage,
      },
      status: {
        privacyStatus: params.privacyStatus,
        selfDeclaredMadeForKids: false,
        ...(params.privacyStatus === 'private' && params.publishAtIso
          ? { publishAt: params.publishAtIso }
          : {}),
      },
    };

    const initRes = await fetchWithRetry(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(params.videoBuffer.length),
          'X-Upload-Content-Type': 'video/mp4',
        },
        body: JSON.stringify(metadata),
      },
      { timeoutMs: 30_000, maxRetries: 2, label: 'YouTube upload init' }
    );

    if (!initRes.ok) {
      const errText = await initRes.text();
      throw new Error(`YouTube resumable init failed (${initRes.status}): ${errText.slice(0, 400)}`);
    }

    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl) {
      throw new Error('YouTube resumable upload did not return Location header.');
    }

    const putRes = await fetchWithRetry(
      uploadUrl,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'video/mp4',
          'Content-Length': String(params.videoBuffer.length),
        },
        body: new Uint8Array(params.videoBuffer),
      },
      { timeoutMs: 300_000, maxRetries: 1, label: 'YouTube upload PUT' }
    );

    const rawText = await putRes.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      // ignore parse failure
    }

    if (!putRes.ok || typeof parsed.id !== 'string') {
      throw new Error(`YouTube upload PUT failed (${putRes.status}): ${rawText.slice(0, 400)}`);
    }

    return { videoId: parsed.id, rawResponse: parsed };
  }

  async uploadPrivateAndSchedule(params: {
    videoPath: string;
    title: string;
    description: string;
    tags: string[];
    publishAtIso: string;
    defaultLanguage?: string;
  }) {
    const startedAt = new Date();
    const publishMs = Date.parse(params.publishAtIso);
    if (!Number.isFinite(publishMs) || publishMs <= Date.now() + 60_000) {
      throw new Error(`Refusing non-future YouTube publishAt timestamp: ${params.publishAtIso}`);
    }

    try {
      const accessToken = await refreshYouTubeAccessToken(this.env);
      const channelInfo = await verifyYouTubeChannelReadOnly(this.env);
      if (this.env.YOUTUBE_CHANNEL_ID && channelInfo.channelId !== this.env.YOUTUBE_CHANNEL_ID) {
        throw new Error(
          `YouTube channel mismatch: authenticated=${channelInfo.channelId} (${channelInfo.channelTitle}), expected=${this.env.YOUTUBE_CHANNEL_ID}`
        );
      }
      const videoBuffer = await readFile(params.videoPath);
      const lang = params.defaultLanguage ?? 'hi';

      if (this.env.YOUTUBE_UPLOAD_PRIVACY === 'private_only') {
        const privateOnlyOut = await this.runResumableUpload({
          accessToken,
          videoBuffer,
          title: params.title,
          description: params.description,
          tags: params.tags,
          privacyStatus: 'private',
          defaultLanguage: lang,
        });
        await recordActiveBoundaryCall({
          provider: 'youtube',
          modelName: 'data-api-v3',
          toolName: 'videos.insert.private_only',
          startedAt,
          status: 'completed',
          inputSummary: `title="${params.title.slice(0, 60)}" (private only on ${channelInfo.channelTitle})`,
          outputSummary: `Uploaded private videoId=${privateOnlyOut.videoId} (${channelInfo.channelTitle})`,
          usage: { bytesUploaded: videoBuffer.length, quotaUnits: 1600 },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
        return {
          videoId: privateOnlyOut.videoId,
          privacyStatus: 'private' as const,
          scheduled: false,
          rawResponse: privateOnlyOut.rawResponse,
        };
      }

      if (this.env.YOUTUBE_UPLOAD_PRIVACY === 'public') {
        const publicOut = await this.runResumableUpload({
          accessToken,
          videoBuffer,
          title: params.title,
          description: params.description,
          tags: params.tags,
          privacyStatus: 'public',
          defaultLanguage: lang,
        });
        await recordActiveBoundaryCall({
          provider: 'youtube',
          modelName: 'data-api-v3',
          toolName: 'videos.insert.public',
          startedAt,
          status: 'completed',
          inputSummary: `title="${params.title.slice(0, 60)}" (public after Telegram approval)`,
          outputSummary: `Uploaded public Shorts videoId=${publicOut.videoId}`,
          usage: { bytesUploaded: videoBuffer.length, quotaUnits: 1600 },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
        return {
          videoId: publicOut.videoId,
          privacyStatus: 'public' as const,
          scheduled: false,
          rawResponse: publicOut.rawResponse,
        };
      }

      try {
        const out = await this.runResumableUpload({
          accessToken,
          videoBuffer,
          title: params.title,
          description: params.description,
          tags: params.tags,
          privacyStatus: 'private',
          publishAtIso: params.publishAtIso,
          defaultLanguage: lang,
        });
        await recordActiveBoundaryCall({
          provider: 'youtube',
          modelName: 'data-api-v3',
          toolName: 'videos.insert.private_scheduled',
          startedAt,
          status: 'completed',
          inputSummary: `title="${params.title.slice(0, 60)}", publishAt=${params.publishAtIso}`,
          outputSummary: `Uploaded private scheduled videoId=${out.videoId}`,
          usage: { bytesUploaded: videoBuffer.length, quotaUnits: 1600 },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
        return {
          videoId: out.videoId,
          privacyStatus: 'private' as const,
          publishAt: params.publishAtIso,
          scheduled: true,
          rawResponse: out.rawResponse,
        };
      } catch (schedErr) {
        // If scheduled publishAt fails, keep video strictly PRIVATE (never public!) and report scheduleError
        const msg = schedErr instanceof Error ? schedErr.message : String(schedErr);
        const privateOnly = await this.runResumableUpload({
          accessToken,
          videoBuffer,
          title: params.title,
          description: params.description,
          tags: params.tags,
          privacyStatus: 'private',
          defaultLanguage: lang,
        });
        await recordActiveBoundaryCall({
          provider: 'youtube',
          modelName: 'data-api-v3',
          toolName: 'videos.insert.private_unscheduled',
          startedAt,
          status: 'completed',
          inputSummary: `title="${params.title.slice(0, 60)}"`,
          outputSummary: `Uploaded private unscheduled videoId=${privateOnly.videoId}`,
          usage: { bytesUploaded: videoBuffer.length, quotaUnits: 1600 },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
        return {
          videoId: privateOnly.videoId,
          privacyStatus: 'private' as const,
          scheduled: false,
          rawResponse: privateOnly.rawResponse,
          scheduleError: msg,
        };
      }
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: 'youtube',
        modelName: 'data-api-v3',
        toolName: 'videos.insert',
        startedAt,
        status: 'failed',
        inputSummary: `title="${params.title.slice(0, 60)}"`,
        outputSummary: 'YouTube private upload failed',
        costUsd: null,
        costAvailable: false,
        error: err,
      }).catch(() => undefined);
      throw err;
    }
  }
}

/**
 * Formats a calendar date + HH:MM in an IANA timezone into an exact UTC Date.
 */
function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  // Initial UTC guess
  const guess = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(guess);
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  const zonedAsUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') === 24 ? 0 : g('hour'), g('minute'), g('second'));
  const offsetMs = zonedAsUtc - guess.getTime();
  return new Date(guess.getTime() - offsetMs);
}

function getZonedYmd(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return {
    year: Number(parts.find((p) => p.type === 'year')?.value ?? '2026'),
    month: Number(parts.find((p) => p.type === 'month')?.value ?? '1'),
    day: Number(parts.find((p) => p.type === 'day')?.value ?? '1'),
  };
}

/**
 * Computes sequential future release slots (default 9:00 AM Asia/Kolkata, 1 day apart)
 * respecting the global YouTube publication queue so two series never overlap.
 */
export async function computeSequentialReleaseSlots(params: {
  count: number;
  releaseTimeHHMM: string;
  timeZone: string;
  intervalDays: number;
  now?: Date;
  excludeSeriesObjectId?: Types.ObjectId | string;
}): Promise<Date[]> {
  const now = params.now ?? new Date();
  const [hhStr, mmStr] = params.releaseTimeHHMM.split(':');
  const hour = Number(hhStr ?? '9');
  const minute = Number(mmStr ?? '0');

  // Find latest already-scheduled slot in the global queue (excluding current series when retrying)
  const latestScheduled = await StoryEpisodeModel.findOne({
    ...(params.excludeSeriesObjectId ? { seriesId: { $ne: params.excludeSeriesObjectId } } : {}),
    scheduledPublishAt: { $ne: null },
    youtubeUploadStatus: { $in: ['scheduled', 'published'] },
  })
    .sort({ scheduledPublishAt: -1 })
    .lean();

  const todayYmd = getZonedYmd(now, params.timeZone);
  let anchorCandidate = zonedTimeToUtc(todayYmd.year, todayYmd.month, todayYmd.day, hour, minute, params.timeZone);

  // Must be at least 5 minutes in the future
  while (anchorCandidate.getTime() <= now.getTime() + 5 * 60_000) {
    const nextDay = new Date(anchorCandidate.getTime() + 24 * 60 * 60 * 1000);
    const ymd = getZonedYmd(nextDay, params.timeZone);
    anchorCandidate = zonedTimeToUtc(ymd.year, ymd.month, ymd.day, hour, minute, params.timeZone);
  }

  if (latestScheduled?.scheduledPublishAt) {
    const lastMs = new Date(latestScheduled.scheduledPublishAt).getTime();
    while (anchorCandidate.getTime() <= lastMs + 12 * 60 * 60 * 1000) {
      const nextDay = new Date(anchorCandidate.getTime() + params.intervalDays * 24 * 60 * 60 * 1000);
      const ymd = getZonedYmd(nextDay, params.timeZone);
      anchorCandidate = zonedTimeToUtc(ymd.year, ymd.month, ymd.day, hour, minute, params.timeZone);
    }
  }

  const slots: Date[] = [];
  let cursor = anchorCandidate;
  for (let i = 0; i < params.count; i++) {
    slots.push(cursor);
    const next = new Date(cursor.getTime() + params.intervalDays * 24 * 60 * 60 * 1000);
    const ymd = getZonedYmd(next, params.timeZone);
    cursor = zonedTimeToUtc(ymd.year, ymd.month, ymd.day, hour, minute, params.timeZone);
  }
  return slots;
}

export interface EpisodeYouTubeUploadResult {
  episodeNumber: number;
  youtubeVideoId?: string;
  status: string;
  scheduledPublishAt?: string;
  error?: string;
}

export interface SeriesYouTubeUploadResult {
  seriesId: string;
  uploadedCount: number;
  scheduledCount: number;
  episodes: EpisodeYouTubeUploadResult[];
}

/**
 * Shared atomic claim + private resumable upload + scheduled publish helper for one approved episode.
 */
async function uploadSingleClaimedEpisode(params: {
  ep: IStoryEpisode;
  series: IStorySeries;
  slot: Date;
  uploader: YouTubeUploadAdapter;
  env?: AppEnv;
  storage?: ObjectStorageProvider;
}): Promise<{ uploaded: boolean; scheduled: boolean; result: EpisodeYouTubeUploadResult }> {
  const { ep, series, slot, uploader } = params;

  // Idempotency guard: if this episode version was already uploaded, never upload a duplicate
  if (ep.youtubeVideoId && ['uploaded_private', 'scheduled', 'published'].includes(ep.youtubeUploadStatus)) {
    return {
      uploaded: true,
      scheduled: ep.youtubeUploadStatus === 'scheduled' || ep.youtubeUploadStatus === 'published',
      result: {
        episodeNumber: ep.episodeNumber,
        youtubeVideoId: ep.youtubeVideoId,
        status: ep.youtubeUploadStatus,
        scheduledPublishAt: ep.scheduledPublishAt?.toISOString(),
      },
    };
  }

  const idempotencyKey = `${series.seriesId}:ep${ep.episodeNumber}:v${ep.renderVersion}`;
  const claimed = await StoryEpisodeModel.findOneAndUpdate(
    {
      _id: ep._id,
      approvalStatus: 'approved',
      approvedVersion: ep.renderVersion,
      youtubeVideoId: { $exists: false },
      youtubeUploadStatus: { $in: ['not_uploaded', 'upload_failed'] },
    },
    {
      $set: {
        youtubeUploadStatus: 'uploading',
        youtubeIdempotencyKey: idempotencyKey,
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    const latest = await StoryEpisodeModel.findById(ep._id).lean();
    const alreadyUploaded = Boolean(
      latest?.youtubeVideoId && ['uploaded_private', 'scheduled', 'published'].includes(latest.youtubeUploadStatus)
    );
    return {
      uploaded: alreadyUploaded,
      scheduled: latest?.youtubeUploadStatus === 'scheduled' || latest?.youtubeUploadStatus === 'published',
      result: {
        episodeNumber: ep.episodeNumber,
        youtubeVideoId: latest?.youtubeVideoId,
        status: latest?.youtubeUploadStatus ?? 'skipped',
        scheduledPublishAt: latest?.scheduledPublishAt?.toISOString(),
      },
    };
  }

  const startedMs = Date.now();
  const childRunId = `${series.seriesId}_ep${ep.episodeNumber}`;
  await emitStageLifecycleEvent({
    runId: childRunId,
    parentRunId: series.seriesId,
    workflowId: 'animated_story_episode',
    workflowName: `Story Episode ${ep.episodeNumber}`,
    stageName: 'youtube_upload',
    workUnitKey: `ep${ep.episodeNumber}_v${ep.renderVersion}`,
    workerId: 'youtube_publisher',
    phase: 'started',
  }).catch(() => undefined);

  let tempDownloadedPath: string | null = null;
  try {
    let videoPath = claimed.finalVideo?.masterLocalPath;
    if ((!videoPath || !existsSync(videoPath)) && claimed.finalVideo?.masterKey) {
      const storage = params.storage ?? (params.env ? createObjectStorage(params.env) : undefined);
      if (!storage) {
        throw new Error(`Missing local master video and no storage provider available to fetch ${claimed.finalVideo.masterKey}`);
      }
      tempDownloadedPath = path.join(os.tmpdir(), `ytf_upload_${series.seriesId}_ep${ep.episodeNumber}_v${ep.renderVersion}.mp4`);
      await storage.downloadFile(claimed.finalVideo.masterKey, tempDownloadedPath);
      videoPath = tempDownloadedPath;
    }
    if (!videoPath || !existsSync(videoPath)) {
      throw new Error(`Missing master video local path and B2 key for Ep ${ep.episodeNumber}`);
    }

    const scriptMeta = (claimed.script as {
      youtubeMetadata?: { title?: string; description?: string; tags?: string[] };
    })?.youtubeMetadata;

    const uploadOut = await runWithControlTowerContext(
      {
        runId: childRunId,
        parentRunId: series.seriesId,
        workflowId: 'animated_story_episode',
        stageId: `youtube_upload:ep${ep.episodeNumber}_v${ep.renderVersion}`,
        agentId: 'youtube_upload_agent',
        workerId: 'youtube_publisher',
        correlationId: series.seriesId,
      },
      () =>
        uploader.uploadPrivateAndSchedule({
          videoPath,
          title: scriptMeta?.title ?? claimed.title,
          description: scriptMeta?.description ?? claimed.synopsis,
          tags: scriptMeta?.tags ?? ['hindi animated story', 'shorts'],
          publishAtIso: slot.toISOString(),
          defaultLanguage: series.language,
        })
    );

    const finalUploadStatus =
      uploadOut.privacyStatus === 'public'
        ? 'published'
        : uploadOut.scheduled
          ? 'scheduled'
          : 'uploaded_private';
    await StoryEpisodeModel.updateOne(
      { _id: claimed._id },
      {
        $set: {
          youtubeVideoId: uploadOut.videoId,
          youtubeUploadStatus: finalUploadStatus,
          youtubeUploadResponse: uploadOut.rawResponse,
          scheduledPublishAt: uploadOut.scheduled ? slot : undefined,
          productionStatus: finalUploadStatus,
          lastError: uploadOut.scheduleError,
        },
      }
    );

    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: series.seriesId,
      workflowId: 'animated_story_episode',
      workflowName: `Story Episode ${ep.episodeNumber}`,
      stageName: 'youtube_upload',
      workUnitKey: `ep${ep.episodeNumber}_v${ep.renderVersion}`,
      workerId: 'youtube_publisher',
      phase: 'completed',
      durationMs: Date.now() - startedMs,
      artifactRefs: { youtubeVideoId: uploadOut.videoId, status: finalUploadStatus },
    }).catch(() => undefined);

    return {
      uploaded: true,
      scheduled: uploadOut.scheduled,
      result: {
        episodeNumber: ep.episodeNumber,
        youtubeVideoId: uploadOut.videoId,
        status: finalUploadStatus,
        scheduledPublishAt: uploadOut.scheduled ? slot.toISOString() : undefined,
        error: uploadOut.scheduleError,
      },
    };
  } catch (err) {
    await emitStageLifecycleEvent({
      runId: childRunId,
      parentRunId: series.seriesId,
      workflowId: 'animated_story_episode',
      workflowName: `Story Episode ${ep.episodeNumber}`,
      stageName: 'youtube_upload',
      workUnitKey: `ep${ep.episodeNumber}_v${ep.renderVersion}`,
      workerId: 'youtube_publisher',
      phase: 'failed',
      durationMs: Date.now() - startedMs,
      error: err,
    }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    await StoryEpisodeModel.updateOne(
      { _id: claimed._id },
      {
        $set: {
          youtubeUploadStatus: 'upload_failed',
          lastError: msg,
        },
      }
    );
    return {
      uploaded: false,
      scheduled: false,
      result: {
        episodeNumber: ep.episodeNumber,
        status: 'upload_failed',
        error: msg,
      },
    };
  } finally {
    if (tempDownloadedPath) {
      await rm(tempDownloadedPath, { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Uploads ONE individually approved StoryEpisode as a private YouTube video and schedules
 * the next open daily slot in `Asia/Kolkata` without overlapping any other approved episode.
 */
export async function publishApprovedEpisodeToYouTube(params: {
  env: AppEnv;
  episodeObjectId: Types.ObjectId | string;
  uploader?: YouTubeUploadAdapter;
  storage?: ObjectStorageProvider;
  now?: Date;
}): Promise<EpisodeYouTubeUploadResult> {
  const { env, episodeObjectId } = params;
  const ep = await StoryEpisodeModel.findById(episodeObjectId);
  if (!ep) {
    throw new Error(`StoryEpisode not found: ${String(episodeObjectId)}`);
  }

  if (
    ep.approvalStatus !== 'approved' ||
    ep.approvedVersion === undefined ||
    ep.approvedVersion !== ep.renderVersion
  ) {
    throw new Error(
      `Refusing YouTube upload: Episode ${ep.episodeNumber} approval is missing or invalidated (status=${ep.approvalStatus}, renderVersion=${ep.renderVersion}, approvedVersion=${ep.approvedVersion ?? 'none'}).`
    );
  }

  const series = await StorySeriesModel.findById(ep.seriesId);
  if (!series) {
    throw new Error(`Parent StorySeries not found for episode ${ep.episodeId}`);
  }

  const uploader = params.uploader ?? new YouTubeDataApiV3Uploader(env);
  if (!params.uploader) {
    assertYouTubeOAuthEnv(env);
  }

  const slots = await computeSequentialReleaseSlots({
    count: 1,
    releaseTimeHHMM: env.SERIES_RELEASE_TIME,
    timeZone: env.SERIES_TIMEZONE,
    intervalDays: env.SERIES_RELEASE_INTERVAL_DAYS,
    now: params.now,
  });

  const out = await uploadSingleClaimedEpisode({
    ep,
    series,
    slot: slots[0]!,
    uploader,
    env,
    storage: params.storage,
  });

  await syncSeriesAggregateStatuses(series._id);
  return out.result;
}

/**
 * Uploads approved episodes of a StorySeries as private YouTube videos and schedules sequential daily releases.
 * - In `whole_series` mode: requires series-level approval and all episodes approved.
 * - In `per_episode` mode: uploads ONLY episodes independently approved at their current version.
 */
export async function publishApprovedSeriesToYouTube(params: {
  env: AppEnv;
  seriesObjectId: Types.ObjectId | string;
  uploader?: YouTubeUploadAdapter;
  storage?: ObjectStorageProvider;
  now?: Date;
}): Promise<SeriesYouTubeUploadResult> {
  const { env, seriesObjectId } = params;
  const series = await StorySeriesModel.findById(seriesObjectId);
  if (!series) {
    throw new Error(`StorySeries not found: ${String(seriesObjectId)}`);
  }

  const allEpisodes = await StoryEpisodeModel.find({ seriesId: series._id })
    .sort({ episodeNumber: 1 });

  if (allEpisodes.length === 0) {
    throw new Error(`No episodes found for series ${series.seriesId}`);
  }

  const uploader = params.uploader ?? new YouTubeDataApiV3Uploader(env);
  if (!params.uploader) {
    assertYouTubeOAuthEnv(env);
  }

  if (series.approvalMode === 'per_episode') {
    const approvedEps = allEpisodes.filter(
      (ep) => ep.approvalStatus === 'approved' && ep.approvedVersion === ep.renderVersion
    );
    if (approvedEps.length === 0) {
      throw new Error(`Refusing YouTube upload: no approved episodes found for series ${series.seriesId}.`);
    }

    const results: EpisodeYouTubeUploadResult[] = [];
    let uploadedCount = 0;
    let scheduledCount = 0;

    for (const ep of approvedEps) {
      const slots = await computeSequentialReleaseSlots({
        count: 1,
        releaseTimeHHMM: env.SERIES_RELEASE_TIME,
        timeZone: env.SERIES_TIMEZONE,
        intervalDays: env.SERIES_RELEASE_INTERVAL_DAYS,
        now: params.now,
      });
      const out = await uploadSingleClaimedEpisode({
        ep,
        series,
        slot: slots[0]!,
        uploader,
        env,
        storage: params.storage,
      });
      if (out.uploaded) uploadedCount++;
      if (out.scheduled) scheduledCount++;
      results.push(out.result);
    }

    await syncSeriesAggregateStatuses(series._id);
    return { seriesId: series.seriesId, uploadedCount, scheduledCount, episodes: results };
  }

  if (
    series.approvalStatus !== 'approved' ||
    series.approvedVersion === undefined ||
    series.approvedVersion !== series.currentVersion
  ) {
    throw new Error(
      `Refusing YouTube upload: series ${series.seriesId} is not currently approved for version v${series.currentVersion} (status=${series.approvalStatus}, approvedVersion=${series.approvedVersion ?? 'none'}).`
    );
  }

  for (const ep of allEpisodes) {
    if (
      ep.approvalStatus !== 'approved' ||
      ep.approvedVersion === undefined ||
      ep.approvedVersion !== ep.renderVersion
    ) {
      throw new Error(
        `Refusing YouTube upload: Episode ${ep.episodeNumber} approval is missing or invalidated (status=${ep.approvalStatus}, renderVersion=${ep.renderVersion}, approvedVersion=${ep.approvedVersion ?? 'none'}).`
      );
    }
  }

  await StorySeriesModel.updateOne(
    { _id: series._id },
    { $set: { productionStatus: 'uploading_youtube' } }
  );

  const nowRef = params.now ?? new Date();
  let slots = await computeSequentialReleaseSlots({
    count: allEpisodes.length,
    releaseTimeHHMM: env.SERIES_RELEASE_TIME,
    timeZone: env.SERIES_TIMEZONE,
    intervalDays: env.SERIES_RELEASE_INTERVAL_DAYS,
    now: nowRef,
    excludeSeriesObjectId: series._id,
  });

  // Preserve the series' already-committed daily sequence when retrying a single failed episode
  const anchorIdx = allEpisodes.findIndex((e) => Boolean(e.scheduledPublishAt));
  if (anchorIdx !== -1) {
    const [hhStr, mmStr] = env.SERIES_RELEASE_TIME.split(':');
    const hour = Number(hhStr ?? '9');
    const minute = Number(mmStr ?? '0');
    const anchorMs = new Date(allEpisodes[anchorIdx]!.scheduledPublishAt!).getTime();
    slots = allEpisodes.map((ep, idx) => {
      if (ep.scheduledPublishAt) return new Date(ep.scheduledPublishAt);
      const dayDelta = (idx - anchorIdx) * env.SERIES_RELEASE_INTERVAL_DAYS;
      const targetApprox = new Date(anchorMs + dayDelta * 24 * 60 * 60 * 1000);
      const ymd = getZonedYmd(targetApprox, env.SERIES_TIMEZONE);
      const candidate = zonedTimeToUtc(ymd.year, ymd.month, ymd.day, hour, minute, env.SERIES_TIMEZONE);
      return candidate.getTime() > nowRef.getTime() + 5 * 60_000 ? candidate : slots[idx]!;
    });
  }

  const results: EpisodeYouTubeUploadResult[] = [];
  let uploadedCount = 0;
  let scheduledCount = 0;

  for (let i = 0; i < allEpisodes.length; i++) {
    const ep = allEpisodes[i]!;
    const out = await uploadSingleClaimedEpisode({
      ep,
      series,
      slot: slots[i]!,
      uploader,
      env,
      storage: params.storage,
    });
    if (out.uploaded) uploadedCount++;
    if (out.scheduled) scheduledCount++;
    results.push(out.result);
  }

  const finalSeriesStatus = scheduledCount === allEpisodes.length ? 'scheduled' : 'approved';
  await StorySeriesModel.updateOne(
    { _id: series._id },
    { $set: { productionStatus: finalSeriesStatus } }
  );

  return {
    seriesId: series.seriesId,
    uploadedCount,
    scheduledCount,
    episodes: results,
  };
}
