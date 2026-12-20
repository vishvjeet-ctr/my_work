import { lintPackaging, PackagingLintReport } from './packagingLinter.js';

/**
 * Search-Intent Description, Query Alignment & Tag Builder.
 * Adapted from YouTube Agent Skills `yt-seo/SKILL.md`
 * (https://github.com/Jakeschincariol/youtube-agent-skill)
 * Copyright (c) 2026 Jake Schincariol — Licensed under the MIT License.
 */

export interface SeoMetadataPackage {
  title: string;
  coverText: string;
  firstTwoLines: string;
  description: string;
  tags: string[];
  targetSearchQueries: string[];
  packagingLint: PackagingLintReport;
}

export function buildShortsSeoPackage(params: {
  topic: string;
  workingTitle: string;
  hook: string;
  descriptionSummary: string;
  categoryKey?: string;
  coverText?: string;
  compiledCredits?: string;
  sourceUrls?: string[];
}): SeoMetadataPackage {
  const cleanTitle = params.workingTitle.trim().slice(0, 95);
  const cover = (params.coverText ?? '').trim().slice(0, 32);

  // First two lines appear above "...more" and carry primary search queries + clear takeaway
  const line1 = params.hook.trim().replace(/\s+/g, ' ').slice(0, 140);
  const line2 = params.descriptionSummary.trim().replace(/\s+/g, ' ').slice(0, 160);
  const firstTwoLines = `${line1}\n${line2}`;

  const sections: string[] = [firstTwoLines];
  if (params.sourceUrls && params.sourceUrls.length > 0) {
    sections.push(`Sources:\n${params.sourceUrls.slice(0, 4).join('\n')}`);
  }
  if (params.compiledCredits?.trim()) {
    sections.push(params.compiledCredits.trim());
  }

  const description = sections.join('\n\n');

  // Disambiguating tags (max 15, no unrelated tag-stuffing)
  const rawTerms = `${params.topic} ${params.categoryKey?.replace(/_/g, ' ') ?? ''} YouTube Shorts`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);

  const tagSet = new Set<string>([params.topic.slice(0, 45).trim()]);
  if (params.categoryKey) {
    tagSet.add(params.categoryKey.replace(/_/g, ' '));
  }
  tagSet.add('shorts');
  for (const w of rawTerms) {
    if (tagSet.size >= 15) break;
    tagSet.add(w);
  }

  const targetSearchQueries = [
    params.topic.toLowerCase(),
    `how ${params.topic.toLowerCase()} works`,
    `${params.topic.toLowerCase()} explained shorts`,
  ];

  const packagingLint = lintPackaging(cleanTitle, cover);

  return {
    title: cleanTitle,
    coverText: cover,
    firstTwoLines,
    description,
    tags: Array.from(tagSet).slice(0, 15),
    targetSearchQueries,
    packagingLint,
  };
}
