import { AppEnv, isYouTubeOAuthConfigured } from '../config/env.js';
import { IPlatformConnection, PlatformConnectionModel } from '../db/models/index.js';
import { verifyYouTubeChannelReadOnly } from '../youtube/youtubeUploader.js';
import { sanitizeStringForControlTower } from './redactor.js';

export interface PlatformAdapterDescriptor {
  platformId: string;
  displayName: string;
  capabilities: string[];
  operations: string[];
  requiredScopes: string[];
  rateLimits: string;
  approvalRequired: boolean;
  publishingPolicy: string;
  implemented: boolean;
}

export const PLATFORM_DESCRIPTORS: PlatformAdapterDescriptor[] = [
  {
    platformId: 'youtube',
    displayName: 'YouTube Data API v3',
    capabilities: ['video_upload_private', 'scheduled_release', 'channel_health_check', 'analytics_research'],
    operations: ['channels.list(mine=true)', 'videos.insert(privacyStatus=private)', 'videos.update(publishAt)'],
    requiredScopes: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'],
    rateLimits: '10,000 quota units/day (~1,600 units per resumable upload)',
    approvalRequired: true,
    publishingPolicy: 'PRIVATE_AND_SCHEDULED_ONLY (Telegram Admin Approval Mandatory)',
    implemented: true,
  },
  {
    platformId: 'linkedin',
    displayName: 'LinkedIn Publishing Adapter (Interface Ready)',
    capabilities: ['post_draft', 'article_carousel'],
    operations: ['ugcPosts.create (not wired)'],
    requiredScopes: ['w_member_social', 'r_liteprofile'],
    rateLimits: 'Not configured',
    approvalRequired: true,
    publishingPolicy: 'APPROVAL_GATE_REQUIRED (Adapter interface prepared — no live credentials)',
    implemented: false,
  },
  {
    platformId: 'instagram',
    displayName: 'Instagram Reels Adapter (Interface Ready)',
    capabilities: ['reels_container_publish', 'carousel_draft'],
    operations: ['media.create / media_publish (not wired)'],
    requiredScopes: ['instagram_basic', 'instagram_content_publish'],
    rateLimits: 'Not configured',
    approvalRequired: true,
    publishingPolicy: 'APPROVAL_GATE_REQUIRED (Adapter interface prepared — no live credentials)',
    implemented: false,
  },
  {
    platformId: 'email',
    displayName: 'Email Digest & Outreach Adapter (Interface Ready)',
    capabilities: ['digest_send', 'review_notification'],
    operations: ['smtp.send (not wired)'],
    requiredScopes: ['smtp_auth'],
    rateLimits: 'Not configured',
    approvalRequired: true,
    publishingPolicy: 'APPROVAL_GATE_REQUIRED (Adapter interface prepared — no live credentials)',
    implemented: false,
  },
];

/**
 * Verifies real YouTube channel identity using configured OAuth refresh credentials without
 * returning any tokens or secrets, and upserts honest health status for all declared platforms.
 */
export async function syncAndVerifyPlatforms(
  env: AppEnv,
  options: { checkLiveYouTube?: boolean } = {}
): Promise<IPlatformConnection[]> {
  for (const desc of PLATFORM_DESCRIPTORS) {
    const existing = await PlatformConnectionModel.findOne({ platformId: desc.platformId });
    const enabled = existing ? existing.enabled : desc.implemented;

    let status: IPlatformConnection['status'] = enabled ? 'not_configured' : 'disabled';
    let accountIdentity = existing?.accountIdentity;
    let channelId = existing?.channelId;
    let lastError = existing?.lastError;
    let lastHealthCheckAt = existing?.lastHealthCheckAt;

    if (desc.platformId === 'youtube') {
      if (!enabled) {
        status = 'disabled';
      } else if (!isYouTubeOAuthConfigured(env)) {
        status = 'not_configured';
        lastError = 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET / YOUTUBE_REFRESH_TOKEN not configured.';
      } else if (options.checkLiveYouTube !== false) {
        try {
          const verified = await verifyYouTubeChannelReadOnly(env);
          status = 'connected';
          accountIdentity = verified.channelTitle;
          channelId = verified.channelId;
          lastError = undefined;
          lastHealthCheckAt = new Date();
        } catch (err) {
          status = 'error';
          lastError = sanitizeStringForControlTower(
            err instanceof Error ? err.message : String(err),
            500
          );
          lastHealthCheckAt = new Date();
        }
      } else {
        status = existing?.status ?? 'not_configured';
      }
    } else {
      status = enabled ? 'not_configured' : 'disabled';
      lastError = 'Adapter interface declared; provider credentials and worker actions not implemented.';
    }

    await PlatformConnectionModel.updateOne(
      { platformId: desc.platformId },
      {
        $set: {
          displayName: desc.displayName,
          status,
          capabilities: desc.capabilities,
          operations: desc.operations,
          requiredScopes: desc.requiredScopes,
          accountIdentity,
          channelId,
          rateLimits: desc.rateLimits,
          approvalRequired: existing?.approvalRequired ?? desc.approvalRequired,
          enabled,
          publishingPolicy: existing?.publishingPolicy ?? desc.publishingPolicy,
          lastHealthCheckAt,
          lastError,
        },
      },
      { upsert: true }
    );
  }

  return PlatformConnectionModel.find({}).sort({ platformId: 1 }).lean() as unknown as Promise<
    IPlatformConnection[]
  >;
}
