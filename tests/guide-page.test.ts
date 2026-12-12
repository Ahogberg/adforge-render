import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { designSystemFor } from '../src/design.js';
import { emailHtml } from '../src/emails.js';
import { guidePageAsset, guidePageLive, parseLead, slugify, thanksPage, uniqueGuideSlug } from '../src/guide-page.js';
import { createApp } from '../src/server.js';
import { intakeSchema, type CampaignBundle, type Project } from '../src/types.js';

const intake = intakeSchema.parse({ companyName: 'Willow Virtual CFO, LLC', contactName: 'Ada', contactEmail: 'ada@example.com', website: 'https://willow.example', sourceType: 'webinar', audience: 'Owners', offer: 'CFO services', callToAction: 'Book a call', expertName: 'Ada' });

function project(id: string, extra: Partial<Project> = {}): Project {
  const now = new Date().toISOString();
  return { id, status: 'approved', progress: 100, createdAt: now, updatedAt: now, transcript: '', reviewToken: `t-${id}`, events: [], mode: 'demo', intake, ...extra };
}

const bundle = {
  title: 'The Cash Runway Playbook', subtitle: 'S', campaignAngle: 'A', executiveSummary: 'E', sections: [], actionChecklist: [], linkedinPosts: [], sourceReferences: [],
  landingPage: { eyebrow: 'E', headline: 'H', subheadline: 'S', bullets: [], formHeading: 'F', buttonLabel: 'Go' },
  emails: [
    { subject: 'Your guide is here', preview: 'Thirteen weeks of runway', body: 'First paragraph.\n\nSecond <paragraph>.\n\n- one\n- two', cta: 'Read the guide' },
    { subject: 'The second idea', preview: 'P2', body: 'Body two.', cta: 'Open chapter two' },
    { subject: 'Want help?', preview: 'P3', body: 'Body three.', cta: 'Book a call' },
  ],
} as unknown as CampaignBundle;

describe('hosted guide page', () => {
  it('turns a firm name into a clean, unique slug', () => {
    expect(slugify('Willow Virtual CFO, LLC')).toBe('willow-virtual-cfo');
    expect(slugify('Smith & Söner Advisory Inc.')).toBe('smith-and-soner-advisory');
    const taken = [project('a', { guideSlug: 'willow-virtual-cfo' }), project('b', { guideSlug: 'willow-virtual-cfo-2' })];
    expect(uniqueGuideSlug(project('c'), taken)).toBe('willow-virtual-cfo-3');
    expect(uniqueGuideSlug(project('a', { guideSlug: 'willow-virtual-cfo' }), taken)).toBe('willow-virtual-cfo');
  });

  it('goes live only once paid and approved, comes down on refund, and serves only the mockups', () => {
    const artifacts = { pdf: '/x/guide.pdf', landingPage: '/x/landing-page.html', deliveryZip: '/x/z.zip', mockups: { book: '/x/mockups/guide-mockup-book.png', spread: '/x/mockups/guide-mockup-spread.png', tablet: '/x/mockups/guide-mockup-tablet.png' } };
    const at = new Date().toISOString();
    expect(guidePageLive(project('d', { artifacts }))).toBe(false);
    // Paying for the pilot is not a decision to publish: the client is still reviewing.
    expect(guidePageLive(project('d', { artifacts, paidAt: at, status: 'client-review' }))).toBe(false);
    expect(guidePageLive(project('d', { artifacts, approvedAt: at }))).toBe(false);
    expect(guidePageLive(project('d', { artifacts, paidAt: at, approvedAt: at }))).toBe(true);
    // An approved campaign that goes back into revision is not public while it changes.
    expect(guidePageLive(project('d', { artifacts, paidAt: at, approvedAt: at, status: 'revision' }))).toBe(false);
    expect(guidePageLive(project('d', { artifacts, paidAt: at, approvedAt: at, refundedAt: at }))).toBe(false);
    expect(guidePageAsset(artifacts, 'guide-mockup-book.png')).toBe('/x/mockups/guide-mockup-book.png');
    expect(guidePageAsset(artifacts, 'guide.pdf')).toBeUndefined();
    expect(guidePageAsset(artifacts, '..%2Fcampaign.json')).toBeUndefined();
  });

  it('validates sign-ups and catches the honeypot', () => {
    expect(parseLead({ firstName: ' Ada ', email: 'ADA@Example.com' })).toEqual({ firstName: 'Ada', email: 'ada@example.com' });
    expect(parseLead({ firstName: 'Ada', email: 'not-an-email' })).toBeUndefined();
    expect(parseLead({ firstName: '', email: 'ada@example.com' })).toBeUndefined();
    expect(parseLead({ firstName: 'Bot', email: 'bot@example.com', website: 'http://spam' })).toEqual({ spam: true });
    expect(thanksPage(project('e', { bundle, guideSlug: 'willow' }), '<b>Ada</b>')).toContain('&lt;b&gt;Ada&lt;/b&gt;');
  });

  it('returns 404 for a guide that is not live', async () => {
    const app = await createApp();
    await request(app).get('/g/no-such-firm').expect(404);
    await request(app).post('/g/no-such-firm/lead').type('form').send({ firstName: 'Ada', email: 'ada@example.com' }).expect(404);
  });
});

describe('designed emails', () => {
  const design = designSystemFor(undefined, '#1F4D3A');
  const context = { company: 'Willow Virtual CFO', guideUrl: 'https://afterwordmonthly.com/g/willow', spreadUrl: 'https://afterwordmonthly.com/g/willow/mockups/guide-mockup-spread.png' };

  it('opens the first email with the spread mockup and links every CTA to the guide page', () => {
    const first = emailHtml(design, bundle, 0, context);
    expect(first).toContain(context.spreadUrl);
    expect(first).toContain('href="https://afterwordmonthly.com/g/willow"');
    expect(first).toContain('Second &lt;paragraph&gt;.');
    expect(first).toContain('<li style=');
    expect(first).toContain('Thirteen weeks of runway');
    expect(first).not.toMatch(/<style|class=/);
    const second = emailHtml(design, bundle, 1, context);
    expect(second).not.toContain('guide-mockup-spread');
    expect(second).toContain('Part 2 of 3');
  });
});

describe('client leads', () => {
  it('exports sign-ups as CSV and neutralises spreadsheet formulas', async () => {
    const { leadsCsv } = await import('../src/review.js');
    const csv = leadsCsv(project('f', { leads: [
      { firstName: 'Ada', email: 'ada@example.com', at: '2026-12-09T10:00:00.000Z' },
      { firstName: '=HYPERLINK("x")', email: 'b@example.com', at: '2026-12-09T11:00:00.000Z' },
    ] }));
    expect(csv.split('\n')[0]).toBe('signed_up_at,first_name,email');
    expect(csv).toContain('2026-12-09T10:00:00.000Z,Ada,ada@example.com');
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it('shows the readers on the paid review page only', async () => {
    const { renderReviewPage } = await import('../src/review.js');
    const leads = [{ firstName: 'Ada', email: 'ada@example.com', at: '2026-12-09T10:00:00.000Z' }];
    const artifacts = { pdf: '/x/guide.pdf', landingPage: '/x/landing-page.html', deliveryZip: '/x/z.zip' };
    const base = { bundle, quality: { score: 100, checks: [], blockers: [] } as never, artifacts, guideSlug: 'willow', leads };
    expect(renderReviewPage(project('g', { ...base, paidAt: '2026-12-09T09:00:00.000Z', approvedAt: '2026-12-09T09:30:00.000Z' }))).toContain('ada@example.com');
    expect(renderReviewPage(project('g', base))).not.toContain('ada@example.com');
  });
});
