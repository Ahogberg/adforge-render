import type { PlanItem } from './plan.js';
import { z } from 'zod';

export const projectStatusSchema = z.enum([
  'intake',
  'queued',
  'transcribing',
  'extracting',
  'writing',
  'quality-check',
  'rendering',
  'client-review',
  'revision',
  'approved',
  'failed',
]);

export const intakeSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  contactName: z.string().trim().min(2).max(120),
  contactEmail: z.string().trim().email().max(200),
  website: z.string().trim().url().max(500),
  sourceType: z.enum(['webinar', 'podcast', 'workshop', 'keynote', 'interview', 'presentation']),
  sourceUrl: z.string().trim().url().max(1000).optional().or(z.literal('')),
  transcript: z.string().trim().max(250_000).optional().default(''),
  audience: z.string().trim().min(3).max(500),
  offer: z.string().trim().min(3).max(500),
  callToAction: z.string().trim().min(3).max(500),
  toneNotes: z.string().trim().max(1500).optional().default(''),
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().default('#E8C97A'),
  referral: z.string().trim().max(100).optional().default(''),
  expertName: z.string().trim().max(120).optional().default(''),
  voiceExamples: z.string().trim().max(15_000).optional().default(''),
  startTiming: z.enum(['this-month', 'next-month', 'exploring']).optional(),
  /** The episode the applicant picked in the site's podcast finder. */
  episodeTitle: z.string().trim().max(300).optional(),
});

export const sourceReferenceSchema = z.object({
  claim: z.string(),
  quote: z.string(),
  speaker: z.string(),
  timestamp: z.string(),
});

export const SECTION_LAYOUTS = ['essay', 'framework', 'stat', 'comparison'] as const;

export const frameworkSchema = z.object({
  name: z.string(),
  kind: z.enum(['sequence', 'pillars']),
  items: z.array(z.object({ label: z.string(), detail: z.string() })).min(2).max(6),
});

export const statSchema = z.object({
  /** The figure exactly as the speaker said it, e.g. "31 of 40" or "40%". Verified against the transcript. */
  value: z.string(),
  label: z.string(),
  context: z.string(),
  sourceTimestamp: z.string(),
});

export const comparisonSchema = z.object({
  leftLabel: z.string(),
  rightLabel: z.string(),
  rows: z.array(z.object({ left: z.string(), right: z.string() })).min(2).max(6),
});

export const sectionSchema = z.object({
  eyebrow: z.string(),
  title: z.string(),
  body: z.array(z.string()),
  pullQuote: z.string().nullable().optional().transform((value) => value ?? undefined),
  sourceTimestamp: z.string().nullable().optional().transform((value) => value ?? undefined),
  /** Page layout for the section; undefined means a plain essay page. */
  layout: z.enum(SECTION_LAYOUTS).nullable().optional().transform((value) => value ?? undefined),
  framework: frameworkSchema.nullable().optional().transform((value) => value ?? undefined),
  stat: statSchema.nullable().optional().transform((value) => value ?? undefined),
  comparison: comparisonSchema.nullable().optional().transform((value) => value ?? undefined),
}).transform((section) => ({ ...section, layout: effectiveLayout(section) }));

/** A layout without its feature block falls back to a plain essay page. */
export function effectiveLayout(section: { layout?: SectionLayout | null; framework?: unknown; stat?: unknown; comparison?: unknown }): SectionLayout {
  if (section.layout === 'framework' && section.framework) return 'framework';
  if (section.layout === 'stat' && section.stat) return 'stat';
  if (section.layout === 'comparison' && section.comparison) return 'comparison';
  return 'essay';
}

/** The editor's reasoning, shown to the client: what the recording offered and why this angle. */
export const editorialBriefSchema = z.object({
  strongestIdeas: z.array(z.object({ idea: z.string(), why: z.string() })).min(1).max(4),
  angleRationale: z.string(),
  leftOut: z.array(z.object({ idea: z.string(), why: z.string() })).max(4),
});

export const carouselSchema = z.object({
  title: z.string(),
  slides: z.array(z.object({ heading: z.string(), body: z.string() })).min(3).max(8),
  closing: z.string(),
});

export const campaignBundleSchema = z.object({
  campaignAngle: z.string(),
  title: z.string(),
  subtitle: z.string(),
  executiveSummary: z.string(),
  sections: z.array(sectionSchema).min(4).max(10),
  actionChecklist: z.array(z.string()).min(4).max(8),
  linkedinPosts: z.array(z.object({ hook: z.string(), body: z.string(), cta: z.string() })).length(8),
  emails: z.array(z.object({ subject: z.string(), preview: z.string(), body: z.string(), cta: z.string() })).length(3),
  landingPage: z.object({
    eyebrow: z.string(),
    headline: z.string(),
    subheadline: z.string(),
    bullets: z.array(z.string()).min(3).max(5),
    formHeading: z.string(),
    buttonLabel: z.string(),
  }),
  sourceReferences: z.array(sourceReferenceSchema).max(20),
  /** LinkedIn document carousel derived from the guide. Older campaigns have none. */
  carousel: carouselSchema.nullable().optional().transform((value) => value ?? undefined),
  /** Older campaigns have none. */
  editorialBrief: editorialBriefSchema.nullable().optional().transform((value) => value ?? undefined),
});

export const qualityReportSchema = z.object({
  score: z.number().min(0).max(100),
  checks: z.array(z.object({ name: z.string(), status: z.enum(['pass', 'warning', 'fail']), detail: z.string() })),
  blockers: z.array(z.string()),
});

export type ProjectStatus = z.infer<typeof projectStatusSchema>;
export type Intake = z.infer<typeof intakeSchema>;
export type SectionLayout = (typeof SECTION_LAYOUTS)[number];
export type Framework = z.infer<typeof frameworkSchema>;
export type Stat = z.infer<typeof statSchema>;
export type Comparison = z.infer<typeof comparisonSchema>;
export type Carousel = z.infer<typeof carouselSchema>;
export type EditorialBrief = z.infer<typeof editorialBriefSchema>;

/** Sections written before layouts existed have no layout fields; all of them are optional. */
export interface CampaignSection {
  eyebrow: string;
  title: string;
  body: string[];
  pullQuote?: string;
  sourceTimestamp?: string;
  layout?: SectionLayout;
  framework?: Framework;
  stat?: Stat;
  comparison?: Comparison;
}

export type CampaignBundle = Omit<z.infer<typeof campaignBundleSchema>, 'sections' | 'carousel' | 'editorialBrief'> & {
  sections: CampaignSection[];
  carousel?: Carousel;
  editorialBrief?: EditorialBrief;
};
export type QualityReport = z.infer<typeof qualityReportSchema>;

export interface BrandProfile {
  title: string;
  description: string;
  logoUrl: string;
  primaryColor: string;
  backgroundColor: string;
  textColor: string;
  fontFamily: string;
  /** Computed font-family of the website's main heading; used to match the display face. */
  headingFontFamily?: string;
  borderRadius: string;
  voiceSample: string;
  sourceUrl: string;
}

export interface VideoArtifact {
  file: string;
  poster: string;
  title: string;
  kind: 'stat' | 'quote' | 'speaker' | 'audiogram' | 'trailer';
  durationSeconds: number;
  /** True when the speaker's own voice plays under a motion clip. */
  voiced?: boolean;
  /** Background colour of the clip, used to extend it to 9:16. */
  background?: string;
  /** The same clip in 9:16 for Reels, Shorts, TikTok and LinkedIn on phones. */
  vertical?: string;
  /** Source window for speaker clips, in seconds. */
  sourceStart?: number;
  sourceEnd?: number;
}

export interface ProjectArtifacts {
  pdf: string;
  landingPage: string;
  deliveryZip: string;
  carouselPdf?: string;
  /** Editorial brief and 30-day publishing plan as a designed PDF. */
  briefPdf?: string;
  /** Calendar file with every item of the publishing plan. */
  publishingPlanIcs?: string;
  publishingPlan?: PlanItem[];
  /** JPEG of every guide page, shown on the review page instead of the PDF until the client has paid. */
  guidePages?: string[];
  carouselSlides?: string[];
  postCards?: string[];
  motionClips?: VideoArtifact[];
  speakerClips?: VideoArtifact[];
  /** 30-60 s episode trailer stitched from the clips with a closing card. */
  trailer?: VideoArtifact;
  /** Product shots of the guide: standing book, open spread, tablet. */
  mockups?: { book: string; spread: string; tablet: string };
  /** Designed, send-ready HTML emails in the client's brand, one per email in the sequence. */
  emailHtml?: string[];
  /** PNG preview of each designed email, for the review page. */
  emailPreviews?: string[];
  /** Typography and palette decisions, for the operator. */
  designSummary?: string;
  /** Non-blocking render problems the operator should know about. */
  notes?: string[];
}

export interface ProjectEvent {
  id: string;
  at: string;
  type: 'status' | 'note' | 'approval' | 'error';
  message: string;
}

export interface GuideLead {
  firstName: string;
  email: string;
  at: string;
}

// A commissioned campaign can start from an editor's original worksheet and
// published episode notes. Keep both separate from recordings and transcripts.
export const worksheetSchema = z.object({
  sourceUrl: z.string().url().startsWith('https://'),
  notes: z.string().trim().min(350).max(16000),
  sections: z.array(z.object({
    heading: z.string().trim().min(3).max(100),
    text: z.string().trim().min(60).max(800),
  })).length(3),
  posts: z.array(z.object({
    hook: z.string().trim().min(5).max(180),
    body: z.string().trim().min(60).max(1200),
    cta: z.string().trim().min(5).max(180),
  })).length(2),
});
export type Worksheet = z.infer<typeof worksheetSchema>;

export interface Project {
  worksheet?: Worksheet;
  id: string;
  intake: Intake;
  status: ProjectStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  transcript: string;
  sourceFile?: string;
  reviewToken: string;
  brand?: BrandProfile;
  bundle?: CampaignBundle;
  quality?: QualityReport;
  artifacts?: ProjectArtifacts;
  events: ProjectEvent[];
  revisionNote?: string;
  revisionCount?: number;
  prospectId?: string;
  clientId?: string;
  approvedAt?: string;
  /** Path segment of the hosted guide page (/g/{guideSlug}); unique across projects. */
  guideSlug?: string;
  /** Sign-ups from the hosted guide page. */
  leads?: GuideLead[];
  /** Set by the operator when payment for this campaign has been received; unlocks downloads on the review page. */
  paidAt?: string;
  reviewSentAt?: string;
  /** What the client paid through Stripe Checkout; absent when the operator marked the payment by hand. */
  paidPlan?: 'pilot' | 'membership';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  membershipStartedAt?: string;
  membershipEndedAt?: string;
  /** The pilot's Stripe PaymentIntent, so a refund can be matched to the project. */
  stripePaymentIntentId?: string;
  /** Set when the pilot payment was refunded in full; the hosted guide page comes down. */
  refundedAt?: string;
  /** Stripe event ids already applied to this project (newest last, capped), so replays are ignored. */
  stripeEventIds?: string[];
  /** Whether the application emails went out, per recipient. */
  applicationEmails?: { confirmation: EmailDelivery; operator: EmailDelivery };
  /**
   * The one customer email sent when the $499 payment is confirmed.
   * A retried webhook sees this and does not send again.
   */
  nextEpisodes?: string[];
  membershipOptOut?: boolean;
  pilotHandoffEmail?: 'receipt' | 'review';
  /** Day-3 and day-7 membership follow-ups already emailed. A restart cannot send the same one twice. */
  membershipFollowUps?: { day3?: string; day7?: string };
  error?: string;
  mode: 'live' | 'demo';
}

export type EmailDelivery = 'sent' | 'failed' | 'off';

export const prospectStatusSchema = z.enum([
  'imported',
  'queued',
  'researching',
  'preview-ready',
  'approved',
  'sent',
  'replied',
  'qualified',
  'won',
  'lost',
  'unsubscribed',
  'failed',
]);

export const prospectInputSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  website: z.string().trim().url().max(500),
  contactName: z.string().trim().max(120).optional().default(''),
  contactEmail: z.string().trim().email().max(200).optional().or(z.literal('')).default(''),
  role: z.string().trim().max(120).optional().default(''),
  country: z.string().trim().max(80).optional().default(''),
  sourceUrl: z.string().trim().url().max(1000),
  sourceTitle: z.string().trim().min(3).max(300),
  sourceSummary: z.string().trim().min(20).max(12_000),
  offerHint: z.string().trim().max(500).optional().default(''),
  notes: z.string().trim().max(2000).optional().default(''),
});

export const prospectQualificationSchema = z.object({
  score: z.number().int().min(0).max(100),
  tier: z.enum(['A', 'B', 'C', 'reject']),
  fitReasons: z.array(z.string()).min(2).max(5),
  risks: z.array(z.string()).max(4),
  likelyAudience: z.string(),
  likelyOffer: z.string(),
  sourceSignal: z.string(),
  personalizationAngle: z.string(),
});

export const prospectPreviewSchema = z.object({
  campaignAngle: z.string(),
  guideTitle: z.string(),
  guideSubtitle: z.string(),
  whyNow: z.string(),
  sourceMoment: z.string(),
  articleAngles: z.array(z.string()).length(3),
  linkedinHooks: z.array(z.string()).length(3),
  outreachSubject: z.string(),
  outreachBody: z.string(),
});

export type ProspectStatus = z.infer<typeof prospectStatusSchema>;
export type ProspectInput = z.infer<typeof prospectInputSchema>;
export type ProspectQualification = z.infer<typeof prospectQualificationSchema>;
export type ProspectPreview = z.infer<typeof prospectPreviewSchema>;

export interface ProspectEvent {
  id: string;
  at: string;
  type: 'status' | 'note' | 'email' | 'conversion' | 'error';
  message: string;
}

export type MailProvider = 'microsoft-365' | 'google-workspace' | 'other' | 'unknown' | 'outlook-consumer';

export interface Prospect {
  id: string;
  previewToken: string;
  input: ProspectInput;
  status: ProspectStatus;
  createdAt: string;
  updatedAt: string;
  mode: 'live' | 'demo';
  qualification?: ProspectQualification;
  preview?: ProspectPreview;
  brand?: BrandProfile;
  approvedAt?: string;
  sentAt?: string;
  providerMessageId?: string;
  replyNote?: string;
  conversionValue?: number;
  firstContactAt?: string;
  /** From the address's MX records. Sets the sending order. */
  mailProvider?: MailProvider;
  /** Subject of the first email, so follow-ups stay in its thread. */
  outreachSubject?: string;
  /** When each follow-up was sent, oldest first. */
  followUpsAt?: string[];
  /** An email handed to the outreach assistant and not yet confirmed as sent. */
  outreachClaim?: { kind: 'first' | 'follow-up'; claimedAt: string };
  /** Emailed by hand before the shared queue existed, so no automatic follow-up. */
  contactedBeforeQueue?: boolean;
  previewViews?: number;
  previewFirstViewedAt?: string;
  /** Computed at read time from the preview analytics log; not stored on the prospect record. */
  engagement?: ProspectEngagementSummary;
  appliedProjectId?: string;
  /** Finished production of the prospect's own episode, shown as a real sample on the Campaign Preview. */
  sampleProjectId?: string;
  error?: string;
  events: ProspectEvent[];
}

export type PreviewEngagementEventType = 'preview_view' | 'checkout_start' | 'sample_view' | 'pay_start';

export interface PreviewEngagementEvent {
  id: string;
  at: string;
  type: PreviewEngagementEventType;
  prospectId: string;
  previewToken: string;
  isBot: boolean;
  botReason?: string;
  method: string;
  path: string;
  referer?: string;
  userAgent?: string;
  visitorHash: string;
  asset?: string;
}

export interface ProspectEngagementSummary {
  totalViews: number;
  humanViews: number;
  botViews: number;
  uniqueHumanVisitors: number;
  firstHumanViewAt?: string;
  lastHumanViewAt?: string;
  checkoutClicks: number;
  lastCheckoutClickAt?: string;
  sampleViews: number;
}

export const clientMemorySchema = z.object({
  /** Preferred wording, e.g. "Say 'client', never 'customer'". */
  terminology: z.array(z.string().trim().min(2).max(300)).max(60).default([]),
  /** Phrases that must never appear in any asset. */
  bannedPhrases: z.array(z.string().trim().min(2).max(120)).max(60).default([]),
  /** The expert's own writing, used as the voice reference. */
  voiceExamples: z.array(z.string().trim().min(20).max(3_000)).max(8).default([]),
  /** Durable editorial preferences distilled from reviews. */
  styleNotes: z.array(z.string().trim().min(2).max(400)).max(40).default([]),
});

export type ClientMemory = z.infer<typeof clientMemorySchema>;

export interface ClientCampaignRecord {
  projectId: string;
  approvedAt: string;
  campaignAngle: string;
  title: string;
  hooks: string[];
}

export interface ClientCorrection {
  projectId: string;
  at: string;
  note: string;
}

export interface Client {
  id: string;
  /** Normalized website hostname; one client per company domain. */
  domain: string;
  companyName: string;
  expertName: string;
  memory: ClientMemory;
  campaigns: ClientCampaignRecord[];
  corrections: ClientCorrection[];
  createdAt: string;
  updatedAt: string;
}
