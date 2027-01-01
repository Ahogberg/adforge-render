import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Express, Request } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from './config.js';
import { isUnitedStates, OutreachQueue, OutreachRefused } from './outreach-queue.js';
import { SuppressedContactError, type ProspectStore } from './prospect-store.js';
import { prospectInputSchema } from './types.js';

type Alert = (subject: string, lines: string[], idempotencyKey: string) => void;

const email = z.string().trim().email().max(200);
const submission = prospectInputSchema.extend({
  contactEmail: email,
  country: z.string().refine(isUnitedStates, 'Only companies in the United States'),
  emailSourceUrl: z.string().url().max(1000).describe('The public page where this exact address is published. Never guess an address.'),
});

/** The assistant's key opens this endpoint only. It is not the operator key. */
function authorized(request: Request): boolean {
  const supplied = Buffer.from((request.header('authorization') || '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(config.outreachAgentKey);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function answer(task: () => Promise<unknown>) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await task(), null, 2) }] };
  } catch (error) {
    if (!(error instanceof OutreachRefused)) console.error('Outreach tool failed:', error);
    const text = error instanceof OutreachRefused ? 'Refused: ' + error.message : 'The queue could not complete this. Do not send anything; report it to Andreas.';
    return { isError: true, content: [{ type: 'text' as const, text }] };
  }
}

function buildServer(store: ProspectStore, queue: OutreachQueue, alert: Alert): McpServer {
  const server = new McpServer({ name: 'afterword-outreach', version: '1.0.0' }, {
    instructions: 'Shared prospect queue for Afterword. Send only emails returned by claim_email, exactly as returned, one recipient each, then call confirm_sent. A refusal is final for today: never work around it.',
  });
  const read = { readOnlyHint: true, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool('outreach_status', { description: 'Daily cap, emails left today, prospects ready and claims not yet confirmed. Call first in every run.', annotations: read },
    () => answer(() => queue.status()));

  server.registerTool('list_next', { description: 'Follow-ups that are due and prospects ready for a first email, in sending order: Microsoft 365, Google Workspace, then other mail services. Take them from the top.',
    inputSchema: { limit: z.number().int().min(1).max(50).default(20) }, annotations: read },
  ({ limit }) => answer(() => queue.next(limit)));

  server.registerTool('submit_prospects', {
    description: 'Adds researched US companies with their own active podcast. Duplicates and do-not-contact addresses are skipped.',
    inputSchema: { prospects: z.array(submission).min(1).max(50) }, annotations: write,
  }, ({ prospects }) => answer(async () => {
    const inputs = prospects.map(({ emailSourceUrl, ...input }) => ({ ...input, notes: `${input.notes}\nEmail published at ${emailSourceUrl}`.trim().slice(0, 2000) }));
    const result = await store.createMany(inputs, 'live').catch((error: unknown) => {
      throw error instanceof SuppressedContactError ? new OutreachRefused(error.message) : error;
    });
    return { added: result.created.length, duplicates: result.duplicates, doNotContact: result.suppressed };
  }));

  server.registerTool('record_sent_history', {
    description: 'One-time setup: records everyone already emailed from the mailbox so nobody is contacted twice. Set complete only when the whole Sent folder has been covered.',
    inputSchema: {
      contacts: z.array(z.object({ email, companyName: z.string().max(120).optional(), website: z.string().url().max(500).optional(),
        sentAt: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Use an ISO date') })).max(200),
      complete: z.boolean(),
    }, annotations: write,
  }, ({ contacts, complete }) => answer(() => queue.recordSentHistory(contacts, complete)));

  server.registerTool('claim_email', {
    description: 'Reserves one email and returns the exact recipient, subject and text to send from Gmail. Checks the cap, duplicates, replies and opt-outs.',
    inputSchema: {
      prospectId: z.string().max(100), kind: z.enum(['first', 'follow-up']),
      observation: z.string().max(500).optional().describe('First emails only: one or two English sentences about something specific said in the episode. No links.'),
      audience: z.string().trim().min(5).max(80).optional().describe('First emails: who the guide would help, completing "a good short guide for ...", e.g. "owners who are thinking about selling".'),
      guest: z.string().trim().min(3).max(80).optional().describe('First emails: the guest\'s full name, if the episode has one.'),
      confirmUnitedStates: z.boolean().optional(),
      checkedInbox: z.boolean().describe('True only if the inbox was read in this run and every reply recorded.'),
    }, annotations: write,
  }, ({ prospectId, kind, ...options }) => answer(() => queue.claim(prospectId, kind, options)));

  server.registerTool('confirm_sent', { description: 'Call right after Gmail has sent a claimed email.',
    inputSchema: { prospectId: z.string().max(100), gmailMessageId: z.string().max(200).optional() }, annotations: write },
  ({ prospectId, gmailMessageId }) => answer(() => queue.confirmSent(prospectId, gmailMessageId)));

  server.registerTool('release_claim', { description: 'Returns a claimed email that was not sent. Check the Gmail Sent folder first; if it is there, call confirm_sent instead.',
    inputSchema: { prospectId: z.string().max(100), reason: z.string().trim().min(3).max(300) }, annotations: write },
  ({ prospectId, reason }) => answer(() => queue.release(prospectId, reason)));

  server.registerTool('record_reply', {
    description: 'Records a reply or bounce. Stops all further automatic mail to that company. Skip out-of-office replies. Any form of no or stop is opt_out.',
    inputSchema: { email, kind: z.enum(['interested', 'question', 'not_interested', 'opt_out', 'bounce']), note: z.string().trim().min(1).max(1000).describe('Short summary of what they wrote.') },
    annotations: write,
  }, ({ email: from, kind, note }) => answer(async () => {
    const { previewToken, ...result } = await queue.recordReply(from, kind, note);
    if (kind === 'interested' || kind === 'question') {
      alert(`Reply · ${result.companyName}`, [`${from} (${kind}): ${note}`, 'Answer from the outreach inbox.',
        ...(previewToken ? [`Preview to review before sending: ${config.previewBaseUrl}/${previewToken}`] : [])],
      `afterword-reply-${from.toLowerCase()}-${new Date().toISOString().slice(0, 10)}`);
    }
    return { ...result, next: kind === 'interested' || kind === 'question' ? 'Andreas has been alerted and answers personally. Do not reply.' : 'No more email to this company.' };
  }));
  return server;
}

/** Stateless MCP over HTTP at /mcp/outreach. The endpoint does not exist until ADFORGE_OUTREACH_AGENT_KEY is set. */
export function mountOutreachMcp(app: Express, store: ProspectStore, alert: Alert): void {
  const queue = new OutreachQueue(store);
  const limiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false });
  app.all('/mcp/outreach', limiter, (request, response) => {
    void (async () => {
      if (config.outreachAgentKey.length < 32) return response.status(404).json({ error: 'Not found' });
      if (!authorized(request)) return response.status(401).json({ error: 'Invalid key' });
      if (request.method !== 'POST') return response.status(405).set('Allow', 'POST').json({ error: 'Use POST' });
      const server = buildServer(store, queue, alert);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    })().catch((error: unknown) => {
      console.error('Outreach MCP request failed:', error);
      if (!response.headersSent) response.status(500).json({ error: 'Internal error' });
    });
  });
}
