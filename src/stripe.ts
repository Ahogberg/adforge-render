import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import type { Project } from './types.js';

export type Plan = 'pilot' | 'membership';

export function paymentsEnabled(plan?: Plan): boolean {
  if (!config.stripeSecretKey || !config.stripeWebhookSecret) return false;
  if (plan === 'pilot') return Boolean(config.stripePilotPrice);
  if (plan === 'membership') return Boolean(config.stripeMembershipPrice);
  return Boolean(config.stripePilotPrice || config.stripeMembershipPrice);
}

/** Which plan the review page offers next: the pilot until something is paid, then the membership. */
export function nextPlan(project: Project): Plan | undefined {
  if (project.membershipStartedAt && !project.membershipEndedAt) return undefined;
  if (!project.paidAt) return paymentsEnabled('pilot') ? 'pilot' : undefined;
  return paymentsEnabled('membership') ? 'membership' : undefined;
}

/** Creates a Stripe Checkout Session and returns its hosted URL. */
export async function createCheckout(project: Project, plan: Plan): Promise<string> {
  const price = plan === 'pilot' ? config.stripePilotPrice : config.stripeMembershipPrice;
  if (!config.stripeSecretKey || !price) throw new Error(`Payments for the ${plan} are not configured`);
  const reviewUrl = `${config.publicUrl}/review/${encodeURIComponent(project.reviewToken)}`;
  const form = new URLSearchParams({
    mode: plan === 'pilot' ? 'payment' : 'subscription',
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    success_url: `${reviewUrl}?paid=${plan}`,
    cancel_url: reviewUrl,
    client_reference_id: project.id,
    'metadata[projectId]': project.id,
    'metadata[plan]': plan,
    billing_address_collection: 'auto',
  });
  if (project.stripeCustomerId) form.set('customer', project.stripeCustomerId);
  else if (project.intake.contactEmail) form.set('customer_email', project.intake.contactEmail);
  if (plan === 'pilot') {
    form.set('customer_creation', 'always');
    form.set('payment_intent_data[metadata][projectId]', project.id);
    form.set('invoice_creation[enabled]', 'true');
  } else {
    form.set('subscription_data[metadata][projectId]', project.id);
    if (config.stripePilotCreditCoupon && project.paidPlan === 'pilot') form.set('discounts[0][coupon]', config.stripePilotCreditCoupon);
    else form.set('allow_promotion_codes', 'true');
  }
  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.stripeSecretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const body = await response.json() as { url?: string; error?: { message?: string } };
  if (!response.ok || !body.url) throw new Error(`Stripe checkout failed: ${body.error?.message ?? response.status}`);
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

/** The project change a Stripe event implies, or undefined when the event does not concern a project. */
export function paymentUpdate(event: StripeEvent, project: Project): { patch: Partial<Project>; message: string } | undefined {
  const object = event.data.object;
  const now = new Date().toISOString();
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (object.payment_status !== 'paid' && object.payment_status !== 'no_payment_required') return undefined;
    const plan = (object.metadata?.plan === 'membership' ? 'membership' : 'pilot') as Plan;
    const patch: Partial<Project> = {
      paidAt: project.paidAt ?? now,
      paidPlan: plan === 'membership' ? 'membership' : (project.paidPlan ?? 'pilot'),
      stripeCustomerId: typeof object.customer === 'string' ? object.customer : project.stripeCustomerId,
    };
    if (plan === 'membership') {
      patch.stripeSubscriptionId = typeof object.subscription === 'string' ? object.subscription : project.stripeSubscriptionId;
      patch.membershipStartedAt = now;
      patch.membershipEndedAt = undefined;
    }
    return { patch, message: plan === 'membership' ? 'Membership started through Stripe' : 'Pilot paid through Stripe; review page downloads unlocked' };
  }
  if (event.type === 'customer.subscription.deleted' && object.id === project.stripeSubscriptionId) {
    return { patch: { membershipEndedAt: now }, message: 'Membership cancelled in Stripe' };
  }
  return undefined;
}

/** Finds the project id carried on a Stripe event. */
export function projectIdOf(event: StripeEvent): string | undefined {
  const object = event.data.object;
  return object.metadata?.projectId ?? (typeof object.client_reference_id === 'string' ? object.client_reference_id : undefined);
}
