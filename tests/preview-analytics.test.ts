import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { classifyPreviewRequest, parseAnalyticsQuery, summarizeEngagement, visitorHash } from '../src/preview-analytics.js';
import { PreviewAnalyticsStore } from '../src/preview-analytics-store.js';
import { ProspectStore } from '../src/prospect-store.js';
import { createApp } from '../src/server.js';
import { prospectInputSchema, type PreviewEngagementEvent } from '../src/types.js';

vi.mock('../src/config.js', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../src/config.js')>();
  return { config: { ...config, dataDir: await mkdtemp(join(tmpdir(), 'afterword-analytics-')), openaiKey: '', resendKey: '' } };
});
vi.mock('../src/brand.js', () => ({
  scrapeBrand: vi.fn().mockRejectedValue(new Error('Offline test')),
  closeBrowser: vi.fn(),
}));

const KEY = 'local-adforge-demo';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

let app: Awaited<ReturnType<typeof createApp>>;
const prospects = new ProspectStore();
const analytics = new PreviewAnalyticsStore();

beforeAll(async () => {
  app = await createApp();
  await prospects.initialize();
  await analytics.initialize();
});

function fakeRequest(overrides: {
  method?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  ip?: string;
  originalUrl?: string;
}) {
  const headers = Object.fromEntries(Object.entries(overrides.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  if (overrides.userAgent !== undefined) headers['user-agent'] = overrides.userAgent;
  return {
    method: overrides.method ?? 'GET',
    path: '/preview/token',
    originalUrl: overrides.originalUrl ?? '/preview/token',
    ip: overrides.ip ?? '203.0.113.10',
    socket: { remoteAddress: '127.0.0.1' },
    header: (name: string) => headers[name.toLowerCase()],
  } as Parameters<typeof classifyPreviewRequest>[0];
}

async function createPreviewProspect(suffix: string) {
  const prospect = await prospects.create(prospectInputSchema.parse({
    companyName: `Analytics ${suffix}`,
    website: `https://example.com/${suffix}`,
    contactName: 'Avery Stone',
    contactEmail: `avery-${suffix}@example.com`,
    sourceUrl: `https://example.com/${suffix}/webinar`,
    sourceTitle: 'How Expert Firms Build Trust',
    sourceSummary: 'Expert firms build trust when their useful internal knowledge becomes clear enough for a buyer to apply before a sales conversation.',
  }), 'demo');
  return prospects.update(prospect.id, {
    status: 'sent',
    sentAt: new Date(Date.now() - 120_000).toISOString(),
    qualification: { score: 90, tier: 'A', risks: [], fitReasons: ['a', 'b'], likelyAudience: 'Owners', likelyOffer: 'Advice', sourceSignal: 'Trust', personalizationAngle: 'Handover' },
    preview: {
      campaignAngle: 'Trust', guideTitle: 'Trust', guideSubtitle: 'Guide', whyNow: 'Now', sourceMoment: 'Handover',
      articleAngles: ['a', 'b', 'c'], linkedinHooks: ['a', 'b', 'c'], outreachSubject: 'Trust', outreachBody: 'Body',
    },
  });
}

async function waitForEvents(prospectId: string, count: number): Promise<PreviewEngagementEvent[]> {
  const started = Date.now();
  while (Date.now() - started < 2_000) {
    const events = await analytics.listByProspect(prospectId);
    if (events.length >= count) return events;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${count} analytics events`);
}

describe('preview bot detection', () => {
  it('treats browsers as humans and flags scanners, prefetchers, and HEAD requests', () => {
    expect(classifyPreviewRequest(fakeRequest({ userAgent: BROWSER_UA })).isBot).toBe(false);
    expect(classifyPreviewRequest(fakeRequest({ userAgent: BOT_UA })).botReason).toBe('bot-user-agent');
    expect(classifyPreviewRequest(fakeRequest({ userAgent: BROWSER_UA, method: 'HEAD' })).botReason).toBe('head');
    expect(classifyPreviewRequest(fakeRequest({ userAgent: BROWSER_UA, headers: { purpose: 'prefetch' } })).botReason).toBe('prefetch');
    expect(classifyPreviewRequest(fakeRequest({ userAgent: '' })).botReason).toBe('missing-user-agent');
    expect(classifyPreviewRequest(fakeRequest({ userAgent: 'Proofpoint URL Defense' })).isBot).toBe(true);
  });

  it('hashes the forwarded client address without storing the raw IP', () => {
    const request = fakeRequest({
      userAgent: BROWSER_UA,
      headers: { 'x-forwarded-for': '198.51.100.20, 10.0.0.1', 'user-agent': BROWSER_UA },
    });
    const signals = classifyPreviewRequest(request);
    expect(signals.visitorHash).toBe(visitorHash('198.51.100.20', BROWSER_UA));
    expect(signals.visitorHash).not.toContain('198.51.100.20');
    expect(signals.visitorHash).toHaveLength(32);
  });
});

describe('preview analytics summaries', () => {
  it('counts human views separately from bots and honours since', () => {
    const events: PreviewEngagementEvent[] = [
      { id: '1', at: '2026-01-01T00:00:00.000Z', type: 'preview_view', prospectId: 'p1', previewToken: 't', isBot: true, method: 'GET', path: '/preview/t', visitorHash: 'bot' },
      { id: '2', at: '2026-01-02T00:00:00.000Z', type: 'preview_view', prospectId: 'p1', previewToken: 't', isBot: false, method: 'GET', path: '/preview/t', visitorHash: 'human-a' },
      { id: '3', at: '2026-01-03T00:00:00.000Z', type: 'preview_view', prospectId: 'p1', previewToken: 't', isBot: false, method: 'GET', path: '/preview/t', visitorHash: 'human-a' },
      { id: '4', at: '2026-01-03T01:00:00.000Z', type: 'checkout_start', prospectId: 'p1', previewToken: 't', isBot: false, method: 'POST', path: '/preview/t/checkout', visitorHash: 'human-a' },
    ];
    const all = summarizeEngagement(events);
    expect(all.summary).toMatchObject({ totalViews: 3, humanViews: 2, botViews: 1, uniqueHumanVisitors: 1, checkoutClicks: 1 });
    expect(all.recentEvents.every((event) => !event.isBot)).toBe(true);
    const since = summarizeEngagement(events, { since: '2026-01-03T00:00:00.000Z', includeBots: true });
    expect(since.summary.totalViews).toBe(1);
    expect(since.recentEvents).toHaveLength(2);
    expect(() => parseAnalyticsQuery({ since: 'not-a-date' })).toThrow('ISO');
  });
});

describe('preview analytics API', () => {
  it('records preview views, filters bots by default, and exposes operator summaries', async () => {
    const prospect = await createPreviewProspect('views');
    await request(app).get(`/preview/${prospect.previewToken}`).set('User-Agent', BROWSER_UA).set('Referer', 'https://mail.example.com').expect(200);
    await request(app).get(`/preview/${prospect.previewToken}`).set('User-Agent', BOT_UA).expect(200);
    await request(app).head(`/preview/${prospect.previewToken}`).set('User-Agent', BROWSER_UA).expect(200);
    const events = await waitForEvents(prospect.id, 3);
    expect(events.filter((event) => event.type === 'preview_view')).toHaveLength(3);
    expect(events.filter((event) => !event.isBot)).toHaveLength(1);
    expect(events.find((event) => !event.isBot)?.referer).toBe('https://mail.example.com');
    expect(events.find((event) => !event.isBot)?.userAgent).toContain('Chrome/131');
    expect(events.every((event) => event.visitorHash && !event.visitorHash.includes('.'))).toBe(true);

    await request(app).get('/api/analytics/previews').expect(401);
    const humans = await request(app).get('/api/analytics/previews').query({ prospectId: prospect.id }).set('x-adforge-key', KEY).expect(200);
    expect(humans.body.includeBots).toBe(false);
    expect(humans.body.prospects).toHaveLength(1);
    expect(humans.body.prospects[0]).toMatchObject({
      prospectId: prospect.id,
      totalViews: 3,
      humanViews: 1,
      botViews: 2,
      uniqueHumanVisitors: 1,
      checkoutClicks: 0,
    });
    expect(humans.body.prospects[0].firstHumanViewAt).toBeTruthy();
    expect(humans.body.prospects[0].recentEvents).toHaveLength(1);
    expect(humans.body.prospects[0].recentEvents[0].isBot).toBe(false);

    const withBots = await request(app).get('/api/analytics/previews').query({ prospectId: prospect.id, includeBots: 'true' }).set('x-adforge-key', KEY).expect(200);
    expect(withBots.body.prospects[0].recentEvents).toHaveLength(3);

    const future = await request(app).get('/api/analytics/previews').query({ prospectId: prospect.id, since: '2099-01-01T00:00:00.000Z' }).set('x-adforge-key', KEY).expect(200);
    expect(future.body.prospects[0].humanViews).toBe(0);
    await request(app).get('/api/analytics/previews').query({ since: 'yesterday' }).set('x-adforge-key', KEY).expect(400);

    const listed = await request(app).get(`/api/prospects/${prospect.id}`).set('x-adforge-key', KEY).expect(200);
    expect(listed.body.engagement.humanViews).toBe(1);
    expect(listed.body.previewViews).toBe(1);
  });

  it('records checkout clicks without blocking the preview checkout redirect', async () => {
    const prospect = await createPreviewProspect('checkout');
    const response = await request(app).post(`/preview/${prospect.previewToken}/checkout`).set('User-Agent', BROWSER_UA);
    expect([303, 404]).toContain(response.status);
    const events = await waitForEvents(prospect.id, 1);
    expect(events[0]?.type).toBe('checkout_start');
    expect(events[0]?.isBot).toBe(false);
    const summary = await request(app).get('/api/analytics/previews').query({ token: prospect.previewToken }).set('x-adforge-key', KEY).expect(200);
    expect(summary.body.prospects[0].checkoutClicks).toBe(1);
    expect(summary.body.prospects[0].lastCheckoutClickAt).toBeTruthy();
  });

  it('does not fail the preview when analytics recording cannot persist', async () => {
    const prospect = await createPreviewProspect('failsafe');
    const spy = vi.spyOn(PreviewAnalyticsStore.prototype, 'record').mockRejectedValue(new Error('disk full'));
    await request(app).get(`/preview/${prospect.previewToken}`).set('User-Agent', BROWSER_UA).expect(200);
    spy.mockRestore();
  });
});
