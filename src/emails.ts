import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { DesignSystem } from './design.js';
import type { CampaignBundle } from './types.js';

export interface EmailContext {
  company: string;
  /** Where every call to action points: the hosted guide page. */
  guideUrl: string;
  /** Public URL of the open-spread mockup, shown at the top of the first email. */
  spreadUrl?: string;
}

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Paragraphs from the plain email body; a line starting with "- " becomes a bullet. */
function paragraphs(body: string, ink: string, font: string): string {
  return body.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean).map((block) => {
    const lines = block.split('\n').map((line) => line.trim());
    if (lines.every((line) => /^[-•]\s+/.test(line))) {
      return `<ul style="margin:0 0 18px;padding:0 0 0 20px;color:${ink};font-family:${font};font-size:16px;line-height:1.6">${lines.map((line) => `<li style="margin:0 0 6px">${escape(line.replace(/^[-•]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    return `<p style="margin:0 0 18px;color:${ink};font-family:${font};font-size:16px;line-height:1.65">${lines.map(escape).join('<br>')}</p>`;
  }).join('\n');
}

/**
 * One send-ready email in the client's brand: table layout and inline styles only, so it survives
 * Gmail, Outlook and Apple Mail. The first email opens with the spread mockup.
 */
export function emailHtml(design: DesignSystem, bundle: CampaignBundle, index: number, context: EmailContext): string {
  const email = bundle.emails[index];
  if (!email) throw new Error(`No email ${index + 1} in the sequence`);
  const p = design.palette;
  const text = design.type.textStack;
  const display = design.type.displayStack;
  const hero = index === 0 && context.spreadUrl
    ? `<tr><td style="padding:0"><a href="${escape(context.guideUrl)}"><img src="${escape(context.spreadUrl)}" width="600" alt="${escape(bundle.title)}, open on a desk" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>`
    : '';
  const label = index === 0 ? 'New field guide' : `Part ${index + 1} of ${bundle.emails.length}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escape(email.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${p.paper2}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escape(email.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${p.paper2}">
<tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${p.paper};border-radius:6px;overflow:hidden">
<tr><td style="background:${p.dark};padding:22px 40px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="color:${p.onDark};font-family:${text};font-size:15px;font-weight:600;letter-spacing:.02em">${escape(context.company)}</td>
<td align="right" style="color:${p.accentOnDark};font-family:${text};font-size:11px;font-weight:600;letter-spacing:.16em;text-transform:uppercase">${escape(label)}</td>
</tr></table>
</td></tr>
${hero}
<tr><td style="padding:40px 40px 8px">
<div style="width:36px;height:3px;background:${p.accent};margin:0 0 22px"></div>
<h1 style="margin:0 0 22px;color:${p.ink};font-family:${display};font-weight:${design.type.displayWeight};font-size:30px;line-height:1.15;letter-spacing:${design.type.displayTracking}">${escape(email.subject)}</h1>
${paragraphs(email.body, p.ink, text)}
</td></tr>
<tr><td style="padding:6px 40px 40px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${p.accent};border-radius:5px">
<a href="${escape(context.guideUrl)}" style="display:inline-block;padding:15px 26px;color:${p.onAccent};font-family:${text};font-size:16px;font-weight:650;text-decoration:none">${escape(email.cta)} &rarr;</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:22px 40px;border-top:1px solid ${p.rule}">
<p style="margin:0;color:${p.muted};font-family:${text};font-size:12px;line-height:1.6">${escape(bundle.title)} &middot; a field guide from ${escape(context.company)}.<br>You are receiving this because you asked for the guide. <a href="{{unsubscribe_url}}" style="color:${p.muted}">Unsubscribe</a></p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/**
 * Writes emails/email-N.html (send-ready, images by public URL) and a PNG preview of each
 * (images inlined, so the preview does not depend on the hosted page being live).
 */
export async function renderEmails(browser: Browser, design: DesignSystem, bundle: CampaignBundle, context: EmailContext & { spreadFile?: string }, directory: string): Promise<{ html: string[]; previews: string[] }> {
  const outDir = path.join(directory, 'emails');
  await mkdir(outDir, { recursive: true });
  const inline = context.spreadFile ? `data:image/png;base64,${(await readFile(context.spreadFile)).toString('base64')}` : undefined;
  const html: string[] = [];
  const previews: string[] = [];
  for (let index = 0; index < bundle.emails.length; index += 1) {
    const file = path.join(outDir, `email-${index + 1}.html`);
    await writeFile(file, emailHtml(design, bundle, index, context), 'utf8');
    html.push(file);
    const page = await browser.newPage({ viewport: { width: 680, height: 900 }, deviceScaleFactor: 1.5 });
    try {
      await page.setContent(emailHtml(design, bundle, index, { ...context, spreadUrl: inline }), { waitUntil: 'load' });
      const preview = path.join(outDir, `email-${index + 1}-preview.png`);
      await page.screenshot({ path: preview, fullPage: true });
      previews.push(preview);
    } finally {
      await page.close();
    }
  }
  return { html, previews };
}
