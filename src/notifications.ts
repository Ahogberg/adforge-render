import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Handlebars from 'handlebars';
import { config } from './config.js';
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

async function send(input: { to: string; subject: string; idempotencyKey: string; html?: string; text?: string }): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
    body: JSON.stringify({ from: config.intakeFrom, to: [input.to], reply_to: config.intakeReplyTo || undefined, subject: input.subject, html: input.html, text: input.text }),
  });
  const payload = await response.json() as { id?: string; message?: string };
  if (!response.ok || !payload.id) throw new Error(payload.message || `Email provider rejected the request (${response.status})`);
}
