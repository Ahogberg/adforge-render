import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { inspectPrice } from '../src/stripe-health.js';

const original = { ...config };
afterEach(() => { Object.assign(config, original); vi.restoreAllMocks(); });

describe('Stripe catalog checks', () => {
  it('only reads prices and detects a stale price, missing setup and wrong interval', async () => {
    const mock = vi.spyOn(globalThis, 'fetch');
    Object.assign(config, { stripeSecretKey: '', stripeWebhookSecret: 'whsec_test', stripePilotPrice: 'price_test', stripeMembershipPrice: 'price_month' });
    expect(await inspectPrice('pilot')).toBe('not-configured');
    expect(mock).not.toHaveBeenCalled();
    config.stripeSecretKey = 'sk_test_local';
    for (const [amount, expected] of [[50000, 'price-mismatch'], [49900, 'verified']] as const) {
      mock.mockResolvedValueOnce(Response.json({ active: true, currency: 'usd', type: 'one_time', unit_amount: amount }));
      expect(await inspectPrice('pilot')).toBe(expected);
    }
    mock.mockResolvedValueOnce(Response.json({ active: true, currency: 'usd', type: 'recurring', unit_amount: 150000, recurring: { interval: 'year', interval_count: 1 } }));
    expect(await inspectPrice('membership')).toBe('wrong-interval');
    expect(mock.mock.calls.every(([url, opts]) => String(url).startsWith('https://api.stripe.com/v1/prices/') && !opts?.method)).toBe(true);
  });
});
