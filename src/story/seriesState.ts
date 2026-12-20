import { Types } from 'mongoose';
import {
  SeriesApprovalStatus,
  SeriesProductionStatus,
  StoryEpisodeModel,
  StorySeriesModel,
} from '../db/models/index.js';

/**
 * Recomputes and persists aggregate StorySeries approval and production statuses
 * from its independent StoryEpisode documents when operating in `per_episode` mode.
 */
export async function syncSeriesAggregateStatuses(
  seriesObjectId: Types.ObjectId | string
): Promise<void> {
  const series = await StorySeriesModel.findById(seriesObjectId).lean();
  if (!series || series.approvalMode !== 'per_episode') {
    return;
  }

  const episodes = await StoryEpisodeModel.find({ seriesId: series._id }).lean();
  if (episodes.length === 0) {
    return;
  }

  const total = episodes.length;
  const publishedCount = episodes.filter((e) => e.youtubeUploadStatus === 'published').length;
  const scheduledCount = episodes.filter(
    (e) => e.youtubeUploadStatus === 'scheduled' || e.youtubeUploadStatus === 'published'
  ).length;
  const approvedCount = episodes.filter((e) => e.approvalStatus === 'approved').length;
  const rejectedCount = episodes.filter((e) => e.approvalStatus === 'rejected').length;
  const awaitingCount = episodes.filter((e) => e.approvalStatus === 'awaiting_approval').length;
  const regenCount = episodes.filter((e) => e.approvalStatus === 'regeneration_required').length;

  let nextApproval: SeriesApprovalStatus = series.approvalStatus;
  if (approvedCount === total) {
    nextApproval = 'approved';
  } else if (approvedCount > 0) {
    nextApproval = 'partially_approved';
  } else if (rejectedCount === total) {
    nextApproval = 'rejected';
  } else if (awaitingCount > 0) {
    nextApproval = 'awaiting_approval';
  } else if (regenCount > 0) {
    nextApproval = 'regeneration_required';
  }

  let nextProd: SeriesProductionStatus = series.productionStatus;
  if (series.productionStatus !== 'paused') {
    if (publishedCount === total) {
      nextProd = 'published';
    } else if (scheduledCount === total) {
      nextProd = 'scheduled';
    } else if (scheduledCount > 0) {
      nextProd = 'partially_scheduled';
    } else if (approvedCount === total) {
      nextProd = 'approved';
    } else if (approvedCount > 0) {
      nextProd = 'partially_approved';
    } else if (rejectedCount === total) {
      nextProd = 'rejected';
    } else if (awaitingCount > 0) {
      nextProd = 'awaiting_approval';
    } else if (regenCount > 0) {
      nextProd = 'regeneration_required';
    }
  }

  await StorySeriesModel.updateOne(
    { _id: series._id },
    {
      $set: {
        approvalStatus: nextApproval,
        productionStatus: nextProd,
      },
    }
  );
}
