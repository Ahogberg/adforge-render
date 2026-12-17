import { checkoutItem } from './stripe.js';
import { config } from './config.js';

// One deployment only. No project, customer, payment or link delivery.
export async function checkCheckout() {
  if (!config.stripeSecretKey || !config.stripePilotPrice || Date.now() > Date.parse('2026-12-18T00:00:00Z')) return 'skipped';
  const base = 'https://api.stripe.com/v1/checkout/sessions';
  const auth = { Authorization: 'Bearer ' + config.stripeSecretKey };
  const form = new URLSearchParams({
    mode: 'payment', ...checkoutItem('pilot'),
    'line_items[0][quantity]': '1', success_url: config.marketingUrl,
    cancel_url: config.marketingUrl, billing_address_collection: 'auto',
    customer_creation: 'always', 'invoice_creation[enabled]': 'true',
    'metadata[purpose]': 'Afterword checkout diagnostic - no order',
  });
  const result = await fetch(base, { method: 'POST', headers: { ...auth, 'Idempotency-Key': 'afterword-diagnostic-20261218-b' },
    body: form, signal: AbortSignal.timeout(12000), redirect: 'error' });
  const body = await result.json() as { id?: string; amount_total?: number; livemode?: boolean; currency?: string; error?: {code?: string; message?: string; param?: string} };
  if (!result.ok || !body.id) {
    const hints = ['invoice_creation','customer_creation','invoice_write','customer_write','checkout_session_write','price_read','price','resource_missing','card_payments','account_invalid','url_invalid','invalid_api_key','permission','payment_method','test mode','live mode'];
    const hint = hints.find(x => JSON.stringify(body.error || {}).toLowerCase().includes(x));
    return 'checkout-' + result.status + '-' + (hint || 'error');
  }
  const expired = await fetch(base + '/' + encodeURIComponent(body.id) + '/expire', { method: 'POST', headers: auth, signal: AbortSignal.timeout(10000), redirect: 'error' });
  const amount = body.currency === 'usd' && body.amount_total === 49900 ? 'correct' : body.currency === 'usd' && body.amount_total === 50000 ? 'old-price' : 'mismatch';
  return [body.livemode ? 'live' : 'test', amount, expired.ok ? 'expired' : 'expiry-pending'].join('-');
}
