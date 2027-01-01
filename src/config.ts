import path from 'node:path';

function integer(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const config = {
  port: integer(process.env.PORT, 3001),
  operatorKey: process.env.ADFORGE_OPERATOR_KEY || 'local-adforge-demo',
  /** HMAC salt for privacy-friendly preview visitor hashes. Falls back to the operator key. */
  analyticsSalt: process.env.ADFORGE_ANALYTICS_SALT || process.env.ADFORGE_OPERATOR_KEY || 'local-adforge-demo',
  allowedOrigins: (process.env.ADFORGE_ALLOWED_ORIGINS || 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  publicUrl: process.env.ADFORGE_PUBLIC_URL || 'http://localhost:3001',
  marketingUrl: process.env.ADFORGE_MARKETING_URL || 'https://afterwordmonthly.com',
  /** Public base of the hosted guide pages; the site rewrites /g/* to this engine. */
  /** Where prospects open their Campaign Preview; afterwordmonthly.com/preview/* is rewritten to this engine. */
  previewBaseUrl: (process.env.ADFORGE_PREVIEW_URL || `${process.env.ADFORGE_MARKETING_URL || 'https://afterwordmonthly.com'}/preview`).replace(/\/$/, ''),
  guideBaseUrl: (process.env.ADFORGE_GUIDE_URL || `${process.env.ADFORGE_MARKETING_URL || 'https://afterwordmonthly.com'}/g`).replace(/\/$/, ''),
  openaiKey: process.env.OPENAI_API_KEY || '',
  contentModel: process.env.OPENAI_CONTENT_MODEL || 'gpt-5.6-luna',
  transcriptionModel: process.env.OPENAI_TRANSCRIPTION_MODEL || 'gpt-4o-transcribe-diarize',
  /** Word-level timestamps for burned-in captions on clips cut from the recording. */
  captionModel: process.env.OPENAI_CAPTION_MODEL || 'whisper-1',
  dataDir: path.resolve(process.cwd(), 'data'),
  uploadDir: path.resolve(process.cwd(), 'uploads'),
  artifactDir: path.resolve(process.cwd(), 'artifacts'),
  templateDir: path.resolve(process.cwd(), 'templates'),
  maxUploadBytes: 600 * 1024 * 1024,
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  maxConcurrentJobs: Math.max(1, integer(process.env.ADFORGE_JOB_CONCURRENCY, 1)),
  maxConcurrentProspects: Math.max(1, integer(process.env.ADFORGE_PROSPECT_CONCURRENCY, 2)),
  resendKey: process.env.RESEND_API_KEY || '',
  postalAddress: process.env.ADFORGE_POSTAL_ADDRESS?.trim() || '',
  outreachFrom: process.env.ADFORGE_OUTREACH_FROM || '',
  // Off by default: cold outreach goes out manually from a warmed outreach mailbox.
  outreachViaResend: process.env.ADFORGE_OUTREACH_VIA_RESEND === 'true',
  outreachReplyTo: process.env.ADFORGE_OUTREACH_REPLY_TO || '',
  /** Key for the outreach assistant (Grok Bot), at least 32 characters. Opens /mcp/outreach only; blank turns it off. */
  outreachAgentKey: process.env.ADFORGE_OUTREACH_AGENT_KEY?.trim() || '',
  /** First emails and follow-ups per US Eastern day through the assistant. 0 pauses sending. */
  outreachDailyCap: Math.min(50, Math.max(0, integer(process.env.ADFORGE_OUTREACH_DAILY_CAP, 10))),
  intakeFrom: process.env.ADFORGE_INTAKE_FROM || process.env.ADFORGE_OUTREACH_FROM || '',
  intakeReplyTo: process.env.ADFORGE_INTAKE_REPLY_TO || process.env.ADFORGE_OUTREACH_REPLY_TO || '',
  intakeNotifyTo: process.env.ADFORGE_INTAKE_NOTIFY_TO || '',
  // Stripe Checkout for the $499 first campaign and the $1,500/month membership (two recordings a month). Payments are off until all are set.
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  stripePilotEnabled: process.env.STRIPE_PILOT_ENABLED === undefined
    ? undefined : process.env.STRIPE_PILOT_ENABLED === 'true',
  stripePilotPrice: process.env.STRIPE_PRICE_PILOT || '',
  stripeMembershipPrice: process.env.STRIPE_PRICE_MEMBERSHIP || '',
  /** Optional coupon that credits the pilot against the first membership month. */
  stripePilotCreditCoupon: process.env.STRIPE_PILOT_CREDIT_COUPON || '',
};

if (process.env.NODE_ENV === 'production' && config.operatorKey === 'local-adforge-demo') {
  throw new Error('ADFORGE_OPERATOR_KEY must be set in production');
}
