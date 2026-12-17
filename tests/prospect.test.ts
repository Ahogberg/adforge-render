import { describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { generateProspectPreview } from '../src/ai.js';
import { sendProspectEmail } from '../src/outreach.js';
import { previewSample, previewSampleFiles, renderProspectPreview } from '../src/prospect-preview.js';
import { prospectInputSchema, type BrandProfile, type Project, type Prospect } from '../src/types.js';

const input = prospectInputSchema.parse({
  companyName: 'Signal Partners',
  website: 'https://example.com',
  contactName: 'Avery Stone',
  contactEmail: 'avery@example.com',
  role: 'Managing Partner',
  country: 'United Kingdom',
  sourceUrl: 'https://example.com/webinar',
  sourceTitle: 'How Expert Firms Build Trust',
  sourceSummary: 'Expert firms build trust when their useful internal knowledge becomes clear enough for a buyer to apply before a sales conversation.',
  offerHint: 'Growth advisory for specialist consulting firms',
});

const brand: BrandProfile = {
  title: 'Signal Partners', description: input.offerHint, logoUrl: '', primaryColor: '#C99B42',
  backgroundColor: '#ffffff', textColor: '#111111', fontFamily: 'Arial', borderRadius: '4px',
  voiceSample: 'Clear and direct advice for specialist firms.', sourceUrl: input.website,
};

describe('prospect generation', () => {
  it('creates a complete meeting-free Campaign Preview in demo mode', async () => {
    const result = await generateProspectPreview(input, brand);
    expect(result.qualification.score).toBeGreaterThanOrEqual(70);
    expect(result.preview.articleAngles).toHaveLength(3);
    expect(result.preview.linkedinHooks).toHaveLength(3);
    expect(result.preview.outreachBody).not.toMatch(/book a (call|meeting)/i);
    expect(result.preview.outreachBody).toContain('$499');
    expect(result.preview.outreachBody).toContain('$1,500/month');
    expect(result.preview.outreachBody).toMatch(/two recordings a month/i);
    expect(result.preview.outreachBody).not.toMatch(/\$500|one request at a time/i);
  });

  it('renders a private preview and blocks live email without operator approval', async () => {
    const generated = await generateProspectPreview(input, brand);
    const prospect: Prospect = {
      id: 'prospect-1', previewToken: 'private-token', input, status: 'preview-ready',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), mode: 'demo',
      brand, ...generated, events: [],
    };
    const html = renderProspectPreview(prospect);
    expect(html).toContain('Private campaign preview');
    expect(html).toContain('Afterword');
    expect(html).toContain('Thirteen finished assets');
    expect(html.toLowerCase()).toContain('--accent:#c99b42');
    const actions = [...html.matchAll(/data-placement="(\w+)" href="([^"]+)"/g)];
    expect(actions.map(match => match[1])).toEqual(['nav', 'hero', 'proof', 'end']);
    for (const match of actions) {
      const url = new URL(match[2]!.replaceAll('&amp;', '&'));
      expect(url.pathname).toBe('/apply');
      expect(url.searchParams.get('ref')).toBe(prospect.previewToken);
      expect(url.searchParams.get('episode')).toBe(input.sourceTitle);
      expect(url.searchParams.get('feed')).toBe(input.sourceUrl);
      expect(url.href).not.toContain(input.contactEmail);
    }
    const fallback = renderProspectPreview({ ...prospect, brand: undefined });
    expect(fallback.toLowerCase()).toContain('--accent:#1f4d3a');
    expect(html).toContain('$499');
    expect(html).toContain('two recordings a month');
    expect(html).not.toContain('$500');
    expect(html).not.toContain('One request at a time');
    await expect(sendProspectEmail(prospect)).rejects.toThrow('Operator approval');
  });

  it('validates an approved outreach as a dry run without provider credentials', async () => {
    const generated = await generateProspectPreview(input, brand);
    const prospect: Prospect = {
      id: 'prospect-2', previewToken: 'private-token-2', input, status: 'approved',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), mode: 'demo',
      brand, ...generated, approvedAt: new Date().toISOString(), events: [],
    };
    const result = await sendProspectEmail(prospect);
    expect(result.dryRun).toBe(true);
    expect(result.email.to).toBe('avery@example.com');
    expect(result.email.body).toContain('/preview/private-token-2');
    expect(result.email.body).toContain('/unsubscribe/private-token-2');
  });

  it('never sends cold outreach through Resend without the explicit opt-in', async () => {
    const generated = await generateProspectPreview(input, brand);
    const prospect: Prospect = {
      id: 'prospect-3', previewToken: 'private-token-3', input, status: 'approved',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), mode: 'demo',
      brand, ...generated, approvedAt: new Date().toISOString(), events: [],
    };
    const saved = { resendKey: config.resendKey, outreachFrom: config.outreachFrom, outreachViaResend: config.outreachViaResend };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      Object.assign(config, { resendKey: 're_test', outreachFrom: 'Afterword <hello@example.com>', outreachViaResend: false });
      const result = await sendProspectEmail(prospect);
      expect(result.dryRun).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      Object.assign(config, saved);
      fetchSpy.mockRestore();
    }
  });

  it('shows real guide pages and a 9:16 clip from an attached production, and serves nothing else', async () => {
    const generated = await generateProspectPreview(input, brand);
    const prospect: Prospect = {
      id: 'prospect-3', previewToken: 'tok-3', input, status: 'preview-ready',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), mode: 'demo',
      brand, ...generated, sampleProjectId: 'project-3', events: [],
    };
    const project = {
      artifacts: {
        pdf: '/s/guide.pdf', landingPage: '/s/landing.html', deliveryZip: '/s/delivery.zip',
        guidePages: ['/s/page-1.jpg', '/s/page-2.jpg', '/s/page-3.jpg', '/s/page-4.jpg'],
        mockups: { book: '/s/mockups/book.png', spread: '/s/mockups/spread.png', tablet: '/s/mockups/tablet.png' },
        motionClips: [{ file: '/s/stat.mp4', poster: '/s/stat.jpg', title: 'Figure', kind: 'stat', durationSeconds: 8 }],
        speakerClips: [{ file: '/s/speaker.mp4', poster: '/s/speaker.jpg', title: 'In their words', kind: 'speaker', durationSeconds: 40, voiced: true, vertical: '/s/speaker-9x16.mp4' }],
        postCards: ['/s/post-01.png', '/s/post-02.png', '/s/post-03.png'],
      },
      bundle: { linkedinPosts: [1, 2, 3].map((n) => ({ hook: `Hook ${n}`, body: `Body ${n}`, cta: `Cta ${n}` })) },
    } as unknown as Project;
    const sample = previewSample(project);
    expect(sample?.cover).toBe('/s/mockups/book.png');
    expect(sample?.pages).toEqual(['/s/page-2.jpg', '/s/page-3.jpg']);
    expect(sample?.clip).toMatchObject({ file: '/s/speaker-9x16.mp4', vertical: true });
    const files = previewSampleFiles(sample);
    expect(files).not.toContain('/s/guide.pdf');
    expect(files).not.toContain('/s/page-4.jpg');
    expect(files).toContain('/s/post-02.png');
    expect(files).not.toContain('/s/post-03.png');
    const html = renderProspectPreview(prospect, sample);
    expect(html).toContain('Already made from your episode.');
    expect(html).toContain('/preview/tok-3/sample/speaker-9x16.mp4');
    expect(html).toContain('/preview/tok-3/sample/book.png');
    expect(html).toContain('/preview/tok-3/sample/post-01.png');
    expect(html).toContain('Hook 2');
    expect(html.indexOf('data-placement="proof"')).toBeGreaterThan(html.indexOf('Hook 2'));
    expect(html).toContain('class="post-cta"');
    expect(html).not.toContain('sample/speaker.jpg"');
    expect(html).not.toContain('Hook 3');
    expect(previewSample({ artifacts: { pdf: '', landingPage: '', deliveryZip: '' } } as unknown as Project)).toBeUndefined();
  });
});
