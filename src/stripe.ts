import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import type { Project } from './types.js';

export type Plan = 'pilot' | 'membership';

export function paymentsEnabled(plan?: Plan): boolean {
  if (!config.stripeSecretKey || !config.stripeWebhookSecret) return false;
  // Preserve the existing opt-in on installations with the legacy Price ID.
  if (plan === 'pilot') return config.stripePilotEnabled ?? Boolean(config.stripePilotPrice);
  if (plan === 'membership') return Boolean(config.stripeMembershipPrice);
  return Boolean(config.stripePilotPrice || config.stripeMembershipPrice);
}

/** Which plan the review page offers next: the pilot until something is paid, then the membership. */
export function nextPlan(project: Project): Plan | undefined {
  if (project.refundedAt) return undefined;
  if (project.membershipStartedAt && !project.membershipEndedAt) return undefined;
  if (!project.paidAt) return paymentsEnabled('pilot') ? 'pilot' : undefined;
  return paymentsEnabled('membership') ? 'membership' : undefined;
}

// The first handoff starts the clock. Revisions never reset the credit.
export function pilotCredit(project: Project, now = Date.now()): string | undefined {
  if (!project.paidAt || project.paidPlan !== 'pilot' || project.refundedAt ||
      project.membershipStartedAt || !project.reviewSentAt || !config.stripePilotCreditCoupon) return;
  const start = Date.parse(project.reviewSentAt);
  const end = start + 14 * 86400000;
  if (start <= now && now < end) return new Date(end).toISOString();
}

// Stripe catalog amounts are immutable. Never use the legacy $500 Price ID
// for the advertised $499 campaign. The browser cannot supply the amount.
export const firstCampaignCents = 49900;
/** $1,500/month membership, before the optional $499 pilot credit. */
export const membershipCents = 150_000;
/** First membership invoice when the $499 credit coupon is applied: $1,001. */
export const membershipWithCreditCents = membershipCents - firstCampaignCents;

export function membershipTerms(credit: boolean): string {
  return (credit
    ? 'Your $499 counts toward your first month. Start within 14 days of your review email for $1,001, then $1,500/month.'
    : 'Membership is $1,500/month.') + ' We turn two recordings a month into two complete campaigns. Cancel anytime.';
}

export function customerReviewUrl(reviewToken: string): string {
  return `${config.publicUrl.replace(/\/$/, '')}/review/${encodeURIComponent(reviewToken)}`;
}

export function customerMembershipUrl(reviewToken: string): string {
  return `${config.publicUrl.replace(/\/$/, '')}/pay/${encodeURIComponent(reviewToken)}?plan=membership`;
}

export interface CheckoutCharge {
  currency?: string;
  amount_total?: number | null;
  amount_subtotal?: number | null;
  total_details?: { amount_discount?: number | null };
}

/** USD $1,500 a month, or USD $1,001 on the first invoice when the $499 credit is applied. */
export function membershipChargeOk(session: CheckoutCharge, creditApplied: boolean): boolean {
  if (session.currency !== 'usd' || typeof session.amount_total !== 'number') return false;
  const due = creditApplied ? membershipWithCreditCents : membershipCents;
  if (session.amount_total !== due) return false;
  if (typeof session.amount_subtotal === 'number' && session.amount_subtotal !== membershipCents) return false;
  const discount = session.total_details?.amount_discount;
  if (typeof discount === 'number' && discount !== (creditApplied ? firstCampaignCents : 0)) return false;
  return true;
}

export function checkoutChargeOk(plan: Plan, session: CheckoutCharge, creditApplied: boolean): boolean {
  if (plan === 'pilot') return session.currency === 'usd' && session.amount_total === firstCampaignCents;
  return membershipChargeOk(session, creditApplied);
}

export function checkoutItem(plan: Plan): Record<string, string> {
  if (plan === 'membership') return { 'line_items[0][price]': config.stripeMembershipPrice };
  return {
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(firstCampaignCents),
    'line_items[0][price_data][product_data][name]': 'Afterword — First full campaign',
  };
}

/** Creates a Stripe Checkout Session and returns its hosted URL. */
export async function createCheckout(project: Project, plan: Plan, previewToken?: string, requireCredit = false): Promise<string> {
  if (!paymentsEnabled(plan)) throw new Error(`Payments for the ${plan} are not configured`);
  const reviewUrl = `${config.publicUrl}/review/${encodeURIComponent(project.reviewToken)}`;
  // The preview is shareable. Keep private review credentials out of its checkout.
  const returnUrl = previewToken ? `${config.previewBaseUrl}/${encodeURIComponent(previewToken)}` : reviewUrl;
  const form = new URLSearchParams({
    mode: plan === 'pilot' ? 'payment' : 'subscription',
    ...checkoutItem(plan),
    'line_items[0][quantity]': '1',
    success_url: previewToken ? `${returnUrl}?confirming=1` : `${reviewUrl}?paid=${plan}`,
    cancel_url: `${returnUrl}?payment=cancelled`,
    client_reference_id: project.id,
    'metadata[projectId]': project.id,
    'metadata[plan]': plan,
    billing_address_collection: 'auto',
  });
  if (!previewToken) {
    if (project.stripeCustomerId) form.set('customer', project.stripeCustomerId);
    else if (project.intake.contactEmail) form.set('customer_email', project.intake.contactEmail);
  }
  const creditApplied = plan === 'membership' && Boolean(pilotCredit(project));
  if (requireCredit && !creditApplied) throw new Error('Membership credit expired');
  if (plan === 'pilot') {
    form.set('customer_creation', 'always');
    form.set('payment_intent_data[metadata][projectId]', project.id);
    form.set('invoice_creation[enabled]', 'true');
  } else {
    form.set('subscription_data[metadata][projectId]', project.id);
    if (creditApplied) form.set('discounts[0][coupon]', config.stripePilotCreditCoupon);
    else form.set('allow_promotion_codes', 'true');
  }
  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.stripeSecretKey}`, 'Content-Type': 'application/x-www-form-urlencoded',
      // Repeated clicks during the same ten-minute interval share a Stripe session.
      ...(previewToken || plan === 'membership' ? { 'Idempotency-Key':
        `${previewToken ? 'preview-499' : creditApplied ? 'member-credit' : 'member-full'}-${project.id}-${Math.floor(Date.now() / 600000)}` } : {}),
    },
    body: form,
  });
  const body = await response.json() as CheckoutCharge & { url?: string; error?: { message?: string } };
  if (!response.ok || !body.url) throw new Error(`Stripe checkout failed: ${body.error?.message ?? response.status}`);
  if (!checkoutChargeOk(plan, body, creditApplied)) {
    throw new Error(plan === 'pilot'
      ? 'Stripe Checkout must charge USD 499 for the first campaign'
      : creditApplied
        ? 'Stripe Checkout must charge USD 1,001 on the first membership invoice after the $499 credit'
        : 'Stripe Checkout must charge USD 1,500 a month for the membership');
  }
  return body.url;
}

export interface StripeEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown> & { metadata?: Record<string, string> } };
}

/** Verifies the Stripe-Signature header (v1 scheme) against the raw request body. */
export function verifyStripeEvent(rawBody: Buffer, header: string | undefined, secret = config.stripeWebhookSecret, now = Date.now(), toleranceSeconds = 300): StripeEvent {
  if (!secret) throw new Error('Stripe webhook secret is not configured');
  if (!header) throw new Error('Missing Stripe signature');
  const parts = header.split(',').map((part) => part.split('=') as [string, string]);
  const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
  const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value);
  if (!Number.isFinite(timestamp) || !signatures.length) throw new Error('Malformed Stripe signature');
  if (Math.abs(now / 1000 - timestamp) > toleranceSeconds) throw new Error('Stripe signature is too old');
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest();
  const valid = signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!valid) throw new Error('Invalid Stripe signature');
  return JSON.parse(rawBody.toString('utf8')) as StripeEvent;
}

/** How many applied Stripe event ids a project remembers. */
const EVENT_MEMORY = 50;

/** The project change a Stripe event implies, or undefined when the event does not concern a project. */
export function paymentUpdate(event: StripeEvent, project: Project): { patch: Partial<Project>; message: string } | undefined {
  // Stripe retries and can deliver events late or twice: an event that was already applied changes nothing.
  if (project.stripeEventIds?.includes(event.id)) return undefined;
  const change = eventChange(event, project);
  if (!change) return undefined;
  change.patch.stripeEventIds = [...(project.stripeEventIds ?? []), event.id].slice(-EVENT_MEMORY);
  return change;
}

function eventChange(event: StripeEvent, project: Project): { patch: Partial<Project>; message: string } | undefined {
  const object = event.data.object;
  const now = new Date().toISOString();
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (object.payment_status !== 'paid' && object.payment_status !== 'no_payment_required') return undefined;
    const plan = (object.metadata?.plan === 'membership' ? 'membership' : 'pilot') as Plan;
    const subscription = typeof object.subscription === 'string' ? object.subscription : undefined;
    // A late copy of the checkout that started a membership which has since ended must not restart it.
    if (plan === 'membership' && project.membershipEndedAt && subscription && subscription === project.stripeSubscriptionId) return undefined;
    const patch: Partial<Project> = {
      paidAt: project.paidAt ?? now,
      paidPlan: plan === 'membership' ? 'membership' : (project.paidPlan ?? 'pilot'),
      stripeCustomerId: typeof object.customer === 'string' ? object.customer : project.stripeCustomerId,
    };
    if (plan === 'pilot' && typeof object.payment_intent === 'string') patch.stripePaymentIntentId = object.payment_intent;
    if (plan === 'membership') {
      // The same subscription confirmed twice keeps its original start.
      const sameRunning = subscription && subscription === project.stripeSubscriptionId && project.membershipStartedAt && !project.membershipEndedAt;
      if (sameRunning) return { patch, message: 'Membership payment confirmed again by Stripe (no change)' };
      patch.stripeSubscriptionId = subscription ?? project.stripeSubscriptionId;
      patch.membershipStartedAt = now;
      patch.membershipEndedAt = undefined;
    }
    return { patch, message: plan === 'membership' ? 'Membership started through Stripe' : 'Pilot paid through Stripe; review page downloads unlocked' };
  }
  if (event.type === 'customer.subscription.deleted' && object.id === project.stripeSubscriptionId) {
    if (project.membershipEndedAt) return undefined;
    return { patch: { membershipEndedAt: now }, message: 'Membership cancelled in Stripe' };
  }
  if (event.type === 'charge.refunded' && chargeBelongsTo(object, project)) {
    if (object.refunded !== true) return { patch: {}, message: 'Part of the payment was refunded in Stripe; the guide page stays up' };
    if (project.refundedAt) return undefined;
    return { patch: { refundedAt: now }, message: 'Payment refunded in Stripe; the hosted guide page is taken down' };
  }
  return undefined;
}

function chargeBelongsTo(charge: Record<string, unknown> & { metadata?: Record<string, string> }, project: Project): boolean {
  if (charge.metadata?.projectId === project.id) return true;
  return Boolean(project.stripePaymentIntentId && charge.payment_intent === project.stripePaymentIntentId);
}

/** For a refund without project metadata: the PaymentIntent it refunds, to look the project up by. */
export function paymentIntentOf(event: StripeEvent): string | undefined {
  const value = event.data.object.payment_intent;
  return event.type === 'charge.refunded' && typeof value === 'string' ? value : undefined;
}

/** A $499 pilot checkout that Stripe has marked paid. Membership checkouts are not included. */
export function pilotCheckoutPaid(event: StripeEvent): boolean {
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') return false;
  const status = event.data.object.payment_status;
  if (status !== 'paid' && status !== 'no_payment_required') return false;
  return event.data.object.metadata?.plan !== 'membership';
}

/** Finds the project id carried on a Stripe event. */
export function projectIdOf(event: StripeEvent): string | undefined {
  const object = event.data.object;
  return object.metadata?.projectId ?? (typeof object.client_reference_id === 'string' ? object.client_reference_id : undefined);
}
