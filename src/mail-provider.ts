import { Resolver } from 'node:dns/promises';
import type { MailProvider } from './types.js';

/** Sending order from the inbox test on 2027-01-01: Microsoft 365 5/5, Google Workspace 3/5, private Outlook 0/8. */
const ORDER: MailProvider[] = ['microsoft-365', 'google-workspace', 'other', 'unknown', 'outlook-consumer'];
const OUTLOOK_CONSUMER = /^(outlook|hotmail|live|msn)\./;

const resolver = new Resolver({ timeout: 3000, tries: 2 });

export function providerRank(provider: MailProvider | undefined): number { return ORDER.indexOf(provider ?? 'unknown'); }

export function isOutlookConsumer(email: string): boolean {
  return OUTLOOK_CONSUMER.test((email.split('@')[1] ?? '').toLowerCase());
}

/** A company behind a separate mail filter shows the filter here, so it counts as "other". */
export function classifyMx(hosts: string[]): MailProvider {
  const names = hosts.map((host) => host.toLowerCase().replace(/\.$/, ''));
  if (names.some((host) => /\.olc\.protection\.outlook\.com$/.test(host))) return 'outlook-consumer';
  if (names.some((host) => /\.mail\.protection\.outlook\.com$|\.mx\.microsoft$/.test(host))) return 'microsoft-365';
  if (names.some((host) => /(^|\.)(google|googlemail)\.com$/.test(host))) return 'google-workspace';
  return names.length ? 'other' : 'unknown';
}

export async function lookupMailProvider(email: string, resolveMx = (domain: string) => resolver.resolveMx(domain)): Promise<MailProvider> {
  if (isOutlookConsumer(email)) return 'outlook-consumer';
  try { return classifyMx((await resolveMx(email.split('@')[1] ?? '')).map((record) => record.exchange)); }
  catch { return 'unknown'; }
}
