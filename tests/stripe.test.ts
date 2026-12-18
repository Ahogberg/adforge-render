import { ProspectStore } from '../src/prospect-store.js';
import { prospectInputSchema } from '../src/types.js';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { createApp } from '../src/server.js';
import { ProjectStore } from '../src/store.js';
import { paymentsEnabled, pilotCredit, verifyStripeEvent } from '../src/stripe.js';
import { intakeSchema, type CampaignBundle } from '../src/types.js';

const SECRET = 'whsec_test';
let app: Awaited<ReturnType<typeof createApp>>;
const projects = new ProjectStore();

beforeAll(async () => {
  Object.assign(config, { stripeSecretKey: 'sk_test_x', stripeWebhookSecret: SECRET, stripePilotPrice: 'price_pilot', stripeMembershipPrice: 'price_member' });
  app = await createApp();
});
afterEach(() => vi.restoreAllMocks());

function sign(body: string, secret = SECRET, at = Math.floor(Date.now() / 1000)): string {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
}

function bundle(): CampaignBundle {
  return {
    campaignAngle: 'Angle', title: 'Guide title', subtitle: 'Subtitle', executiveSummary: 'Summary',
    sections: Array.from({ length: 4 }, (_, index) => ({ eyebrow: `P${index}`, title: `Section ${index}`, body: ['Body'], pullQuote: undefined, sourceTimestamp: undefined })),
    actionChecklist: ['One', 'Two', 'Three', 'Four'],
    linkedinPosts: Array.from({ length: 8 }, (_, index) => ({ hook: `Hook ${index}`, body: 'Post body', cta: 'Comment' })),
    emails: Array.from({ length: 3 }, (_, index) => ({ subject: `Subject ${index}`, preview: 'Preview', body: 'Body', cta: 'Reply' })),
    landingPage: { eyebrow: 'Guide', headline: 'Headline', subheadline: 'Sub', bullets: ['A', 'B', 'C'], formHeading: 'Get it', buttonLabel: 'Send' },
    sourceReferences: [],
  };
}

async function reviewProject() {
  const project = await projects.create(intakeSchema.parse({
    companyName: 'Pay Advisory', contactName: 'Sam Lee', contactEmail: 'sam@example.com', website: 'https://example.com',
    sourceType: 'podcast', transcript: '[00:00] Sam: Pricing changes fail in the handover.', audience: 'Partners', offer: 'Advice', callToAction: 'Reply',
  }), 'demo');
  return projects.update(project.id, { status: 'client-review', bundle: bundle(), quality: { score: 100, checks: [], blockers: [] }, artifacts: { pdf: '/x/guide.pdf', landingPage: '/x/landing.html', deliveryZip: '/x/z.zip' } });
}

describe('Stripe signatures', () => {
  it('accepts a valid signature and rejects tampering or old events', () => {
    const body = JSON.stringify({ id: 'evt_1', type: 'x', data: { object: {} } });
    expect(verifyStripeEvent(Buffer.from(body), sign(body), SECRET).id).toBe('evt_1');
    expect(() => verifyStripeEvent(Buffer.from(`${body} `), sign(body), SECRET)).toThrow('Invalid');
    expect(() => verifyStripeEvent(Buffer.from(body), sign(body, SECRET, Math.floor(Date.now() / 1000) - 3600), SECRET)).toThrow('too old');
  });
});

describe('payments', () => {
  it('takes an attached live sample straight to pilot checkout and waits for the signed event', async () => {
    const prospects = new ProspectStore();
    const project = await reviewProject();
    const input = prospectInputSchema.parse({
      companyName: 'Pay Advisory', website: 'https://example.com', contactEmail: 'sam@example.com',
      sourceUrl: 'https://example.com/' + project.id, sourceTitle: 'Pricing', sourceSummary: 'Why pricing fails in the handover.',
    });
    const lead = await prospects.create(input, 'live');
    await prospects.update(lead.id, {
      qualification: { score: 90, tier: 'A', risks: [], fitReasons: ['a','b'], likelyAudience: 'Owners', likelyOffer: 'Advice', sourceSignal: 'Pricing', personalizationAngle: 'Handover' },
      preview: { campaignAngle: 'Pricing', guideTitle: 'Pricing', guideSubtitle: 'Guide', whyNow: 'Now', sourceMoment: 'Handover',
        articleAngles: ['a','b','c'], linkedinHooks: ['a','b','c'], outreachSubject: 'Pricing', outreachBody: 'Body' },
    });
    const path = '/preview/' + lead.previewToken;
    const post = () => request(app).post(path + '/checkout');
    const page = async () => (await request(app).get(path).expect(200)).text;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ currency: 'usd', amount_total: 49900, url: 'https://checkout.stripe.com/c/pay/cs_demo' })));
    expect(await page()).toContain('/apply?ref=');
    await post().expect(303);
    await projects.update(project.id, { artifacts: { ...project.artifacts!, guidePages: ['/x/cover.png'] } });
    await request(app).post('/api/prospects/' + lead.id + '/sample').set('x-adforge-key','local-adforge-demo').send({ projectId: project.id }).expect(200);
    await post().expect(303); // demo
    await projects.update(project.id, { mode: 'live', transcript: '' });
    await post().expect(303); // missing source
    await projects.update(project.id, { transcript: 'Sam: Pricing changes fail in the handover. '.repeat(10) });
    const html = await page();
    expect(html.match(/Get my full campaign/g)).toHaveLength(4);
    expect(html).toContain('$499 once');
    expect(html).toContain('Review your campaign within 72 hours');
    expect(html).not.toContain('Pay $500 via Stripe');
    expect(html).not.toContain('/apply');
    expect(html).not.toContain(project.reviewToken);
    expect(fetchMock).not.toHaveBeenCalled();
    await post().expect(303).expect('location','https://checkout.stripe.com/c/pay/cs_demo');
    const sent = new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sent.get('mode')).toBe('payment');
    expect(sent.has('line_items[0][price]')).toBe(false);
    expect(sent.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(sent.get('line_items[0][price_data][unit_amount]')).toBe('49900');
    expect(sent.get('line_items[0][price_data][product_data][name]')).toContain('Afterword');
    expect(sent.get('metadata[projectId]')).toBe(project.id);
    expect(sent.get('success_url')).toContain(path + '?confirming=1');
    expect(sent.toString()).not.toContain(project.reviewToken);
    const pending = (await request(app).get(path + '?confirming=1')).text;
    expect(pending).toContain('confirming your payment');
    expect(pending).toContain('?paymentStatus=1');
    expect(pending).not.toContain('Get my full campaign');
    await request(app).get(path + '?paymentStatus=1').expect('Cache-Control', /no-store/).expect(200, { paid: false });
    expect((await projects.get(project.id))?.paidAt).toBeUndefined();
    const body = JSON.stringify({ id: 'evt_' + project.id, type: 'checkout.session.completed', data: { object: {
      payment_status: 'paid', metadata: { projectId: project.id, plan: 'pilot' },
    } } });
    await request(app).post('/api/stripe/webhook').set('stripe-signature', sign(body)).set('content-type','application/json').send(body).expect(200);
    expect(await page()).toContain('Payment received');
    await request(app).get(path + '?paymentStatus=1').expect(200, { paid: true });
    expect((await request(app).get(path + '?confirming=1')).text).not.toContain('checkPayment');
    await post().expect(303);
    await projects.update(project.id, { refundedAt: new Date().toISOString() });
    expect(await page()).not.toContain('Get my full campaign');
    await post().expect(303);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('credits only the first 14 days from handoff, never a refund or renewal', async () => {
    const project = await reviewProject();
    const now = Date.now();
    const paid = { ...project, paidAt: new Date(now).toISOString(), paidPlan: 'pilot' as const };
    const delivered = { ...paid, reviewSentAt: paid.paidAt };
    const original = config.stripePilotCreditCoupon;
    try {
      config.stripePilotCreditCoupon = 'test_coupon';
      expect(pilotCredit(paid, now)).toBeUndefined();
      expect(pilotCredit(delivered, now + 14 * 86400000 - 1)).toBeTruthy();
      expect(pilotCredit(delivered, now + 14 * 86400000)).toBeUndefined();
      expect(pilotCredit({ ...delivered, refundedAt: paid.paidAt }, now)).toBeUndefined();
      expect(pilotCredit({ ...delivered, membershipStartedAt: paid.paidAt }, now)).toBeUndefined();
      config.stripePilotCreditCoupon = '';
      expect(pilotCredit(delivered, now)).toBeUndefined();
    } finally { config.stripePilotCreditCoupon = original; }
  });
  it('keeps the existing pilot opt-in and supports enabling checkout without a catalog price', () => {
    const saved = { stripePilotPrice: config.stripePilotPrice, stripePilotEnabled: config.stripePilotEnabled };
    try {
      config.stripePilotEnabled = undefined;
      expect(paymentsEnabled('pilot')).toBe(true);
      config.stripePilotPrice = '';
      expect(paymentsEnabled('pilot')).toBe(false);
      config.stripePilotEnabled = true;
      expect(paymentsEnabled('pilot')).toBe(true);
      config.stripePilotPrice = 'price_old';
      config.stripePilotEnabled = false;
      expect(paymentsEnabled('pilot')).toBe(false);
    } finally { Object.assign(config, saved); }
  });

  it('does not send a customer to a stale $500 price or the wrong currency', async () => {
    const project = await reviewProject();
    const checkout = vi.spyOn(globalThis, 'fetch');
    for (const [currency, amount_total] of [['usd', 50000], ['eur', 49900]]) {
      checkout.mockResolvedValueOnce(new Response(JSON.stringify({
        currency, amount_total, url: 'https://checkout.stripe.com/c/pay/wrong',
      })));
      const response = await request(app).get(`/pay/${project.reviewToken}?plan=pilot`).expect(503);
      expect(response.headers.location).toBeUndefined();
    }
  });

  it('offers the pilot on the review page and sends the client to Stripe Checkout', async () => {
    const project = await reviewProject();
    const html = (await request(app).get(`/review/${project.reviewToken}`).expect(200)).text;
    expect(html).toContain(`/pay/${project.reviewToken}?plan&#x3D;pilot`);
    expect(html).toContain('$499');
    expect(html).not.toContain('$500');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ currency: 'usd', amount_total: 49900, url: 'https://checkout.stripe.com/c/pay/cs_1' }), { status: 200 }));
    const response = await request(app).get(`/pay/${project.reviewToken}?plan=pilot`).expect(303);
    expect(response.headers.location).toBe('https://checkout.stripe.com/c/pay/cs_1');
    const sent = new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sent.get('mode')).toBe('payment');
    expect(sent.has('line_items[0][price]')).toBe(false);
    expect(sent.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(sent.get('line_items[0][price_data][unit_amount]')).toBe('49900');
    expect(sent.get('line_items[0][price_data][product_data][name]')).toContain('Afterword');
    expect(sent.get('metadata[projectId]')).toBe(project.id);
  });

  it('unlocks the files when Stripe confirms the pilot, then offers the membership', async () => {
    const project = await reviewProject();
    const body = JSON.stringify({ id: `evt_${project.id}`, type: 'checkout.session.completed', data: { object: { payment_status: 'paid', customer: 'cus_1', metadata: { projectId: project.id, plan: 'pilot' } } } });
    await request(app).post('/api/stripe/webhook').set('stripe-signature', 'bad').set('content-type', 'application/json').send(body).expect(400);
    expect((await projects.get(project.id))?.paidAt).toBeUndefined();
    await request(app).post('/api/stripe/webhook').set('stripe-signature', sign(body)).set('content-type', 'application/json').send(body).expect(200);
    const paid = await projects.get(project.id);
    expect(paid?.paidAt).toBeTruthy();
    expect(paid?.paidPlan).toBe('pilot');
    expect(paid?.stripeCustomerId).toBe('cus_1');
    await projects.update(project.id, { status: 'approved' });
    const html = (await request(app).get(`/review/${project.reviewToken}`).expect(200)).text;
    expect(html).toContain('?plan&#x3D;membership');
    const sent = () => request(app).post('/api/projects/' + project.id + '/review-sent').set('x-adforge-key', 'local-adforge-demo');
    const first = await sent().expect(200);
    expect(first.body.reviewSentAt).toBeTruthy();
    expect((await sent().expect(200)).body.reviewSentAt).toBe(first.body.reviewSentAt);
    const original = config.stripePilotCreditCoupon;
    try {
      config.stripePilotCreditCoupon = 'test_credit';
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        currency: 'usd', amount_subtotal: 150000, amount_total: 100100, total_details: { amount_discount: 49900 }, url: 'https://checkout.stripe.com/c/pay/cs_2',
      })));
      await request(app).get('/pay/' + project.reviewToken + '?plan=membership').expect(303);
      const checkout = new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(checkout.get('line_items[0][price]')).toBe('price_member');
      expect(checkout.get('discounts[0][coupon]')).toBe('test_credit');
    } finally { config.stripePilotCreditCoupon = original; }
    expect(html).toContain('Two recordings a month');
    expect(html).toContain('$1,500/month');
  });
});

describe('editor-written campaign checkout', () => {
  it('requires an operator, a matching source and a unique project, then records the payer', async () => {
    const old = config.openaiKey;
    try {
      config.openaiKey = 'test';
      const prospects = new ProspectStore();
      const lead = await prospects.create(prospectInputSchema.parse({
        companyName: 'Editorial', website: 'https://example.com', contactName: 'Editorial team',
        sourceUrl: 'https://example.com/' + crypto.randomUUID(), sourceTitle: 'Episode', sourceSummary: 'An episode about the timing of a deal.',
        offerHint: 'Plan your transaction',
      }), 'live');
      const path = '/preview/' + lead.previewToken;
      const endpoint = '/api/prospects/' + lead.id + '/worksheet';
      const publish = () => request(app).post(endpoint).set('x-adforge-key', 'local-adforge-demo');
      const payload = {
        worksheet: { notes: 'Source notes. '.repeat(40), sourceUrl: 'https://example.com/wrong',
          sections: Array(3).fill({ heading: 'Worksheet', text: 'Consider your exit. '.repeat(5) }),
          posts: Array(2).fill({ hook: 'First question', body: 'Prepare early. '.repeat(8), cta: 'Read the guide' }) },
        qualification: { score: 80, tier: 'A', risks: [], fitReasons: ['a','b'], likelyAudience: 'Owners', likelyOffer: 'Advice', sourceSignal: 'Exit', personalizationAngle: 'Plan' },
        preview: { campaignAngle: 'The question', guideTitle: 'Exit guide', guideSubtitle: 'Planning', whyNow: 'Timing', sourceMoment: 'Handover',
          articleAngles: ['a','b','c'], linkedinHooks: ['a','b','c'], outreachSubject: 'Exit', outreachBody: 'Body' },
      };
      await request(app).post(endpoint).send(payload).expect(401);
      await publish().send(payload).expect(409);
      payload.worksheet.sourceUrl = lead.input.sourceUrl;
      const { body: { projectId } } = await publish().send(payload).expect(201);
      await publish().send(payload).expect(409);
      const html = (await request(app).get(path).expect(200)).text;
      expect(html).toContain('Inside the guide');
      expect(html).not.toContain('Source notes.');
      expect(html.match(/Get my full campaign/g)).toHaveLength(4);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ currency:'usd',amount_total:49900,url:'https://checkout.stripe.com/test' }));
      await request(app).post(path+'/checkout').expect(303).expect('location','https://checkout.stripe.com/test');
      const body = JSON.stringify({ id: 'evt_'+projectId, type:'checkout.session.completed', data:{ object:{
        payment_status:'paid', customer_details:{email:'buyer@example.com'}, metadata:{projectId,plan:'pilot'}
      }}});
      await request(app).post('/api/stripe/webhook').set('stripe-signature', sign(body)).set('content-type','application/json').send(body).expect(200);
      expect((await projects.get(projectId))?.intake.contactEmail).toBe('buyer@example.com');
      expect((await request(app).get(path)).text).toContain('Payment received');
    } finally { config.openaiKey = old; }
  });
});
