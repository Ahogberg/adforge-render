import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server.js';

// A sent demo must never be reused by the next run. Do not fetch a public
// website or use any configured providers in the manual outreach test.
vi.mock('../src/config.js', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../src/config.js')>();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { config: { ...config, dataDir: await mkdtemp(join(tmpdir(), 'afterword-api-')),
    postalAddress: 'Test Street 1, London', openaiKey: '', resendKey: '', outreachViaResend: false } };
});
vi.mock('../src/brand.js', () => ({
  scrapeBrand: vi.fn().mockRejectedValue(new Error('Offline test')),
  closeBrowser: vi.fn(),
}));

let app: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => { app = await createApp(); });

describe('production API', () => {
  it('reports service health and operating mode', async () => {
    const response = await request(app).get('/health').expect(200);
    expect(response.body.service).toBe('adforge-production-engine');
    expect(['demo', 'live']).toContain(response.body.mode);
    expect(response.body.outreach).toBe('manual');
  });

  it('prepares approved outreach for manual sending and records it once', async () => {
    const KEY = 'local-adforge-demo';
    const created = await request(app).post('/api/prospects/demo/create').set('x-adforge-key', KEY).expect(202);
    const id = created.body.id as string;
    let status = '';
    for (let attempt = 0; attempt < 50 && status !== 'preview-ready'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = (await request(app).get(`/api/prospects/${id}`).set('x-adforge-key', KEY).expect(200)).body.status;
    }
    expect(status).toBe('preview-ready');
    await request(app).post(`/api/prospects/${id}/mark-sent`).set('x-adforge-key', KEY).send({ confirm: true }).expect(500);
    await request(app).post(`/api/prospects/${id}/approve`).set('x-adforge-key', KEY).expect(200);
    const prepared = await request(app).post(`/api/prospects/${id}/send`).set('x-adforge-key', KEY).send({ confirm: true }).expect(200);
    expect(prepared.body.status).toBe('manual');
    expect(prepared.body.email.body).toContain('/preview/');
    await request(app).post(`/api/prospects/${id}/mark-sent`).set('x-adforge-key', KEY).send({}).expect(400);
    const sent = await request(app).post(`/api/prospects/${id}/mark-sent`).set('x-adforge-key', KEY).send({ confirm: true }).expect(200);
    expect(sent.body.status).toBe('sent');
    expect(sent.body.sentAt).toBeTruthy();
    await request(app).post(`/api/prospects/${id}/mark-sent`).set('x-adforge-key', KEY).send({ confirm: true }).expect(500);
  });

  it('drafts an intro before a preview, records it separately and respects opt-outs', async () => {
    const key = 'local-adforge-demo';
    const contactEmail = 'intro@example.com';
    const created = await request(app).post('/api/prospects').set('x-adforge-key', key).send({
      companyName: 'Test Co', contactEmail, website: 'https://example.com', sourceUrl: 'https://example.com/intro',
      sourceTitle: 'Cash and profit', sourceSummary: 'A practical discussion of cash flow.',
    }).expect(201);
    const path = `/api/prospects/${created.body.id}/intro`;
    const observation = 'I liked your cash example at 12:30.';
    const intro = () => request(app).post(path).set('x-adforge-key', key);
    await intro().send({ observation: 'Take a look at https://example.com' }).expect(400);
    const draft = await intro().send({ observation }).expect(200);
    expect(draft.body.email.body).toContain('Test Street 1');
    expect(draft.body.email.body).not.toContain('https://');
    await intro().send({ observation, confirm: true }).expect(200);
    await intro().send({ observation }).expect(409);
    const record = await request(app).get(`/api/prospects/${created.body.id}`).set('x-adforge-key', key);
    expect(record.body.firstContactAt).toBeTruthy();
    expect(record.body.sentAt).toBeUndefined();
    await request(app).post('/api/suppressions').set('x-adforge-key', key).send({ value: contactEmail }).expect(201);
    await request(app).get(`/api/prospects/${created.body.id}`).set('x-adforge-key', key).expect(res => {
      expect(res.body.status).toBe('unsubscribed');
    });
  });

  it('protects the operator project list', async () => {
    await request(app).get('/api/projects').expect(401);
    await request(app).get('/api/projects').set('x-adforge-key', 'local-adforge-demo').expect(200);
  });

  it('imports prospects from CSV while keeping the database operator-only', async () => {
    await request(app).get('/api/prospects').expect(401);
    const csv = [
      'companyName,website,contactName,contactEmail,role,country,sourceUrl,sourceTitle,sourceSummary,offerHint',
      'CSV Advisory,https://example.org,Alex Smith,alex@example.org,Partner,UK,https://example.org/webinar,Operating Better,This source explains how specialist teams turn expertise into repeatable client decisions.,Operational advisory',
    ].join('\n');
    const response = await request(app)
      .post('/api/prospects/import')
      .set('x-adforge-key', 'local-adforge-demo')
      .attach('file', Buffer.from(csv), { filename: 'prospects.csv', contentType: 'text/csv' })
      .expect(201);
    expect(response.body.created + response.body.duplicates).toBe(1);
  });

  it('lets the operator correct preview copy by hand, within limits', async () => {
    const KEY = 'local-adforge-demo';
    const created = await request(app).post('/api/prospects/demo/create').set('x-adforge-key', KEY).expect(202);
    const id = created.body.id as string;
    let prospect = created.body;
    for (let i = 0; i < 50 && !prospect.preview; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      prospect = (await request(app).get(`/api/prospects/${id}`).set('x-adforge-key', KEY)).body;
    }
    await request(app).post(`/api/prospects/${id}/preview`).send({ whyNow: 'New intro' }).expect(401);
    await request(app).post(`/api/prospects/${id}/preview`).set('x-adforge-key', KEY).send({ outreachBody: 'no' }).expect(400);
    const edited = await request(app).post(`/api/prospects/${id}/preview`).set('x-adforge-key', KEY).send({ whyNow: 'One episode, turned into the guide your clients keep.' }).expect(200);
    expect(edited.body.preview.whyNow).toBe('One episode, turned into the guide your clients keep.');
    expect(edited.body.preview.guideTitle).toBe(prospect.preview.guideTitle);
  });
});
