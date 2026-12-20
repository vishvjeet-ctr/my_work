import { CategoryConfigModel, JobModel, TopicModel } from '../db/models/index.js';

/**
 * Category-Aware Weekly Shorts Content Calendar Planner.
 * Adapted from YouTube Agent Skills `yt-plan/SKILL.md`
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export interface CalendarSlot {
  slotIndex: number;
  dayLabel: string;
  categoryKey: string;
  topicId?: string;
  workingTitle: string;
  oneSentencePromise: string;
  readinessStatus: 'completed_video' | 'in_production' | 'queued_topic' | 'awaiting_approval' | 'suggested_discovery';
  approvalRequired: boolean;
}

export interface ContentCalendarPlan {
  weeklyHoursBudget: number;
  plannedSlots: CalendarSlot[];
  categoryCoverageCount: number;
  capacityNote: string;
}

const WEEK_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * Generates an actionable category-balanced production schedule from real queued/discovered topics
 * and existing finished Shorts, bounded by realistic operator capacity.
 */
export async function buildCategoryContentCalendar(weeklyHoursBudget = 6): Promise<ContentCalendarPlan> {
  const [categories, topics, jobs] = await Promise.all([
    CategoryConfigModel.find({ enabled: true }).sort({ priority: -1 }).lean(),
    TopicModel.find({ status: { $in: ['queued', 'awaiting_approval', 'in_progress', 'completed'] } })
      .sort({ 'explainableScore.overall': -1, updatedAt: -1 })
      .limit(40)
      .lean(),
    JobModel.find().sort({ createdAt: -1 }).limit(30).lean(),
  ]);

  const maxSlots = Math.max(3, Math.min(7, Math.floor(weeklyHoursBudget / 1.0)));
  const jobByTopicId = new Map(jobs.map((j) => [j.topicId.toString(), j]));
  const usedCategories = new Set<string>();
  const usedTopicIds = new Set<string>();
  const plannedSlots: CalendarSlot[] = [];

  // First pass: diversify across highest-priority enabled categories using real topics
  for (const cat of categories) {
    if (plannedSlots.length >= maxSlots) break;
    const match = topics.find((t) => t.categoryKey === cat.key && !usedTopicIds.has(t._id.toString()));
    if (!match) continue;

    usedTopicIds.add(match._id.toString());
    usedCategories.add(cat.key);
    const job = jobByTopicId.get(match._id.toString());

    const readinessStatus: CalendarSlot['readinessStatus'] =
      job?.status === 'completed'
        ? 'completed_video'
        : job?.status === 'running' || match.status === 'in_progress'
          ? 'in_production'
          : match.status === 'awaiting_approval'
            ? 'awaiting_approval'
            : 'queued_topic';

    plannedSlots.push({
      slotIndex: plannedSlots.length,
      dayLabel: WEEK_DAYS[plannedSlots.length % WEEK_DAYS.length]!,
      categoryKey: cat.key,
      topicId: match._id.toString(),
      workingTitle: match.title,
      oneSentencePromise: match.suggestedShortsAngle ?? match.goal ?? match.description ?? match.title,
      readinessStatus,
      approvalRequired: cat.approvalRequired || match.status === 'awaiting_approval',
    });
  }

  // Second pass: fill remaining capacity slots with unused top-scoring topics
  for (const t of topics) {
    if (plannedSlots.length >= maxSlots) break;
    if (usedTopicIds.has(t._id.toString())) continue;
    usedTopicIds.add(t._id.toString());
    const catKey = t.categoryKey ?? 'technology_ai';
    usedCategories.add(catKey);
    const job = jobByTopicId.get(t._id.toString());

    plannedSlots.push({
      slotIndex: plannedSlots.length,
      dayLabel: WEEK_DAYS[plannedSlots.length % WEEK_DAYS.length]!,
      categoryKey: catKey,
      topicId: t._id.toString(),
      workingTitle: t.title,
      oneSentencePromise: t.suggestedShortsAngle ?? t.goal ?? t.title,
      readinessStatus:
        job?.status === 'completed'
          ? 'completed_video'
          : t.status === 'awaiting_approval'
            ? 'awaiting_approval'
            : 'queued_topic',
      approvalRequired: t.status === 'awaiting_approval',
    });
  }

  return {
    weeklyHoursBudget,
    plannedSlots,
    categoryCoverageCount: usedCategories.size,
    capacityNote: `Sized to ${maxSlots} Shorts across ${usedCategories.size} categories within ~${weeklyHoursBudget}h/week review & approval capacity.`,
  };
}
