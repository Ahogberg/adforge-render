import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { followUp, OutreachQueue } from '../src/outreach-queue.js';
import { firstContact } from '../src/outreach.js';
import { ProspectStore } from '../src/prospect-store.js';
import { createApp } from '../src/server.js';
import { classifyMx, lookupMailProvider } from '../src/mail-provider.js';
import { prospectInputSchema, type MailProvider, type Prospect } from '../src/types.js';

const AGENT_KEY = 'test-agent-key-that-is-long-enough-000';
vi.mock('../src/config.js', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../src/config.js')>();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { config: { ...config, dataDir: await mkdtemp(join(tmpdir(), 'afterword-queue-')), operatorKey: 'operator-key',
    postalAddress: 'Test Street 1, London', openaiKey: '', resendKey: '', outreachViaResend: false,
    outreachAgentKey: 'test-agent-key-that-is-long-enough-000', outreachDailyCap: 2 } };
});

const MONDAY = new Date('2027-01-04T15:00:00Z');
const days = (count: number) => new Date(MONDAY.getTime() + count * 86_400_000);
const observation = 'Your point about owners pricing from cost in the first ten minutes stayed with me.';
let now = MONDAY;
let store: ProspectStore;
let queue: OutreachQueue;
let counter = 0;
let providers: Record<string, MailProvider> = {};

async function add(patch: Record<string, string> = {}) {
  counter += 1;
  const site = `firm${counter}.example`;
  return store.create(prospectInputSchema.parse({
    companyName: `Firm ${counter}`, website: `https://${site}`, contactName: 'Ann Lee', contactEmail: `ann@${site}`, country: 'United States',
    sourceUrl: `https://${site}/episode`, sourceTitle: 'Pricing for owners', sourceSummary: 'A practical discussion of pricing for owners.', ...patch,
  }), 'live');
}
const first = (id: string) => queue.claim(id, 'first', { observation, checkedInbox: true });

describe('outreach queue', () => {
  beforeEach(async () => {
    now = MONDAY;
    store = new ProspectStore();
    await store.initialize();
    await store.transaction((data) => { data.prospects = []; data.suppressions = []; data.sentHistoryRecordedAt = undefined; });
    queue = new OutreachQueue(store, () => now, async (email) => providers[email] ?? 'other');
  });
  const ready = () => queue.recordSentHistory([], true);

  it('refuses to send until earlier mail is recorded, and never contacts those companies again', async () => {
    const known = await add();
    await expect(first(known.id)).rejects.toThrow(/already sent/);
    await queue.recordSentHistory([
      { email: `info@firm${counter}.example`, sentAt: '2026-12-18' },
      { email: 'owner@elsewhere.example', sentAt: '2026-12-18' },
    ], true);
    await expect(first(known.id)).rejects.toThrow(/already contacted/);
    const colleague = await add({ website: 'https://www.elsewhere.example', contactEmail: 'two@elsewhere.example' });
    await expect(first(colleague.id)).rejects.toThrow(/already contacted/);
    now = days(7);
    expect((await queue.next(10)).followUps).toEqual([]);
  });

  it('returns a compliant link-free email once and holds the daily cap under parallel claims', async () => {
    await ready();
    const all = [await add(), await add(), await add()];
    const results = await Promise.allSettled([...all, all[0]!].map((item) => first(item.id)));
    const claimed = results.flatMap((item) => item.status === 'fulfilled' ? [item.value] : []);
    expect(claimed).toHaveLength(2);
    expect(claimed[0]!.email.body).toContain('Test Street 1');
    expect(claimed[0]!.email.body).toContain('reply “no”');
    expect(claimed[0]!.email.body).not.toMatch(/https?:/);
    expect(claimed[0]!.email.body).toContain('Want me to put together a preview');
    expect((await queue.status()).remainingToday).toBe(0);
    await queue.release(claimed[0]!.prospectId, 'Gmail was unavailable');
    await first(all[2]!.id);
  });

  it('keeps an unconfirmed claim locked instead of sending twice', async () => {
    await ready();
    const item = await add();
    await first(item.id);
    now = days(1);
    await expect(first(item.id)).rejects.toThrow();
    expect((await queue.status()).unconfirmedClaims).toHaveLength(1);
    await queue.confirmSent(item.id, 'abc');
    await expect(queue.confirmSent(item.id)).rejects.toThrow(/no claimed/);
  });

  it('allows two spaced follow-ups and none after a reply', async () => {
    await ready();
    const [silent, replied] = [await add(), await add()];
    for (const item of [silent, replied]) { await first(item.id); await queue.confirmSent(item.id); }
    const followUp = (id: string) => queue.claim(id, 'follow-up', { checkedInbox: true });
    now = days(3);
    await expect(followUp(silent.id)).rejects.toThrow(/No follow-up due/);
    await queue.recordReply(replied.input.contactEmail, 'question', 'Asked about price');
    now = days(4);
    await expect(followUp(replied.id)).rejects.toThrow(/No follow-up due/);
    expect((await followUp(silent.id)).email.body).toContain('quick follow-up');
    await queue.confirmSent(silent.id);
    now = days(10);
    await expect(followUp(silent.id)).rejects.toThrow(/No follow-up due/);
    now = days(11);
    expect((await followUp(silent.id)).email.body).toContain('won’t email you about it again');
    await queue.confirmSent(silent.id);
    now = days(30);
    await expect(followUp(silent.id)).rejects.toThrow(/No follow-up due/);
  });

  it('uses the 2027 line only in the first follow-up and only until 7 February', async () => {
    const plain = await add();
    const withPreview = { ...plain, preview: {} } as Prospect;
    const lastDay = new Date('2027-02-08T04:59:00Z');
    expect(followUp(plain, lastDay).body).toContain('on your list for 2027, this episode is an easy place to start.\n\nWant me to put a preview together?');
    expect(followUp(withPreview, lastDay).body).toContain('Want me to send the preview?');
    expect(followUp(plain, new Date('2027-02-08T05:00:00Z')).body).not.toContain('2027');
    expect(followUp({ ...plain, followUpsAt: ['2027-01-08T15:00:00Z'] }, lastDay).body).not.toContain('2027');
    expect(firstContact(plain, 'Observation.').body).not.toContain('2027');
  });

  it('never queues a follow-up to a company mailed before the queue', async () => {
    await queue.recordSentHistory([{ email: 'karl@bakercfoadvisory.com', companyName: 'Baker CFO Advisory', website: 'https://bakercfoadvisory.com', sentAt: '2026-12-18T15:00:00Z' }], true);
    now = days(30);
    const list = await queue.next(10);
    expect([...list.followUps, ...list.firstEmails]).toEqual([]);
  });

  it('names the guest, keeps follow-ups in the same thread and only claims a preview that exists', async () => {
    await ready();
    const item = await add();
    await store.transaction((data) => { data.prospects[0]!.preview = {} as never; });
    const { email } = await queue.claim(item.id, 'first', { observation, audience: 'owners who are thinking about selling', guest: 'Don King', checkedInbox: true });
    expect(email.subject).toBe('Your episode with Don King');
    expect(email.body).toContain('guide for owners who are thinking about selling. I’ve put together a preview');
    await queue.confirmSent(item.id);
    now = days(4);
    expect((await queue.claim(item.id, 'follow-up', { checkedInbox: true })).email.subject).toBe('Re: Your episode with Don King');
  });

  it('orders first emails by mail service and holds private Outlook back', async () => {
    await ready();
    const [other, google, microsoft, outlook] = [await add(), await add(), await add(), await add({ contactEmail: 'ann.lee@hotmail.com' })];
    providers = { [google.input.contactEmail]: 'google-workspace', [microsoft.input.contactEmail]: 'microsoft-365' };
    expect((await queue.next(10)).firstEmails.map((item) => item.prospectId)).toEqual([microsoft.id, google.id, other.id]);
    await expect(first(outlook.id)).rejects.toThrow(/private Outlook/);
  });

  it('reads the mail service from MX records', async () => {
    expect(classifyMx(['firm-com.mail.protection.outlook.com'])).toBe('microsoft-365');
    expect(classifyMx(['firm-com.p-v1.mx.microsoft'])).toBe('microsoft-365');
    expect(classifyMx(['alt1.aspmx.l.google.com.'])).toBe('google-workspace');
    expect(classifyMx(['mxa-001.gslb.pphosted.com'])).toBe('other');
    expect(await lookupMailProvider('a@live.com')).toBe('outlook-consumer');
    expect(await lookupMailProvider('a@firm.example', async () => { throw new Error('ENOTFOUND'); })).toBe('unknown');
  });

  it('blocks a company for good after an opt-out', async () => {
    await ready();
    const item = await add();
    await first(item.id);
    await queue.confirmSent(item.id);
    await queue.recordReply(item.input.contactEmail, 'opt_out', 'No thanks');
    expect(await store.isSuppressed(item.input.contactEmail)).toBe(true);
    const other = await add({ website: item.input.website, contactEmail: item.input.contactEmail.replace('ann', 'bob') });
    await expect(first(other.id)).rejects.toThrow(/already contacted/);
  });

  it('refuses weekends, unread inboxes, other countries, links and unknown countries', async () => {
    await ready();
    const item = await add();
    await expect(queue.claim(item.id, 'first', { observation, checkedInbox: false })).rejects.toThrow(/inbox/);
    await expect(queue.claim(item.id, 'first', { observation: 'Have a look at https://example.com', checkedInbox: true })).rejects.toThrow(/without links/);
    await expect(first((await add({ country: 'Canada' })).id)).rejects.toThrow(/outside the US/);
    const unknown = await add({ country: '' });
    await expect(first(unknown.id)).rejects.toThrow(/Country is unknown/);
    await queue.claim(unknown.id, 'first', { observation, checkedInbox: true, confirmUnitedStates: true });
    now = days(5);
    await expect(first(item.id)).rejects.toThrow(/weekends/);
  });
});

describe('outreach MCP endpoint', () => {
  let http: Server;
  let url: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  beforeAll(async () => {
    app = await createApp();
    http = app.listen(0);
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp/outreach`;
  });
  afterAll(() => { http.close(); });

  it('separates the assistant key from the operator key in both directions', async () => {
    await request(app).post('/mcp/outreach').send({}).expect(401);
    await request(app).post('/mcp/outreach').set('authorization', 'Bearer operator-key').send({}).expect(401);
    await request(app).get('/api/prospects').set('x-adforge-key', AGENT_KEY).expect(401);
    const key = config.outreachAgentKey;
    config.outreachAgentKey = '';
    await request(app).post('/mcp/outreach').set('authorization', 'Bearer ').send({}).expect(404);
    config.outreachAgentKey = key;
  });

  it('works with a standard MCP client', async () => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${AGENT_KEY}` } } }));
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['outreach_status', 'list_next', 'submit_prospects', 'record_sent_history',
      'claim_email', 'confirm_sent', 'release_claim', 'record_reply']);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { error: Boolean(result.isError), text: (result.content as Array<{ text: string }>)[0]!.text };
    };
    const prospect = {
      companyName: 'MCP Firm', website: 'https://mcp-firm.example', contactEmail: 'ann@mcp-firm.example', country: 'United States',
      emailSourceUrl: 'https://mcp-firm.example/contact', sourceUrl: 'https://mcp-firm.example/ep', sourceTitle: 'Cash and profit',
      sourceSummary: 'A practical discussion of cash flow for owners.',
    };
    expect((await call('submit_prospects', { prospects: [{ ...prospect, country: 'Sweden' }] })).error).toBe(true);
    expect(JSON.parse((await call('submit_prospects', { prospects: [prospect, prospect] })).text)).toEqual({ added: 1, duplicates: 1, doNotContact: 0 });
    const listed = (await call('list_next', { limit: 50 })).text;
    expect(listed).toContain('MCP Firm');
    expect(listed).not.toContain('previewToken');
    const refused = await call('claim_email', { prospectId: 'nope', kind: 'first', observation, checkedInbox: true });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain('Refused');
    await client.close();
  });
});
