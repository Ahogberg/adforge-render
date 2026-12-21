import { createHmac, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { config } from './config.js';
import type {
  PreviewEngagementEvent,
  PreviewEngagementEventType,
  Prospect,
  ProspectEngagementSummary,
} from './types.js';

const BOT_UA = /bot|crawl|spider|slurp|preview|prefetch|scanner|scan\b|headless|phantom|prerender|facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|googleimageproxy|yahoomailproxy|bingpreview|applebot|duckduckbot|baiduspider|yandex|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|gptbot|claudebot|anthropic|python-requests|python-urllib|go-http-client|curl\/|wget\/|libwww|httpclient|okhttp|java\/|scrapy|http_request|axios\/|node-fetch|undici|proofpoint|mimecast|barracuda|messagelabs|symantec|safelinks|microsoft office|ms-office|outlook-ios|outlook-android|google-safety|urldefense|fireeye|forcepoint/i;

const PREFETCH_HEADERS = ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'] as const;

export interface PreviewRequestSignals {
  method: string;
  path: string;
  userAgent: string;
  referer?: string;
  visitorHash: string;
  isBot: boolean;
  botReason?: string;
}

export function clientIp(request: Request): string {
  const forwarded = request.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first.replace(/^::ffff:/, '');
  }
  return (request.ip || request.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

export function summarizeUserAgent(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed) return undefined;
  return trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;
}

export function summarizeReferer(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!trimmed) return undefined;
  return trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed;
}

export function visitorHash(ip: string, userAgent: string): string {
  return createHmac('sha256', config.analyticsSalt)
    .update(`${ip}\n${userAgent}`)
    .digest('hex')
    .slice(0, 32);
}

export function classifyPreviewRequest(request: Request): PreviewRequestSignals {
  const method = (request.method || 'GET').toUpperCase();
  const userAgent = request.header('user-agent') ?? '';
  const path = request.originalUrl?.split('?')[0] || request.path;
  const botReason = botReasonFor(method, userAgent, request);
  return {
    method,
    path,
    userAgent: summarizeUserAgent(userAgent) ?? '',
    referer: summarizeReferer(request.header('referer') || request.header('referrer')),
    visitorHash: visitorHash(clientIp(request), userAgent),
    isBot: Boolean(botReason),
    botReason,
  };
}

export function buildPreviewEvent(
  prospect: Pick<Prospect, 'id' | 'previewToken'>,
  type: PreviewEngagementEventType,
  signals: PreviewRequestSignals,
  extra?: { asset?: string },
): PreviewEngagementEvent {
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    type,
    prospectId: prospect.id,
    previewToken: prospect.previewToken,
    isBot: signals.isBot,
    botReason: signals.botReason,
    method: signals.method,
    path: signals.path,
    referer: signals.referer,
    userAgent: signals.userAgent || undefined,
    visitorHash: signals.visitorHash,
    asset: extra?.asset,
  };
}

export function emptyEngagementSummary(): ProspectEngagementSummary {
  return {
    totalViews: 0,
    humanViews: 0,
    botViews: 0,
    uniqueHumanVisitors: 0,
    checkoutClicks: 0,
    sampleViews: 0,
  };
}

export function summarizeEngagement(
  events: PreviewEngagementEvent[],
  options: { includeBots?: boolean; since?: string; recentLimit?: number } = {},
): { summary: ProspectEngagementSummary; recentEvents: PreviewEngagementEvent[] } {
  const sinceMs = options.since ? Date.parse(options.since) : Number.NaN;
  const filtered = events.filter((event) => !Number.isFinite(sinceMs) || Date.parse(event.at) >= sinceMs);
  const summary = emptyEngagementSummary();
  const humanVisitors = new Set<string>();
  for (const event of filtered) {
    if (event.type === 'preview_view') {
      summary.totalViews += 1;
      if (event.isBot) summary.botViews += 1;
      else {
        summary.humanViews += 1;
        humanVisitors.add(event.visitorHash);
        if (!summary.firstHumanViewAt || event.at < summary.firstHumanViewAt) summary.firstHumanViewAt = event.at;
        if (!summary.lastHumanViewAt || event.at > summary.lastHumanViewAt) summary.lastHumanViewAt = event.at;
      }
    }
    if ((event.type === 'checkout_start' || event.type === 'pay_start') && (options.includeBots || !event.isBot)) {
      summary.checkoutClicks += 1;
      if (!summary.lastCheckoutClickAt || event.at > summary.lastCheckoutClickAt) summary.lastCheckoutClickAt = event.at;
    }
    if (event.type === 'sample_view' && (options.includeBots || !event.isBot)) summary.sampleViews += 1;
  }
  summary.uniqueHumanVisitors = humanVisitors.size;
  const recentSource = options.includeBots ? filtered : filtered.filter((event) => !event.isBot);
  const recentLimit = options.recentLimit ?? 20;
  const recentEvents = [...recentSource].sort((a, b) => b.at.localeCompare(a.at)).slice(0, recentLimit);
  return { summary, recentEvents };
}

export function parseAnalyticsQuery(query: Request['query']): { since?: string; includeBots: boolean; prospectId?: string; token?: string } {
  const includeBots = query.includeBots === 'true' || query.includeBots === '1';
  const sinceRaw = typeof query.since === 'string' ? query.since.trim() : '';
  if (sinceRaw && Number.isNaN(Date.parse(sinceRaw))) throw new Error('since must be an ISO timestamp');
  return {
    since: sinceRaw || undefined,
    includeBots,
    prospectId: typeof query.prospectId === 'string' && query.prospectId.trim() ? query.prospectId.trim() : undefined,
    token: typeof query.token === 'string' && query.token.trim() ? query.token.trim() : undefined,
  };
}

function botReasonFor(method: string, userAgent: string, request: Request): string | undefined {
  if (method === 'HEAD') return 'head';
  for (const header of PREFETCH_HEADERS) {
    const value = (request.header(header) ?? '').toLowerCase();
    if (value.includes('prefetch') || value.includes('preview') || value.includes('prerender')) return 'prefetch';
  }
  if (!userAgent.trim()) return 'missing-user-agent';
  if (BOT_UA.test(userAgent)) return 'bot-user-agent';
  return undefined;
}
