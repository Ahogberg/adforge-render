import { config } from './config.js';
import { firstContact, OPT_OUT_LINE, type ComposedOutreach, emailSignature } from './outreach.js';
import { isOutlookConsumer, lookupMailProvider, providerRank } from './mail-provider.js';
import type { ProspectStore } from './prospect-store.js';
import type { MailProvider, Prospect } from './types.js';

/**
 * The rules for outreach sent by an assistant (Grok Bot) from the outreach mailbox.
 * The assistant may only send what it has claimed here, so the limits hold even when
 * it misreads its instructions: one first email and two follow-ups per company, a daily
 * cap, weekdays only, United States only, and nothing after a reply, bounce or opt-out.
 */
export class OutreachRefused extends Error {}

/** Days of silence before the first and the second follow-up. */
export const FOLLOW_UP_AFTER_DAYS = [4, 7];
const TIME_ZONE = 'America/New_York';
const DAY = 86_400_000;
const FIRST_STATUSES = ['imported', 'preview-ready', 'failed'];
const SHARED_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'aol.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'comcast.net', 'att.net', 'verizon.net']);
const LINK = /https?:|www\.|\b[a-z0-9-]+\.[a-z]{2,}\b/i;

export type ReplyKind = 'interested' | 'question' | 'not_interested' | 'opt_out' | 'bounce';
export interface SentContact { email: string; companyName?: string; website?: string; sentAt: string }

export function isUnitedStates(country: string): boolean {
  return /^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i.test(country.trim());
}

export function localDay(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function isWeekend(at: Date): boolean {
  return ['Sat', 'Sun'].includes(new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'short' }).format(at));
}

function siteOf(website: string): string {
  return new URL(website).hostname.toLowerCase().replace(/^www\./, '');
}

/** Everything that identifies the same company: its site, the exact address and a company mail domain. */
function companyKeys(email: string, website?: string): string[] {
  const keys: string[] = [];
  const address = email.trim().toLowerCase();
  if (address) {
    keys.push(address);
    const domain = address.split('@')[1] ?? '';
    if (domain && !SHARED_MAIL_DOMAINS.has(domain)) keys.push(domain);
  }
  if (website) keys.push(siteOf(website));
  return keys;
}

function sameCompany(a: string[], b: string[]): boolean { return a.some((key) => b.includes(key)); }
function keysOf(prospect: Prospect): string[] { return companyKeys(prospect.input.contactEmail, prospect.input.website); }

function wasContacted(prospect: Prospect): boolean {
  return Boolean(prospect.firstContactAt || prospect.sentAt || prospect.outreachClaim);
}

/** Claims count from the moment they are handed out, so an unconfirmed send still uses up the day. */
export function sentOn(prospects: Prospect[], day: string): number {
  return prospects.flatMap((item) => [item.firstContactAt, ...(item.followUpsAt ?? []), item.sentAt, item.outreachClaim?.claimedAt])
    .filter((at) => at && localDay(new Date(at)) === day).length;
}

function firstEmailCandidate(prospect: Prospect, prospects: Prospect[]): boolean {
  if (prospect.mode !== 'live' || !prospect.input.contactEmail || wasContacted(prospect) || !FIRST_STATUSES.includes(prospect.status)) return false;
  if (prospect.mailProvider === 'outlook-consumer' || isOutlookConsumer(prospect.input.contactEmail)) return false;
  if (prospect.input.country && !isUnitedStates(prospect.input.country)) return false;
  const keys = keysOf(prospect);
  return !prospects.some((other) => other.id !== prospect.id && sameCompany(keys, keysOf(other)) &&
    (wasContacted(other) || ['replied', 'qualified', 'won', 'lost', 'unsubscribed'].includes(other.status)));
}

function followUpDue(prospect: Prospect, now: Date): boolean {
  const earlier = prospect.followUpsAt ?? [];
  const wait = FOLLOW_UP_AFTER_DAYS[earlier.length];
  const last = earlier.at(-1) ?? prospect.firstContactAt;
  return Boolean(prospect.mode === 'live' && prospect.input.contactEmail && last && wait && !prospect.sentAt &&
    !prospect.outreachClaim && !prospect.contactedBeforeQueue && FIRST_STATUSES.includes(prospect.status) &&
    now.getTime() - Date.parse(last) >= wait * DAY);
}

/** The new-year line in the first follow-up reads as stale later on, so it drops out after this US Eastern day. */
const NEW_YEAR_LINE_UNTIL = '2027-02-07';

function firstFollowUpText(prospect: Prospect, now: Date): string {
  const opening = 'A quick follow-up on my note about your episode “' + prospect.input.sourceTitle + '”.';
  if (localDay(now) > NEW_YEAR_LINE_UNTIL) return opening + ' Would you like to see a preview of the guide? A one-word yes is enough.';
  return opening + ' If getting more out of the podcast is on your list for 2027, this episode is an easy place to start.\n\n' +
    (prospect.preview ? 'Want me to send the preview?' : 'Want me to put a preview together?');
}

export function followUp(prospect: Prospect, now: Date): ComposedOutreach {
  const name = prospect.input.contactName.trim().split(/\s+/)[0];
  const final = (prospect.followUpsAt ?? []).length + 1 >= FOLLOW_UP_AFTER_DAYS.length;
  return {
    to: prospect.input.contactEmail,
    subject: 'Re: ' + (prospect.outreachSubject ?? firstContact(prospect, '').subject),
    body: [
      name ? 'Hi ' + name + ',' : 'Hi,',
      final
        ? 'One last note about your episode “' + prospect.input.sourceTitle + '”. If you’d like to see a preview of the guide, just reply yes. Otherwise I won’t email you about it again.'
        : firstFollowUpText(prospect, now),
      emailSignature(),
      OPT_OUT_LINE,
    ].join('\n\n'),
  };
}

function summary(prospect: Prospect) {
  const { companyName, contactName, contactEmail, role, country, website, sourceUrl, sourceTitle, sourceSummary } = prospect.input;
  return { prospectId: prospect.id, companyName, contactName, contactEmail, role, country, website, sourceUrl, sourceTitle,
    sourceSummary: sourceSummary.slice(0, 1200), mailProvider: prospect.mailProvider ?? 'unknown', score: prospect.qualification?.score };
}

export class OutreachQueue {
  constructor(private readonly store: ProspectStore, private readonly now: () => Date = () => new Date(),
    private readonly lookup: (email: string) => Promise<MailProvider> = lookupMailProvider) {}

  /** Looks up addresses that have no known provider yet. A failed lookup is tried again next time. */
  private async classify(): Promise<void> {
    const data = await this.store.snapshot();
    const missing = data.prospects.filter((item) => item.mode === 'live' && (!item.mailProvider || item.mailProvider === 'unknown') && firstEmailCandidate(item, data.prospects)).slice(0, 200);
    if (!missing.length) return;
    const found = new Map(await Promise.all(missing.map(async (item) => [item.id, await this.lookup(item.input.contactEmail)] as const)));
    await this.store.transaction((current) => {
      for (const item of current.prospects) item.mailProvider = found.get(item.id) ?? item.mailProvider;
    });
  }

  async status() {
    const data = await this.store.snapshot();
    const now = this.now();
    const sentToday = sentOn(data.prospects, localDay(now));
    return {
      day: localDay(now),
      timeZone: TIME_ZONE,
      sendingAllowedToday: !isWeekend(now) && config.outreachDailyCap > 0 && Boolean(config.postalAddress) && Boolean(data.sentHistoryRecordedAt),
      sentHistoryRecorded: Boolean(data.sentHistoryRecordedAt),
      dailyCap: config.outreachDailyCap,
      sentToday,
      remainingToday: Math.max(0, config.outreachDailyCap - sentToday),
      readyForFirstEmail: data.prospects.filter((item) => firstEmailCandidate(item, data.prospects)).length,
      followUpsDue: data.prospects.filter((item) => followUpDue(item, now)).length,
      unconfirmedClaims: data.prospects.filter((item) => item.outreachClaim).map((item) => ({
        prospectId: item.id, companyName: item.input.companyName, to: item.input.contactEmail, ...item.outreachClaim })),
      totals: {
        contacted: data.prospects.filter((item) => item.firstContactAt).length,
        replied: data.prospects.filter((item) => ['replied', 'qualified', 'won'].includes(item.status)).length,
        optedOut: data.prospects.filter((item) => item.status === 'unsubscribed').length,
      },
    };
  }

  async next(limit: number) {
    await this.classify();
    const data = await this.store.snapshot();
    const now = this.now();
    return {
      followUps: data.prospects.filter((item) => followUpDue(item, now))
        .sort((a, b) => a.firstContactAt!.localeCompare(b.firstContactAt!)).slice(0, limit).map(summary),
      firstEmails: data.prospects.filter((item) => firstEmailCandidate(item, data.prospects))
        .sort((a, b) => providerRank(a.mailProvider) - providerRank(b.mailProvider) || (b.qualification?.score ?? 0) - (a.qualification?.score ?? 0)).slice(0, limit).map(summary),
    };
  }

  /** Mail that went out before the queue existed. Nothing can be claimed until this has been recorded once. */
  async recordSentHistory(contacts: SentContact[], complete: boolean) {
    return this.store.transaction((data, build) => {
      let matched = 0;
      let added = 0;
      for (const contact of contacts) {
        const keys = companyKeys(contact.email, contact.website);
        const at = new Date(contact.sentAt).toISOString();
        const existing = data.prospects.filter((item) => sameCompany(keys, keysOf(item)));
        for (const item of existing) {
          if (item.firstContactAt) continue;
          item.firstContactAt = at;
          item.contactedBeforeQueue = true;
          this.log(item, 'First contact sent before the shared queue: ' + contact.email);
        }
        if (existing.length) { matched += 1; continue; }
        const domain = contact.email.split('@')[1]!.toLowerCase();
        const website = contact.website || 'https://' + domain;
        const prospect = build({
          companyName: contact.companyName || domain, website, contactName: '', contactEmail: contact.email, role: '', country: '',
          sourceUrl: website, sourceTitle: 'Contacted before the shared queue', sourceSummary: 'Recorded from the outreach mailbox. Not a researched prospect.',
          offerHint: '', notes: '',
        });
        prospect.firstContactAt = at;
        prospect.contactedBeforeQueue = true;
        data.prospects.push(prospect);
        added += 1;
      }
      if (complete) data.sentHistoryRecordedAt = this.now().toISOString();
      return { matched, added, sentHistoryRecorded: Boolean(data.sentHistoryRecordedAt) };
    });
  }

  /** Reserves one email and returns its exact text. The reservation and every check happen in one write. */
  async claim(id: string, kind: 'first' | 'follow-up', options: { observation?: string; audience?: string; guest?: string; confirmUnitedStates?: boolean; checkedInbox: boolean }) {
    return this.store.transaction((data) => {
      const now = this.now();
      const prospect = data.prospects.find((item) => item.id === id);
      if (!prospect) throw new OutreachRefused('Prospect not found');
      if (!config.postalAddress) throw new OutreachRefused('Sending is off: ADFORGE_POSTAL_ADDRESS is not set');
      if (!data.sentHistoryRecordedAt) throw new OutreachRefused('Record the emails already sent from the mailbox first (record_sent_history with complete: true)');
      if (!options.checkedInbox) throw new OutreachRefused('Read the inbox and record every reply, bounce and opt-out first');
      if (isWeekend(now)) throw new OutreachRefused('No sending on weekends (US Eastern time)');
      if (sentOn(data.prospects, localDay(now)) >= config.outreachDailyCap) throw new OutreachRefused(`Daily cap of ${config.outreachDailyCap} reached. Stop for today`);
      if (this.store.suppressedIn(data, prospect.input.contactEmail)) throw new OutreachRefused('This contact is on the do-not-contact list');

      let email: ComposedOutreach;
      if (kind === 'first') {
        if (!firstEmailCandidate(prospect, data.prospects)) throw new OutreachRefused('Not available: missing email, private Outlook address, outside the US, or someone at this company was already contacted');
        if (!prospect.input.country) {
          if (!options.confirmUnitedStates) throw new OutreachRefused('Country is unknown. Verify the company is in the United States, then pass confirmUnitedStates: true');
          prospect.input.country = 'United States';
        }
        const observation = (options.observation ?? '').trim();
        email = firstContact(prospect, observation, options);
        if (observation.length < 15 || observation.length > 500 || LINK.test([email.subject, observation, options.audience ?? ''].join(' '))) {
          throw new OutreachRefused('Use a specific observation from the episode, 15–500 characters, without links or web addresses');
        }
        prospect.outreachSubject = email.subject;
      } else {
        if (!followUpDue(prospect, now)) throw new OutreachRefused('No follow-up due: two at most, after 4 and then 7 days of silence, and never after a reply');
        email = followUp(prospect, now);
      }
      prospect.outreachClaim = { kind, claimedAt: now.toISOString() };
      this.log(prospect, `${kind === 'first' ? 'First email' : 'Follow-up'} claimed for sending: ${email.body}`);
      return { prospectId: prospect.id, kind, email, remainingToday: config.outreachDailyCap - sentOn(data.prospects, localDay(now)) };
    });
  }

  async confirmSent(id: string, gmailMessageId?: string) {
    return this.store.transaction((data) => {
      const prospect = data.prospects.find((item) => item.id === id);
      if (!prospect?.outreachClaim) throw new OutreachRefused('There is no claimed email for this prospect');
      const { kind } = prospect.outreachClaim;
      const at = this.now().toISOString();
      if (kind === 'first') prospect.firstContactAt = at; else prospect.followUpsAt = [...(prospect.followUpsAt ?? []), at];
      prospect.outreachClaim = undefined;
      this.log(prospect, `${kind === 'first' ? 'First email' : 'Follow-up'} sent by Grok Bot${gmailMessageId ? ` (Gmail ${gmailMessageId})` : ''}`);
      return { prospectId: id, kind, sentAt: at };
    });
  }

  async release(id: string, reason: string) {
    return this.store.transaction((data) => {
      const prospect = data.prospects.find((item) => item.id === id);
      if (!prospect?.outreachClaim) throw new OutreachRefused('There is no claimed email for this prospect');
      prospect.outreachClaim = undefined;
      this.log(prospect, 'Claimed email was not sent: ' + reason);
      return { prospectId: id, released: true };
    });
  }

  /** Any reply ends automatic mail to the whole company. Opt-outs and bounces also block the address for good. */
  async recordReply(email: string, kind: ReplyKind, note: string) {
    return this.store.transaction((data) => {
      const keys = companyKeys(email);
      const matches = data.prospects.filter((item) => sameCompany(keys, keysOf(item)));
      if (kind === 'opt_out' || kind === 'bounce') {
        const addresses = [email, ...matches.filter((item) => kind === 'opt_out' && item.input.contactEmail).map((item) => item.input.contactEmail)];
        data.suppressions = [...new Set([...(data.suppressions ?? []), ...addresses.map((item) => item.trim().toLowerCase())])];
      }
      const status = kind === 'opt_out' ? 'unsubscribed' : kind === 'not_interested' || kind === 'bounce' ? 'lost' : 'replied';
      for (const item of matches) {
        item.outreachClaim = undefined;
        if (!['won', 'qualified', 'unsubscribed'].includes(item.status) || (kind === 'opt_out' && item.status !== 'won')) item.status = status;
        item.replyNote = note;
        this.log(item, `Reply recorded (${kind}): ${note}`);
      }
      const first = matches.find((item) => item.input.contactEmail.toLowerCase() === email.trim().toLowerCase()) ?? matches[0];
      return { matched: matches.length, status, companyName: first?.input.companyName ?? email, previewToken: first?.preview ? first.previewToken : undefined };
    });
  }

  private log(prospect: Prospect, message: string): void {
    const at = this.now().toISOString();
    prospect.updatedAt = at;
    prospect.events.push({ id: crypto.randomUUID(), at, type: 'email', message });
  }
}
