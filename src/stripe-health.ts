import { config } from './config.js';
import type { Plan } from './stripe.js';

// Read only the two configured catalog entries. Never return Stripe identifiers,
// API error bodies, customer data or secrets to the health endpoint.
export async function inspectPrice(plan: Plan) {
  const id = plan === 'pilot' ? config.stripePilotPrice : config.stripeMembershipPrice;
  if (!config.stripeSecretKey || !config.stripeWebhookSecret) return 'not-configured';
  if (!id) return 'price-missing';
  if (!/^price_[a-zA-Z0-9_]+$/.test(id)) return 'invalid-price-id';
  try {
    const response = await fetch('https://api.stripe.com/v1/prices/' + encodeURIComponent(id), {
      headers: { Authorization: 'Bearer ' + config.stripeSecretKey },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    if (response.status === 401) return 'authentication-failed';
    if (response.status === 403) return 'price-read-denied';
    if (response.status === 404) return 'price-not-found';
    if (!response.ok) return 'unknown';
    const price = await response.json() as {
      active: boolean; currency: string; unit_amount: number; type: string;
      recurring?: { interval: string; interval_count: number };
    };
    if (!price.active) return 'inactive-price';
    if (price.currency !== 'usd' || price.unit_amount !== (plan === 'pilot' ? 49900 : 150000)) return 'price-mismatch';
    if (plan === 'pilot' ? price.type !== 'one_time' :
      price.type !== 'recurring' || price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1) return 'wrong-interval';
    return 'verified';
  } catch {
    return 'unknown';
  }
}

export function monitorPrices() {
  const prices = { pilot: 'checking', membership: 'checking' };
  const refresh = async () => {
    [prices.pilot, prices.membership] = await Promise.all([inspectPrice('pilot'), inspectPrice('membership')]);
  };
  if (process.env.NODE_ENV !== 'test') {
    void refresh();
    setInterval(refresh, 15 * 60_000).unref();
  }
  return prices;
}
