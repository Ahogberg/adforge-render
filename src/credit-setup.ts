import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { firstCampaignCents, membershipChargeOk, paymentsEnabled, type CheckoutCharge } from './stripe.js';

const file = path.join(config.dataDir, 'membership-credit.json');
const couponId = 'afterword_pilot_usd499_once_v1';

export async function restoreCredit(): Promise<void> {
  if (config.stripePilotCreditCoupon || process.env.NODE_ENV === 'test') return;
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.coupon === couponId && saved.price === config.stripeMembershipPrice) config.stripePilotCreditCoupon = couponId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Cannot load membership credit');
  }
}

// Fixed parameters only. No account data, keys or checkout URLs are returned.
async function stripe(route: string, fields: Record<string, string>, key?: string) {
  const response = await fetch('https://api.stripe.com/v1/' + route, {
    method: 'POST', signal: AbortSignal.timeout(12000),
    headers: { Authorization: 'Bearer ' + config.stripeSecretKey, ...(key ? { 'Idempotency-Key': key } : {}) },
    body: new URLSearchParams(fields),
  });
  const result = await response.json() as CheckoutCharge & {
    id?: string; amount_off?: number; duration?: string; valid?: boolean; status?: string;
    error?: {code?: string; param?: string};
  };
  if (!response.ok) throw new Error([route.split('/')[0], response.status, result.error?.code, result.error?.param].filter(Boolean).join(' '));
  return result;
}

export async function activateCredit() {
  if (!paymentsEnabled('membership')) throw new Error('Membership checkout not configured');
  if (config.stripePilotCreditCoupon) return { enabled: true, existing: true };
  const coupon = await stripe('coupons', {
    id: couponId, name: 'Afterword first campaign credit', amount_off: String(firstCampaignCents), currency: 'usd', duration: 'once',
  }, couponId);
  if (coupon.id !== couponId || !coupon.valid || coupon.amount_off !== firstCampaignCents ||
      coupon.currency !== 'usd' || coupon.duration !== 'once') throw new Error('Invalid credit terms');
  const session = await stripe('checkout/sessions', {
    mode: 'subscription', 'line_items[0][price]': config.stripeMembershipPrice,
    'line_items[0][quantity]': '1', 'discounts[0][coupon]': couponId,
    success_url: config.marketingUrl, cancel_url: config.marketingUrl,
  });
  if (!session.id) throw new Error('Missing verification session');
  const expired = await stripe('checkout/sessions/' + encodeURIComponent(session.id) + '/expire', {});
  if (expired.status !== 'expired' || !membershipChargeOk(session, true)) throw new Error('Credit checkout verification failed');
  await writeFile(file + '.tmp', JSON.stringify({ coupon: couponId, price: config.stripeMembershipPrice }), { mode: 0o600 });
  await rename(file + '.tmp', file);
  config.stripePilotCreditCoupon = couponId;
  return { enabled: true, currency: session.currency, firstInvoice: session.amount_total, duration: coupon.duration, verification: expired.status };
}
