import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Handlebars from 'handlebars';
import { config } from './config.js';
import { readyForClientReview } from './review.js';
import { membershipTerms, customerMembershipUrl, customerReviewUrl, paymentsEnabled, pilotCredit } from './stripe.js';
import type { EmailDelivery, Project } from './types.js';

/**
 * The client's confirmation and the operator's alert go out independently: a rejected client
 * address must not stop the operator from hearing about the application, and the other way round.
 */
export async function sendApplicationEmails(project: Project): Promise<{ confirmation: EmailDelivery; operator: EmailDelivery }> {
  if (!config.resendKey || !config.intakeFrom) return { confirmation: 'off', operator: 'off' };
  const source = await readFile(path.join(config.templateDir, 'application-confirmation.hbs'), 'utf8');
  const template = Handlebars.compile(source);
  const firstName = project.intake.contactName.split(/\s+/)[0] || project.intake.contactName;
  const sampleUrl = `${config.marketingUrl.replace(/\/$/, '')}/sample`;
  const html = template({
    firstName,
    company: project.intake.companyName,
    sourceType: project.intake.sourceType,
    reference: project.id.slice(0, 8),
    sampleUrl,
    marketingUrl: config.marketingUrl,
    replyEmail: config.intakeReplyTo || 'hello@adforgecreative.com',
  });

  const confirmation = send({
    to: project.intake.contactEmail,
    subject: 'We have your Afterword application',
    html,
    idempotencyKey: `afterword-intake-confirmation-${project.id}`,
  });

  const operator = config.intakeNotifyTo ? send({
      to: config.intakeNotifyTo,
      subject: `New Afterword application · ${project.intake.companyName}`,
      text: [
        `Reference: ${project.id}`,
        `Contact: ${project.intake.contactName} <${project.intake.contactEmail}>`,
        `Company: ${project.intake.companyName}`,
        `Website: ${project.intake.website}`,
        `Source: ${project.intake.sourceUrl || project.intake.sourceType}`,
        ...(project.intake.episodeTitle ? [`Chosen episode: ${project.intake.episodeTitle}`] : []),
        `Recording: ${project.sourceFile ? 'uploaded' : project.transcript ? 'transcript pasted' : 'NOT attached yet. Get the file or a transcript before taking payment.'}`,
        ...(project.intake.startTiming ? [`Preferred start: ${START_LABELS[project.intake.startTiming]}`] : []),
        `Audience: ${project.intake.audience}`,
        `Offer: ${project.intake.offer}`,
        `CTA: ${project.intake.callToAction}`,
        ...(project.intake.referral ? [`Campaign Preview reference: ${project.intake.referral}`] : []),
        '',
        'Public applications do not start production automatically. Confirm fit and payment, then click Run production in the dashboard.',
      ].join('\n'),
      idempotencyKey: `afterword-intake-operator-${project.id}`,
    }) : undefined;
  const [client, alert] = await Promise.allSettled([confirmation, operator ?? Promise.resolve()]);
  for (const result of [client, alert]) if (result.status === 'rejected') console.error('Application email failed:', result.reason);
  return {
    confirmation: client.status === 'fulfilled' ? 'sent' : 'failed',
    operator: !operator ? 'off' : alert.status === 'fulfilled' ? 'sent' : 'failed',
  };
}

const START_LABELS = { 'this-month': 'This month', 'next-month': 'Next month', exploring: 'Just exploring' } as const;

/** Best-effort operator alert; silently skipped when email is not configured. */
export async function notifyOperator(subject: string, lines: string[], idempotencyKey: string): Promise<boolean> {
  if (!config.resendKey || !config.intakeFrom || !config.intakeNotifyTo) return false;
  await send({ to: config.intakeNotifyTo, subject, text: lines.join('\n'), idempotencyKey });
  return true;
}

export function customerEmailEnabled(): boolean {
  return Boolean(config.resendKey && config.intakeFrom);
}

export type PilotHandoffKind = 'receipt' | 'review';

/** Emails the $499 receipt, or the private review link when the campaign is already ready. Returns `off` when email is not configured. */
export async function sendPilotHandoff(project: Project): Promise<PilotHandoffKind | 'off'> {
  if (!customerEmailEnabled()) return 'off';
  const kind: PilotHandoffKind = readyForClientReview(project) ? 'review' : 'receipt';
  const name = firstName(project);
  const company = project.intake.companyName;
  const reviewUrl = customerReviewUrl(project.reviewToken);
  const credit = kind === 'review' && Boolean(membershipCreditLine(project));
  const membershipUrl = customerMembershipUrl(project.reviewToken) + (credit ? '&credit=499' : '');
  const message = kind === 'review'
    ? customerMessage({
      preview: `${company}'s campaign is ready to review.`,
      heading: `${name}, your campaign is ready.`,
      paragraphs: [
        `We've received your $499 for ${company}'s first campaign, and it's ready to review.`,
        'You decide what goes live. Revisions are included.',
        ...(paymentsEnabled('membership') ? [...episodeIdeas(project), membershipTerms(credit)] : []),
      ],
      actions: [
        { href: reviewUrl, label: 'Open your private review' },
        ...(paymentsEnabled('membership') ? [{ href: membershipUrl, label: credit ? 'Continue for $1,001' : 'Start membership · $1,500/month' }] : []),
      ],
    })
    : customerMessage({
      preview: `Payment received. Your campaign is delivered within 72 hours.`,
      heading: `${name}, we've received your payment.`,
      paragraphs: [
        `We've received your $499 for ${company}'s first campaign.`,
        "We're producing it now. We’ll email your private review link within 72 hours.",
      ],
      actions: [],
    });
  await send({
    to: project.intake.contactEmail,
    subject: kind === 'review' ? 'Your Afterword campaign is ready to review' : 'Payment received — your Afterword campaign is in production',
    ...message,
    idempotencyKey: `afterword-pilot-${kind === 'review' ? 'handoff' : 'receipt'}-${project.id}`,
  });
  return kind;
}

export async function sendMembershipFollowUp(project: Project, touch: 'day3' | 'day7', now = Date.now()): Promise<boolean> {
  if (!customerEmailEnabled()) return false;
  const name = firstName(project);
  const company = project.intake.companyName;
  const credit = Boolean(pilotCredit(project, now));
  const intro = touch === 'day3'
    ? 'Which idea would you like your audience to act on next? We can turn two more recordings into guides, landing pages, posts and emails for ' + company + '.'
    : 'If you want to keep publishing, reply with the episodes you’d like us to cover. We’ll take care of the writing and design.';
  const message = customerMessage({
    preview: credit ? 'Your first campaign counts toward membership.' : 'Two more campaigns from your recordings.',
    heading: touch === 'day3' ? name + ', what should we publish next?' : 'Keep your next two campaigns moving',
    paragraphs: [
      intro, ...episodeIdeas(project), membershipTerms(credit),
      ...(credit ? ['Your credit expires on ' + new Date(pilotCredit(project, now)!).toUTCString() + '.'] : []),
      'You can stop membership reminders on your private review page.',
    ],
    actions: [
      { href: customerReviewUrl(project.reviewToken), label: 'Open your private review' },
      { href: customerMembershipUrl(project.reviewToken) + (credit ? '&credit=499' : ''), label: credit ? 'Continue for $1,001' : 'Start membership · $1,500/month' },
    ],
  });
  await send({
    to: project.intake.contactEmail,
    subject: touch === 'day3' ? 'What should we publish next for ' + company + '?' : credit ? 'Your $499 campaign credit is still available' : 'Two more campaigns from your archive',
    ...message,
    idempotencyKey: `afterword-membership-followup-${touch}-${project.id}`,
  });
  return true;
}

/**
 * The 14-day credit line. On the handoff email the window starts as the message goes out, so a
 * missing reviewSentAt still counts. Once that timestamp exists, the line stays only while the window is open.
 */
export function membershipCreditLine(project: Project, now = Date.now()): string | undefined {
  if (!config.stripePilotCreditCoupon || project.refundedAt || project.membershipStartedAt) return;
  if (project.reviewSentAt && !pilotCredit(project, now)) return;
  return 'Your $499 is credited toward month 1 if you start within 14 days of your review link.';
}

function episodeIdeas(project: Project): string[] {
  return project.nextEpisodes?.length === 2 ? ['Our picks for your next two campaigns', ...project.nextEpisodes] : [];
}

function firstName(project: Project): string {
  return project.intake.contactName.split(/\s+/)[0] || project.intake.contactName;
}

function customerMessage(input: { preview: string; heading: string; paragraphs: string[]; actions: Array<{ href: string; label: string }> }): { html: string; text: string } {
  const actions = input.actions.map((action) => `<tr><td style="padding:14px 40px 0"><a href="${escapeHtml(action.href)}" style="display:inline-block;padding:14px 22px;background:#1f4d3a;border-radius:3px;color:#f6f2ea;font:600 15px Arial,sans-serif;text-decoration:none">${escapeHtml(action.label)}</a></td></tr>`).join('');
  const paragraphs = input.paragraphs.map((paragraph) => `<tr><td style="padding:16px 40px 0;font:16px/1.65 Arial,sans-serif;color:#4a463f">${escapeHtml(paragraph)}</td></tr>`).join('');
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:0;background:#efe9dd"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(input.preview)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#efe9dd"><tr><td align="center" style="padding:40px 16px"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:100%;background:#fffdf8;border:1px solid #e2dbcc;border-radius:6px"><tr><td style="padding:32px 40px 0;font:22px Georgia,serif;color:#1c1b18">Afterword<span style="color:#1f4d3a">.</span></td></tr><tr><td style="padding:28px 40px 0;font:30px/1.2 Georgia,serif;color:#1c1b18">${escapeHtml(input.heading)}</td></tr>${paragraphs}${actions}<tr><td style="padding:28px 40px 0;color:#4a463f;font:16px/1.6 Arial,sans-serif">Talk soon,<br><b style="color:#1c1b18">Andreas</b><br><span style="color:#8a847a;font-size:14px">Founder and editor, Afterword</span></td></tr><tr><td style="padding:28px 40px;border-top:1px solid #e2dbcc;color:#8a847a;font:12px/1.5 Arial"><p style="margin:0">You received this because you paid for an Afterword campaign.</p><p style="margin:8px 0 0">Afterword · <a href="${escapeHtml(config.marketingUrl)}" style="color:#1f4d3a">Afterword</a></p></td></tr></table></td></tr></table></body></html>`;
  const text = [
    input.heading,
    '',
    ...input.paragraphs,
    '',
    ...input.actions.map((action) => `${action.label}: ${action.href}`),
    '',
    'Talk soon,',
    'Andreas',
    'Founder and editor, Afterword',
  ].join('\n');
  return { html, text };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[character] ?? character);
}

async function send(input: { to: string; subject: string; idempotencyKey: string; html?: string; text?: string }): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
    body: JSON.stringify({ from: config.intakeFrom, to: [input.to], reply_to: config.intakeReplyTo || undefined, subject: input.subject, html: input.html, text: input.text }),
  });
  const payload = await response.json() as { id?: string; message?: string };
  if (!response.ok || !payload.id) throw new Error(payload.message || `Email provider rejected the request (${response.status})`);
}
