import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { connectMongo, disconnectMongo } from '../src/db/connection.js';
import { runChannelFactoryAudit } from '../src/intelligence/channelAudit.js';
import { buildCategoryContentCalendar } from '../src/intelligence/contentCalendar.js';
import { lintPackaging } from '../src/intelligence/packagingLinter.js';
import { buildShortsSeoPackage } from '../src/intelligence/seoGenerator.js';
import { createDashboardApp } from '../src/server/app.js';
import { createObjectStorage } from '../src/storage/factory.js';

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI ?? 'mongodb://127.0.0.1:27017/yt_factory_test?replicaSet=rs0';

describe('Stage 8 — Packaging, SEO, Calendar, Audit & Express Dashboard', () => {
  let baseUrl = '';
  let closeServer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    await connectMongo(TEST_MONGO_URI);
    const env = loadEnv({
      PIPELINE_MODE: 'mock',
      MONGODB_URI: TEST_MONGO_URI,
      STORAGE_PROVIDER: 'local_s3',
    });
    const storage = createObjectStorage(env, 'local_s3');
    const app = createDashboardApp({ env, storage });
    const server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((res) => server.close(() => res()));
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    await disconnectMongo();
  });

  it('lints packaging title + cover pairings cleanly without repeating words', () => {
    const weak = lintPackaging('The Amazing Secret AI Agents That Are Crazy Best', 'AI AGENTS SECRET');
    expect(weak.score).toBeLessThan(65);
    expect(weak.issues.some((i) => i.code === 'duplicate')).toBe(true);
    expect(weak.issues.some((i) => i.code === 'vague')).toBe(true);

    const strong = lintPackaging('Why 73% of AI Agents Loop Until Locked', 'STOP INFINITE RETRIES');
    expect(strong.score).toBeGreaterThan(weak.score);
    expect(strong.issues.some((i) => i.code === 'duplicate')).toBe(false);
  });

  it('builds search-aligned Shorts SEO metadata with preserved credits and <= 15 tags', () => {
    const seo = buildShortsSeoPackage({
      topic: 'Database Leases for AI Agents',
      workingTitle: 'Why 73% of AI Agents Loop Until Locked',
      hook: 'One missing database lease causes duplicate paid LLM calls in seconds.',
      descriptionSummary: 'How MongoDB atomic leases stop duplicate worker billing.',
      categoryKey: 'technology_ai',
      coverText: 'STOP DUPLICATE RUNS',
      compiledCredits: 'Video by Author on pexels (https://www.pexels.com/video/1)',
    });

    expect(seo.tags.length).toBeLessThanOrEqual(15);
    expect(seo.description).toContain('Video by Author on pexels');
    expect(seo.targetSearchQueries).toHaveLength(3);
  });

  it('computes content calendar & channel audit from real MongoDB state', async () => {
    const cal = await buildCategoryContentCalendar(6);
    expect(cal.weeklyHoursBudget).toBe(6);

    const audit = await runChannelFactoryAudit(10);
    expect(audit.singleBiggestFix.length).toBeGreaterThan(10);
    expect(['measured', 'not_provided']).toContain(audit.retentionDataStatus);
  });

  it('serves Express HTML/CSS/Vanilla JS UI and REST endpoints cleanly with autoPublishEnabled=false', async () => {
    const home = await fetch(`${baseUrl}/`);
    expect(home.status).toBe(200);
    const html = await home.text();
    expect(html).toContain('AI Shorts Factory');
    expect(html).toContain('/app.js');

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    expect(health.ok).toBe(true);
    expect(health.autoPublishEnabled).toBe(false);

    const overview = await (await fetch(`${baseUrl}/api/overview`)).json();
    expect(overview.categoriesEnabled).toBeGreaterThanOrEqual(10);
    expect(overview.autoPublishEnabled).toBe(false);

    const cats = await (await fetch(`${baseUrl}/api/categories`)).json();
    expect(cats.categories.length).toBeGreaterThanOrEqual(10);

    const motion = await (await fetch(`${baseUrl}/api/motion/templates`)).json();
    expect(motion.templates).toHaveLength(6);
    expect(motion.antiPptEnforced).toBe(true);
    expect(motion.offlineGsapBundled).toBe(true);

    const lintRes = await fetch(`${baseUrl}/api/packaging/lint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '3 Database Locks Every AI Worker Needs',
        thumbnailText: 'STOP DUPLICATE RUNS',
      }),
    });
    expect(lintRes.status).toBe(200);
    const lintData = await lintRes.json();
    expect(lintData.report.score).toBeGreaterThanOrEqual(75);
  });
});
