import path from 'node:path';
import { config } from './config.js';
import { designSystemFor } from './design.js';
import type { Project, ProjectArtifacts } from './types.js';

/** "Willow Virtual CFO, LLC" -> "willow-virtual-cfo". */
export function slugify(name: string): string {
  return name
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(llc|inc|ltd|pllc|corp|co)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '') || 'guide';
}

/** The firm's slug, with -2, -3 ... when another project already holds it. */
export function uniqueGuideSlug(project: Project, projects: Project[]): string {
  const base = slugify(project.intake.companyName);
  const taken = new Set(projects.filter((item) => item.id !== project.id && item.guideSlug).map((item) => item.guideSlug));
  let slug = base;
  for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`;
  return slug;
}

/**
 * The hosted page (and its PDF and sign-up form) goes public only when the client has both paid
 * and approved the campaign. Payment alone is not a decision to publish. A full refund takes it down.
 */
export function guidePageLive(project: Project | undefined): project is Project & { artifacts: ProjectArtifacts } {
  return Boolean(project?.paidAt && project.approvedAt && project.status === 'approved' && !project.refundedAt && project.artifacts?.landingPage);
}

/** Files the hosted page may serve, by base name. Everything else in the project directory stays private. */
export function guidePageAsset(artifacts: ProjectArtifacts, name: string): string | undefined {
  const mockups = artifacts.mockups ? Object.values(artifacts.mockups) : [];
  return mockups.find((file) => path.basename(file) === name);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function parseLead(body: unknown): { firstName: string; email: string } | { spam: true } | undefined {
  const form = (body ?? {}) as Record<string, unknown>;
  if (typeof form.website === 'string' && form.website.trim()) return { spam: true };
  const firstName = typeof form.firstName === 'string' ? form.firstName.trim().slice(0, 80) : '';
  const email = typeof form.email === 'string' ? form.email.trim().toLowerCase().slice(0, 200) : '';
  if (!firstName || !EMAIL.test(email)) return undefined;
  return { firstName, email };
}

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Thank-you page in the client's colours, with the guide download. */
export function thanksPage(project: Project, firstName: string): string {
  const title = project.bundle?.title ?? 'The guide';
  const company = project.intake.companyName;
  const { palette: p, type } = designSystemFor(project.brand, project.intake.primaryColor);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)} — ${escape(company)}</title>
<style>${type.css}</style><style>body{margin:0;font-family:${type.textStack};background:${p.paper};color:${p.ink};display:grid;min-height:100vh;place-items:center}main{max-width:560px;padding:48px 28px;text-align:center}h1{font-family:${type.displayStack};font-weight:${type.displayWeight};letter-spacing:${type.displayTracking};font-size:40px;line-height:1.1;margin:0 0 16px}p{color:${p.muted};font-size:17px;line-height:1.6;margin:0 0 28px}a.button{display:inline-block;padding:16px 26px;border-radius:6px;background:${p.accent};color:${p.onAccent};font-weight:600;text-decoration:none}small{display:block;margin-top:22px;color:${p.muted}}</style></head>
<body><main><h1>Here is your guide, ${escape(firstName)}.</h1><p>${escape(title)} is ready to read. We will also send a short note now and then with the ideas behind it.</p><a class="button" href="${escape(guideBase(project))}/guide.pdf">Download the guide (PDF)</a><small>${escape(company)}</small></main></body></html>`;
}

export function guideBase(project: Project): string {
  return `${config.guideBaseUrl}/${project.guideSlug ?? ''}`;
}

export function guidePdfName(project: Project): string {
  return `${slugify(project.bundle?.title ?? project.intake.companyName)}.pdf`;
}
