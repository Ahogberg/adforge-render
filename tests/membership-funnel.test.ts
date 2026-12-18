import { deliverPilotHandoff } from '../src/handoff.js';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { followUpTouches, runMembershipFollowUps } from '../src/follow-ups.js';
import { renderProspectPreview } from '../src/prospect-preview.js';
import { ProspectStore } from '../src/prospect-store.js';
import { createApp } from '../src/server.js';
import { ProjectStore } from '../src/store.js';
import { createCheckout, membershipChargeOk } from '../src/stripe.js';
import { intakeSchema, prospectInputSchema, type CampaignBundle, type Project, type Prospect } from '../src/types.js';

const SECRET = 'whsec_funnel';
const saved = {
  resendKey: config.resendKey,
  intakeFrom: config.intakeFrom,
  intakeReplyTo: config.intakeReplyTo,
  intakeNotifyTo: config.intakeNotifyTo,
  stripeSecretKey: config.stripeSecretKey,
  stripeWebhookSecret: config.stripeWebhookSecret,
  stripePilotPrice: config.stripePilotPrice,
  stripeMembershipPrice: config.stripeMembershipPrice,
  stripePilotCreditCoupon: config.stripePilotCreditCoupon,
};

let app: Awaited<ReturnType<typeof createApp>>;
const projects = new ProjectStore();

beforeAll(async () => {
  Object.assign(config, {
    stripeSecretKey: 'sk_test_x', stripeWebhookSecret: SECRET, stripePilotPrice: 'price_pilot', stripeMembershipPrice: 'price_member',
    stripePilotCreditCoupon: '', resendKey: '', intakeFrom: '', intakeNotifyTo: '',
  });
  app = await createApp();
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(config, { resendKey: '', intakeFrom: '', intakeNotifyTo: '', stripePilotCreditCoupon: '', stripeMembershipPrice: 'price_member' });
});

afterAll(() => Object.assign(config, saved));

function sign(body: string): string {
  const at = Math.floor(Date.now() / 1000);
  return `t=${at},v1=${createHmac('sha256', SECRET).update(`${at}.${body}`).digest('hex')}`;
}

function bundle(): CampaignBundle {
  return {
    campaignAngle: 'Angle', title: 'Guide title', subtitle: 'Subtitle', executiveSummary: 'Summary',
    sections: Array.from({ length: 4 }, (_, index) => ({ eyebrow: `P${index}`, title: `Section ${index}`, body: ['Body'] })),
    actionChecklist: ['One', 'Two', 'Three', 'Four'],
    linkedinPosts: Array.from({ length: 8 }, (_, index) => ({ hook: `Hook ${index}`, body: 'Post body', cta: 'Comment' })),
    emails: Array.from({ length: 3 }, (_, index) => ({ subject: `Subject ${index}`, preview: 'Preview', body: 'Body', cta: 'Reply' })),
    landingPage: { eyebrow: 'Guide', headline: 'Headline', subheadline: 'Sub', bullets: ['A', 'B', 'C'], formHeading: 'Get it', buttonLabel: 'Send' },
    sourceReferences: [],
  };
}

const intake = () => intakeSchema.parse({
  companyName: 'Pay Advisory', contactName: 'Sam Lee', contactEmail: 'sam@example.com', website: 'https://example.com',
  sourceType: 'podcast', transcript: '[00:00] Sam: Pricing changes fail in the handover.', audience: 'Partners', offer: 'Advice', callToAction: 'Reply',
});

async function readyProject(status: 'client-review' | 'approved' = 'client-review') {
  const project = await projects.create(intake(), 'live');
  return projects.update(project.id, {
    status, mode: 'live', bundle: bundle(), quality: { score: 100, checks: [], blockers: [] },
    artifacts: { pdf: '/x/guide.pdf', landingPage: '/x/landing.html', deliveryZip: '/x/z.zip', guidePages: ['/x/cover.png'] },
  });
}

function pilotEvent(projectId: string) {
  return { id: `evt_pilot_${projectId}`, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', payment_intent: `pi_${projectId}`, customer: 'cus_1', metadata: { projectId, plan: 'pilot' } } } };
}

async function webhook(event: object, status = 200) {
  const body = JSON.stringify(event);
  return request(app).post('/api/stripe/webhook').set('stripe-signature', sign(body)).set('content-type', 'application/json').send(body).expect(status);
}

function enableEmail() {
  Object.assign(config, { resendKey: 're_test', intakeFrom: 'Afterword <hello@example.com>', intakeNotifyTo: '' });
}

function mail<T>(value: T | undefined): T {
  if (!value) throw new Error('Expected an email');
  return value;
}

function mockEmail() {
  const sent: Array<{ to: string; subject: string; text: string; key: string }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string; text?: string };
    sent.push({ to: body.to[0] ?? '', subject: body.subject, text: body.text ?? '', key: new Headers(init?.headers).get('Idempotency-Key') ?? '' });
    return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
  });
  return sent;
}

const previewFields = {
  qualification: { score: 90, tier: 'A' as const, risks: [], fitReasons: ['a', 'b'], likelyAudience: 'Owners', likelyOffer: 'Advice', sourceSignal: 'Pricing', personalizationAngle: 'Handover' },
  preview: { campaignAngle: 'Pricing', guideTitle: 'Pricing', guideSubtitle: 'Guide', whyNow: 'Now', sourceMoment: 'Handover', articleAngles: ['a', 'b', 'c'], linkedinHooks: ['a', 'b', 'c'], outreachSubject: 'Pricing', outreachBody: 'Body' },
};

describe('membership checkout amount', () => {
  it('accepts USD 1,500, or USD 1,001 when the $499 credit is applied', () => {
    expect(membershipChargeOk({ currency: 'usd', amount_total: 150000 }, false)).toBe(true);
    expect(membershipChargeOk({ currency: 'usd', amount_subtotal: 150000, amount_total: 150000, total_details: { amount_discount: 0 } }, false)).toBe(true);
    expect(membershipChargeOk({ currency: 'usd', amount_total: 100100 }, true)).toBe(true);
    expect(membershipChargeOk({ currency: 'usd', amount_subtotal: 150000, amount_total: 100100, total_details: { amount_discount: 49900 } }, true)).toBe(true);
    expect(membershipChargeOk({ currency: 'eur', amount_total: 150000 }, false)).toBe(false);
    expect(membershipChargeOk({ currency: 'usd', amount_total: 49900 }, false)).toBe(false);
    expect(membershipChargeOk({ currency: 'usd', amount_total: 150000 }, true)).toBe(false);
    expect(membershipChargeOk({ currency: 'usd', amount_total: 100100 }, false)).toBe(false);
    expect(membershipChargeOk({ currency: 'usd', amount_subtotal: 100100, amount_total: 100100, total_details: { amount_discount: 49900 } }, true)).toBe(false);
  });

  it('refuses to send a customer to a membership session at the wrong currency or amount', async () => {
    const project = await readyProject();
    const checkout = vi.spyOn(globalThis, 'fetch');
    checkout.mockResolvedValueOnce(new Response(JSON.stringify({ currency: 'usd', amount_total: 150000, url: 'https://checkout.stripe.com/c/pay/ok' })));
    await expect(createCheckout(project, 'membership')).resolves.toContain('checkout.stripe.com');
    for (const body of [
      { currency: 'eur', amount_total: 150000 },
      { currency: 'usd', amount_total: 49900 },
    ]) {
      checkout.mockResolvedValueOnce(new Response(JSON.stringify({ ...body, url: 'https://checkout.stripe.com/c/pay/bad' })));
      await expect(createCheckout(project, 'membership')).rejects.toThrow('USD 1,500');
    }
    const delivered = await projects.update(project.id, { paidAt: new Date().toISOString(), paidPlan: 'pilot', reviewSentAt: new Date().toISOString() });
    config.stripePilotCreditCoupon = 'test_credit';
    checkout.mockResolvedValueOnce(new Response(JSON.stringify({
      currency: 'usd', amount_subtotal: 150000, amount_total: 100100, total_details: { amount_discount: 49900 }, url: 'https://checkout.stripe.com/c/pay/credit',
    })));
    await expect(createCheckout(delivered, 'membership')).resolves.toContain('/credit');
    expect(new URLSearchParams(String(checkout.mock.calls.at(-1)?.[1]?.body)).get('discounts[0][coupon]')).toBe('test_credit');
    checkout.mockResolvedValueOnce(new Response(JSON.stringify({ currency: 'usd', amount_total: 150000, url: 'https://checkout.stripe.com/c/pay/full' })));
    await expect(createCheckout(delivered, 'membership')).rejects.toThrow('USD 1,001');
  });
});

describe('pilot handoff email', () => {
  it('emails the review link once, records reviewSentAt, and ignores a replay', async () => {
    enableEmail();
    config.stripePilotCreditCoupon = 'test_credit';
    const project = await readyProject();
    const sent = mockEmail();
    const event = pilotEvent(project.id);
    await webhook(event);
    await webhook(event);
    expect(sent).toHaveLength(1);
    expect(mail(sent[0])).toMatchObject({ to: 'sam@example.com', key: `afterword-pilot-handoff-${project.id}` });
    expect(mail(sent[0]).subject).toContain('ready to review');
    expect(mail(sent[0]).text).toContain(`/review/${project.reviewToken}`);
    expect(mail(sent[0]).text).toContain('plan=membership');
    expect(mail(sent[0]).text).toContain('two recordings a month');
    expect(mail(sent[0]).text).toContain('Cancel anytime');
    expect(mail(sent[0]).text).toContain('$1,001');
    const saved = await projects.get(project.id);
    expect(saved?.paidPlan).toBe('pilot');
    expect(saved?.pilotHandoffEmail).toBe('review');
    expect(saved?.reviewSentAt).toBeTruthy();
    expect((await projects.get(project.id))?.reviewSentAt).toBe(saved?.reviewSentAt);
  });

  it('omits the credit when no coupon is configured', async () => {
    enableEmail();
    const project = await readyProject();
    const sent = mockEmail();
    await webhook(pilotEvent(project.id));
    expect(mail(sent[0]).text).toContain('two recordings a month');
    expect(mail(sent[0]).text).not.toContain('credited toward month 1');
  });

  it('sends a receipt when the campaign is not ready and does not start the credit clock', async () => {
    enableEmail();
    config.stripePilotCreditCoupon = 'test_credit';
    const project = await projects.create(intake(), 'live');
    const sent = mockEmail();
    await webhook(pilotEvent(project.id));
    expect(sent).toHaveLength(1);
    expect(mail(sent[0]).subject).toContain('Payment received');
    expect(mail(sent[0]).text).toContain('72 hours');
    expect(mail(sent[0]).text).not.toContain(`/review/${project.reviewToken}`);
    expect(mail(sent[0]).text).not.toContain('plan=membership');
    const saved = await projects.get(project.id);
    expect(saved?.pilotHandoffEmail).toBe('receipt');
    expect(saved?.reviewSentAt).toBeUndefined();
    const sample = await readyProject();
    const ready = await projects.update(project.id, {
      status: 'client-review', quality: sample.quality, bundle: sample.bundle, artifacts: sample.artifacts,
      nextEpisodes: ['Episode one', 'Episode two'],
    });
    await deliverPilotHandoff(projects, ready);
    const delivered = (await projects.get(project.id))!;
    await deliverPilotHandoff(projects, delivered);
    expect(sent).toHaveLength(2);
    expect(mail(sent[1]).key).not.toBe(mail(sent[0]).key);
    expect(mail(sent[1]).text).toContain('Episode two');
    expect(mail(sent[1]).text).toContain('credit=499');
    expect(delivered.reviewSentAt).toBeTruthy();
    expect(delivered.pilotHandoffEmail).toBe('review');
    await projects.update(project.id, { reviewSentAt: '2020-01-01T00:00:00Z' });
    await request(app).get('/pay/' + project.reviewToken + '?plan=membership&credit=499')
      .expect(303).expect('location', '/review/' + project.reviewToken + '?price=changed');
  });

  it('does nothing when email is not configured', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const project = await readyProject();
    await webhook(pilotEvent(project.id));
    expect(fetchSpy).not.toHaveBeenCalled();
    const saved = await projects.get(project.id);
    expect(saved?.paidAt).toBeTruthy();
    expect(saved?.pilotHandoffEmail).toBeUndefined();
    expect(saved?.reviewSentAt).toBeUndefined();
  });

  it('retries a failed handoff without sending a second email after it succeeds', async () => {
    enableEmail();
    const project = await readyProject();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ message: 'unavailable' }), { status: 500 });
      return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const event = pilotEvent(project.id);
    await webhook(event, 500);
    expect((await projects.get(project.id))?.paidAt).toBeTruthy();
    expect((await projects.get(project.id))?.reviewSentAt).toBeUndefined();
    await webhook(event);
    expect(calls).toBe(2);
    expect((await projects.get(project.id))?.pilotHandoffEmail).toBe('review');
    const sentAt = (await projects.get(project.id))?.reviewSentAt;
    expect(sentAt).toBeTruthy();
    await webhook(event);
    expect(calls).toBe(2);
    expect((await projects.get(project.id))?.reviewSentAt).toBe(sentAt);
  });

  it('does not send the pilot handoff when the checkout is a membership', async () => {
    enableEmail();
    const project = await readyProject();
    const sent = mockEmail();
    await webhook({ id: `evt_mem_${project.id}`, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', subscription: 'sub_1', customer: 'cus_1', metadata: { projectId: project.id, plan: 'membership' } } } });
    expect(sent).toHaveLength(0);
    const saved = await projects.get(project.id);
    expect(saved?.membershipStartedAt).toBeTruthy();
    expect(saved?.pilotHandoffEmail).toBeUndefined();
  });
});

describe('preview and review membership', () => {
  it('shows the optional membership before payment and the review link once paid', async () => {
    config.stripePilotCreditCoupon = 'test_credit';
    const prospects = new ProspectStore();
    const project = await readyProject();
    const lead = await prospects.create(prospectInputSchema.parse({
      companyName: 'Pay Advisory', website: 'https://example.com', contactEmail: 'sam@example.com',
      sourceUrl: `https://example.com/${project.id}`, sourceTitle: 'Pricing', sourceSummary: 'Why pricing fails in the handover.',
    }), 'live');
    await prospects.update(lead.id, previewFields);
    await request(app).post(`/api/prospects/${lead.id}/sample`).set('x-adforge-key', 'local-adforge-demo').send({ projectId: project.id }).expect(200);
    const unpaid = (await request(app).get(`/preview/${lead.previewToken}`).expect(200)).text;
    expect(unpaid).toContain('$499 once, no subscription required');
    expect(unpaid).toContain('Review your campaign within 72 hours');
    expect(unpaid).toContain('What you pay');
    expect(unpaid).toContain('$1,500/month');
    expect(unpaid).toContain('two recordings a month');
    expect(unpaid).toContain('Cancel anytime');
    expect(unpaid).toContain('$1,001');
    expect(unpaid).not.toContain(project.reviewToken);
    expect(unpaid).not.toContain('What happens next');

    await webhook(pilotEvent(project.id));
    const paid = (await request(app).get(`/preview/${lead.previewToken}`).expect(200)).text;
    expect(paid).toContain('Payment received');
    expect(paid).toContain('What happens next');
    expect(paid).not.toContain(project.reviewToken);
    expect(paid).not.toContain('plan=membership');
    expect(paid).not.toContain('/review/');
    expect(paid).not.toContain('/pay/');
    config.stripeMembershipPrice = '';
    const withoutMembership = (await request(app).get(`/preview/${lead.previewToken}`).expect(200)).text;
    expect(withoutMembership).not.toContain(project.reviewToken);
    expect(withoutMembership).not.toContain('Start membership');
  });

  it('renders the paid handoff from the preview template', () => {
    const prospect = {
      id: 'p', previewToken: 'tok', status: 'sent', createdAt: '', updatedAt: '', mode: 'live', events: [],
      input: prospectInputSchema.parse({
        companyName: 'Pay Advisory', website: 'https://example.com', sourceUrl: 'https://example.com/ep', sourceTitle: 'Pricing', sourceSummary: 'Why pricing fails in the handover.',
      }),
      ...previewFields,
    } as Prospect;
    const waiting = renderProspectPreview(prospect, undefined, 'paid');
    expect(waiting).toContain('within 72 hours');
    expect(waiting).not.toContain('Open your review');
    const checkout = renderProspectPreview(prospect, undefined, 'checkout');
    expect(checkout).toContain('$499 once, no subscription required');
    expect(checkout).not.toContain('credited toward month 1');
  });

  it('offers membership from client review and from approved, and not after a refund or during revision', async () => {
    const project = await readyProject();
    await webhook(pilotEvent(project.id));
    const review = (await request(app).get(`/review/${project.reviewToken}`).expect(200)).text;
    expect(review).toContain('Start membership · $1,500/month');
    expect(review).toContain('?plan&#x3D;membership');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ currency: 'usd', amount_total: 150000, url: 'https://checkout.stripe.com/c/pay/mem' })));
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(303);
    await projects.update(project.id, { status: 'approved' });
    expect((await request(app).get(`/review/${project.reviewToken}`).expect(200)).text).toContain('Start membership · $1,500/month');
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(303);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    config.stripePilotCreditCoupon = 'test_credit';
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(409);
    await projects.update(project.id, { reviewSentAt: new Date().toISOString(), nextEpisodes: ['Episode Alpha', 'Episode Beta'] });
    const offer = (await request(app).get(`/review/${project.reviewToken}`)).text;
    expect(offer).toContain('Episode Alpha');
    expect(offer).toContain('Episode Beta');
    expect(offer).toContain('Continue for $1,001');
    expect((await request(app).get(`/review/${project.reviewToken}`).expect(200)).text).toContain('$1,001');

    await projects.update(project.id, { status: 'revision' });
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(409);
    expect((await request(app).get(`/review/${project.reviewToken}`).expect(200)).text).not.toContain('plan&#x3D;membership');

    await projects.update(project.id, { status: 'approved', refundedAt: new Date().toISOString() });
    await request(app).get(`/pay/${project.reviewToken}?plan=membership`).expect(409);
  });
});

describe('day 3 and day 7 follow-ups', () => {
  const start = '2020-06-01T00:00:00.000Z';
  const at = (days: number) => Date.parse(start) + days * 86_400_000;

  function owed(extra: Partial<Project> = {}): Project {
    return {
      id: 'follow-up', intake: intake(), status: 'client-review', progress: 100, createdAt: start, updatedAt: start,
      transcript: 'Ready.', reviewToken: 'review-token', events: [], mode: 'live', paidAt: start, paidPlan: 'pilot', reviewSentAt: start, ...extra,
    };
  }

  async function persisted() {
    const project = await projects.create(intake(), 'live');
    return projects.update(project.id, { status: 'approved', paidAt: start, paidPlan: 'pilot', reviewSentAt: start });
  }

  it('is due on day 3 and day 7, once each, and only for a paid pilot still without membership', () => {
    const project = owed();
    expect(followUpTouches(project, at(3) - 1)).toEqual([]);
    expect(followUpTouches(project, at(3))).toEqual(['day3']);
    expect(followUpTouches(project, at(7))).toEqual(['day7']);
    expect(followUpTouches(project, at(14))).toEqual([]);
    expect(followUpTouches(owed({ membershipOptOut: true }), at(3))).toEqual([]);
    expect(followUpTouches(owed({ membershipFollowUps: { day3: new Date(at(6)).toISOString() } }), at(7))).toEqual([]);
    expect(followUpTouches(owed({ membershipFollowUps: { day3: start } }), at(7))).toEqual(['day7']);
    expect(followUpTouches(owed({ membershipFollowUps: { day3: start, day7: start } }), at(20))).toEqual([]);
    expect(followUpTouches(owed({ refundedAt: start }), at(7))).toEqual([]);
    expect(followUpTouches(owed({ membershipStartedAt: start }), at(7))).toEqual([]);
    expect(followUpTouches(owed({ paidPlan: 'membership' }), at(7))).toEqual([]);
    expect(followUpTouches(owed({ reviewSentAt: undefined }), at(7))).toEqual([]);
    expect(followUpTouches(owed({ paidAt: undefined }), at(7))).toEqual([]);
  });

  it('sends each touch once, mentions the credit only inside 14 days, and stays quiet when email or membership is off', async () => {
    enableEmail();
    config.stripePilotCreditCoupon = 'test_credit';
    const project = await persisted();
    const sent = mockEmail();
    const forProject = (id: string) => sent.filter((mail) => mail.key.includes(id));
    await runMembershipFollowUps(projects, at(3));
    await runMembershipFollowUps(projects, at(3));
    expect(forProject(project.id).map((mail) => mail.key)).toEqual([`afterword-membership-followup-day3-${project.id}`]);
    expect(mail(forProject(project.id)[0]).text).toContain(`/review/${project.reviewToken}`);
    expect(mail(forProject(project.id)[0]).text).toContain('plan=membership');
    expect(mail(forProject(project.id)[0]).text).toContain('two recordings a month');
    expect(mail(forProject(project.id)[0]).text).toContain('Cancel anytime');
    expect(mail(forProject(project.id)[0]).text).toContain('$1,001');
    await runMembershipFollowUps(projects, at(7));
    await runMembershipFollowUps(projects, at(8));
    expect(forProject(project.id).map((mail) => mail.key)).toEqual([
      `afterword-membership-followup-day3-${project.id}`,
      `afterword-membership-followup-day7-${project.id}`,
    ]);
    const recorded = await projects.get(project.id);
    expect(recorded?.membershipFollowUps?.day3).toBeTruthy();
    expect(recorded?.membershipFollowUps?.day7).toBeTruthy();

    const late = await persisted();
    await runMembershipFollowUps(projects, at(14));
    await runMembershipFollowUps(projects, at(14));
    const lateMails = forProject(late.id);
    expect(lateMails).toHaveLength(0);
    expect(lateMails.every((mail) => !mail.text.includes('credited toward month 1'))).toBe(true);

    config.resendKey = '';
    const quiet = await persisted();
    expect(await runMembershipFollowUps(projects, at(7))).toBe(0);
    expect((await projects.get(quiet.id))?.membershipFollowUps).toBeUndefined();
    await projects.update(quiet.id, { refundedAt: start });

    enableEmail();
    config.stripeMembershipPrice = '';
    const unpriced = await persisted();
    expect(followUpTouches(unpriced, at(7))).toEqual(['day7']);
    expect(await runMembershipFollowUps(projects, at(7))).toBe(0);
    expect((await projects.get(unpriced.id))?.membershipFollowUps).toBeUndefined();
    await projects.update(unpriced.id, { refundedAt: start });
  });

  it('does not record a touch when the provider rejects it, so the next run can try again', async () => {
    enableEmail();
    const project = await persisted();
    const sent: Array<{ key: string }> = [];
    let failed = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const key = new Headers(init?.headers).get('Idempotency-Key') ?? '';
      if (key.includes(project.id) && !failed) {
        failed = true;
        return new Response(JSON.stringify({ message: 'no' }), { status: 500 });
      }
      if (key.includes(project.id)) sent.push({ key });
      return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runMembershipFollowUps(projects, at(3));
    expect((await projects.get(project.id))?.membershipFollowUps?.day3).toBeUndefined();
    await runMembershipFollowUps(projects, at(3));
    expect(sent.map((mail) => mail.key).filter((key) => key.includes(project.id))).toEqual([`afterword-membership-followup-day3-${project.id}`]);
  });
});

describe('credit activation', () => {
  it('requires operator access and rejects a recurring discount', async () => {
    const activate = () => request(app).post('/api/projects/activate-credit');
    await activate().send({confirm:'USD499-once'}).expect(401);
    const mock = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({
      id: 'afterword_pilot_usd499_once_v1', amount_off: 49900, currency: 'usd', valid: true, duration: 'forever',
    }));
    await activate().set('x-adforge-key','local-adforge-demo').send({confirm:'USD499-once'}).expect(502);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(config.stripePilotCreditCoupon).toBe('');
  });
});

it('verifies monthly pricing and closes the unshared sessions even on interval mismatch', async () => {
  config.stripePilotCreditCoupon = 'test_credit';
  const verify = () => request(app).post('/api/projects/verify-membership')
    .set('x-adforge-key','local-adforge-demo').send({confirm:'verify-monthly'});
  let interval = 'month';
  const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/expire')) return Response.json({status:'expired'});
    const discount = new URLSearchParams(String(init?.body)).has('discounts[0][coupon]');
    return Response.json({id:'cs_demo',livemode:true,currency:'usd',amount_total:discount ? 100100 : 150000,
      line_items:{data:[{price:{id:config.stripeMembershipPrice,currency:'usd',unit_amount:150000,
        recurring:{interval,interval_count:1,usage_type:'licensed'}}}]}});
  });
  const result = await verify().expect(200);
  expect(result.body).toMatchObject({firstInvoice:100100,monthly:150000,expiredSessions:2});
  interval = 'year';
  await verify().expect(502);
  expect(calls.mock.calls.filter(([url]) => String(url).endsWith('/expire'))).toHaveLength(3);
});
