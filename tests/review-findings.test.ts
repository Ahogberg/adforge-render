// Regression tests for the findings in the external review of 12 December 2026.
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { createApp } from '../src/server.js';
import { ProjectStore } from '../src/store.js';
import { paymentUpdate, type StripeEvent } from '../src/stripe.js';
import { sendApplicationEmails } from '../src/notifications.js';
import { intakeSchema, type CampaignBundle, type Project } from '../src/types.js';

const SECRET = 'whsec_findings';
const KEY = config.operatorKey;
let app: Awaited<ReturnType<typeof createApp>>;
const projects = new ProjectStore();

beforeAll(async () => {
  Object.assign(config, { stripeSecretKey: 'sk_test_x', stripeWebhookSecret: SECRET, stripePilotPrice: 'price_pilot', stripeMembershipPrice: 'price_member' });
  app = await createApp();
});
afterEach(() => vi.restoreAllMocks());

const intake = () => intakeSchema.parse({ companyName: 'Findings Co', contactName: 'Fay Tester', contactEmail: 'fay@example.com', website: 'https://example.com', sourceType: 'podcast', sourceUrl: 'https://example.com/ep1', audience: 'Owners', offer: 'Advisory', callToAction: 'Reply' });

function bundle(title = 'Draft title'): CampaignBundle {
  return {
    campaignAngle: 'Angle', title, subtitle: 'Subtitle', executiveSummary: 'Summary',
    sections: Array.from({ length: 4 }, (_, index) => ({ eyebrow: `P${index}`, title: `Section ${index}`, body: ['Body'], pullQuote: undefined, sourceTimestamp: undefined })),
    actionChecklist: ['One', 'Two', 'Three', 'Four'],
    linkedinPosts: Array.from({ length: 8 }, (_, index) => ({ hook: `Hook ${index}`, body: 'Post body', cta: 'Comment' })),
    emails: Array.from({ length: 3 }, (_, index) => ({ subject: `Subject ${index}`, preview: 'Preview', body: 'Body', cta: 'Reply' })),
    landingPage: { eyebrow: 'Guide', headline: 'Headline', subheadline: 'Sub', bullets: ['A', 'B', 'C'], formHeading: 'Get it', buttonLabel: 'Send' },
    sourceReferences: [],
  };
}

function sign(body: string): string {
  const at = Math.floor(Date.now() / 1000);
  return `t=${at},v1=${createHmac('sha256', SECRET).update(`${at}.${body}`).digest('hex')}`;
}

async function webhook(event: object) {
  const body = JSON.stringify(event);
  return request(app).post('/api/stripe/webhook').set('stripe-signature', sign(body)).set('content-type', 'application/json').send(body).expect(200);
}

describe('project store', () => {
  it('keeps accepting writes after one write fails, and the caller gets its own error', async () => {
    const project = await projects.create(intake(), 'demo');
    await expect(projects.update('no-such-project', { progress: 1 })).rejects.toThrow('Project not found');
    const updated = await projects.update(project.id, { progress: 42 });
    expect(updated.progress).toBe(42);
  });

  it('keeps both of two simultaneous sign-ups, and one of two identical ones', async () => {
    const project = await projects.create(intake(), 'demo');
    const at = new Date().toISOString();
    await Promise.all([
      projects.addLead(project.id, { firstName: 'Ada', email: 'ada@example.com', at }),
      projects.addLead(project.id, { firstName: 'Bo', email: 'bo@example.com', at }),
      projects.addLead(project.id, { firstName: 'Ada', email: 'ada@example.com', at }),
    ]);
    expect((await projects.get(project.id))?.leads?.map((lead) => lead.email).sort()).toEqual(['ada@example.com', 'bo@example.com']);
  });
});

describe('review link', () => {
  it('never shows a draft that failed the quality gate, and works as a status page before review', async () => {
    const project = await projects.create(intake(), 'live');
    await projects.update(project.id, { status: 'failed', bundle: bundle('Secret failed draft'), quality: { score: 40, checks: [], blockers: ['Quotes verified against source'] } });
    const failed = await request(app).get(`/review/${project.reviewToken}`).expect(200);
    expect(failed.text).not.toContain('Secret failed draft');
    expect(failed.text).toContain('in production');
    await request(app).get(`/review/${project.reviewToken}/assets/guide-page-01.jpg`).expect(404);

    const paidReturn = await request(app).get(`/review/${project.reviewToken}?paid=pilot`).expect(200);
    expect(paidReturn.text).toContain('Payment received');
    expect(paidReturn.text).toContain('not be charged twice');
    const cancelled = await request(app).get(`/review/${project.reviewToken}?payment=cancelled`).expect(200);
    expect(cancelled.text).toContain('Nothing was charged');
  });

  it('shows a cancelled-payment notice on a ready review page', async () => {
    const project = await projects.create(intake(), 'demo');
    await projects.update(project.id, { status: 'client-review', bundle: bundle('Passed draft'), quality: { score: 100, checks: [], blockers: [] }, artifacts: { pdf: '/x/g.pdf', landingPage: '/x/l.html', deliveryZip: '/x/z.zip' } });
    const page = await request(app).get(`/review/${project.reviewToken}?payment=cancelled`).expect(200);
    expect(page.text).toContain('Passed draft');
    expect(page.text).toContain('Payment was cancelled');
  });
});

describe('source before payment and production', () => {
  it('asks for the recording before taking payment or running a live project', async () => {
    const project = await projects.create(intake(), 'live');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await request(app).get(`/pay/${project.reviewToken}?plan=pilot`).expect(409);
    expect(fetchSpy).not.toHaveBeenCalled();
    await request(app).post(`/api/projects/${project.id}/run`).set('x-adforge-key', KEY).expect(409);
    await request(app).post(`/api/projects/${project.id}/source`).set('x-adforge-key', KEY).send({ transcript: 'too short' }).expect(400);
    const added = await request(app).post(`/api/projects/${project.id}/source`).set('x-adforge-key', KEY).send({ transcript: 'Host: Welcome. '.repeat(30) }).expect(200);
    await request(app).post(`/api/projects/${project.id}/run`).set('x-adforge-key', KEY).expect(409);
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(409);
    const paid = await request(app).post(`/api/projects/${project.id}/mark-paid`).set('x-adforge-key', KEY).expect(200);
    expect(paid.body.paidPlan).toBe('pilot');
    expect(added.body.transcript).toContain('Welcome');
    expect(added.body.events.at(-1).message).toContain('Transcript added');
  });

  it('keeps the chosen start in the intake', () => {
    const parsed = intakeSchema.parse({ ...intake(), startTiming: 'next-month', episodeTitle: 'Ep 30: Cash flow' });
    expect(parsed.startTiming).toBe('next-month');
    expect(parsed.episodeTitle).toBe('Ep 30: Cash flow');
  });
});

describe('Stripe events', () => {
  const base = (extra: Partial<Project> = {}): Project => ({ id: 'p1', intake: intake(), status: 'approved', progress: 100, createdAt: '', updatedAt: '', transcript: '', reviewToken: 't', events: [], mode: 'live', ...extra });
  const membership = (id: string, subscription = 'sub_1'): StripeEvent => ({ id, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', subscription, customer: 'cus_1', metadata: { projectId: 'p1', plan: 'membership' } } } });

  it('ignores an event it already applied', () => {
    const first = paymentUpdate(membership('evt_1'), base());
    expect(first?.patch.membershipStartedAt).toBeTruthy();
    expect(paymentUpdate(membership('evt_1'), base(first?.patch))).toBeUndefined();
  });

  it('does not restart a membership that ended when a late checkout event arrives', () => {
    const ended = base({ paidAt: 'x', stripeSubscriptionId: 'sub_1', membershipStartedAt: '2026-12-01T00:00:00Z', membershipEndedAt: '2026-12-05T00:00:00Z' });
    expect(paymentUpdate(membership('evt_late'), ended)).toBeUndefined();
    // A genuinely new subscription does start again.
    const renewed = paymentUpdate(membership('evt_new', 'sub_2'), ended);
    expect(renewed?.patch.membershipEndedAt).toBeUndefined();
    expect(renewed?.patch.stripeSubscriptionId).toBe('sub_2');
  });

  it('takes the guide page down on a full refund, matched by the payment intent', async () => {
    const project = await projects.create(intake(), 'demo');
    const now = new Date().toISOString();
    await projects.update(project.id, { status: 'approved', approvedAt: now, guideSlug: `findings-${project.id.slice(0, 6)}`, bundle: bundle(), quality: { score: 100, checks: [], blockers: [] }, artifacts: { pdf: '/x/g.pdf', landingPage: '/x/l.html', deliveryZip: '/x/z.zip' } });
    await webhook({ id: `evt_paid_${project.id}`, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', payment_intent: `pi_${project.id}`, customer: 'cus_9', metadata: { projectId: project.id, plan: 'pilot' } } } });
    expect((await projects.get(project.id))?.stripePaymentIntentId).toBe(`pi_${project.id}`);
    await webhook({ id: `evt_refund_${project.id}`, type: 'charge.refunded', data: { object: { refunded: true, payment_intent: `pi_${project.id}`, metadata: {} } } });
    const refunded = await projects.get(project.id);
    expect(refunded?.refundedAt).toBeTruthy();
    await request(app).get(`/g/${refunded?.guideSlug}`).expect(404);
    // A replayed payment event does not bring it back.
    await webhook({ id: `evt_paid_${project.id}`, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', payment_intent: `pi_${project.id}`, metadata: { projectId: project.id, plan: 'pilot' } } } });
    expect((await projects.get(project.id))?.refundedAt).toBe(refunded?.refundedAt);
  });
});

describe('application emails', () => {
  it('sends the operator alert even when the client confirmation is rejected', async () => {
    Object.assign(config, { resendKey: 're_test', intakeFrom: 'Afterword <hello@example.com>', intakeNotifyTo: 'ops@example.com' });
    const sent: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const to = (JSON.parse(String(init?.body)) as { to: string[] }).to[0] ?? '';
      if (to === 'fay@example.com') return new Response(JSON.stringify({ message: 'Recipient rejected' }), { status: 422 });
      sent.push(to);
      return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const project = await projects.create(intake(), 'live');
    expect(await sendApplicationEmails(project)).toEqual({ confirmation: 'failed', operator: 'sent' });
    expect(sent).toEqual(['ops@example.com']);
    Object.assign(config, { resendKey: '', intakeFrom: '', intakeNotifyTo: '' });
  });
});
