import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import { displayDomain, escapeHtml, type DesignSystem } from './design.js';
import { ffmpegAvailable, probe, runFfmpeg, VERTICAL_HEIGHT, VERTICAL_WIDTH } from './media.js';
import { expertParts, loadDocument, socialDocument, SOCIAL_HEIGHT, SOCIAL_WIDTH } from './social.js';
import type { Project, ProjectArtifacts, VideoArtifact } from './types.js';

const FPS = 30;
const CARD_SECONDS = 3.5;
/** A speaker clip longer than this would turn the trailer into a second clip. */
const MAX_SPEAKER_SECONDS = 32;
const MAX_TOTAL_SECONDS = 58;

/** Order of the trailer: the figure hooks, the quote lands in their own voice, the speaker carries it, the card closes. */
export function planTrailer(artifacts: Pick<ProjectArtifacts, 'motionClips' | 'speakerClips'>): VideoArtifact[] {
  const motion = artifacts.motionClips ?? [];
  const parts: VideoArtifact[] = [];
  const figure = motion.find((clip) => clip.kind === 'stat');
  const quote = motion.find((clip) => clip.kind === 'quote' && clip.voiced) ?? motion.find((clip) => clip.kind === 'quote');
  if (figure) parts.push(figure);
  if (quote) parts.push(quote);
  // A speaker clip that replays the quote just heard would repeat itself; prefer one from elsewhere in the recording.
  const overlaps = (clip: VideoArtifact) => Boolean(quote?.sourceStart !== undefined && clip.sourceStart !== undefined && clip.sourceEnd !== undefined && quote.sourceEnd !== undefined && clip.sourceStart < quote.sourceEnd && quote.sourceStart < clip.sourceEnd);
  const speakers = (artifacts.speakerClips ?? []).filter((clip) => clip.durationSeconds <= MAX_SPEAKER_SECONDS).sort((a, b) => a.durationSeconds - b.durationSeconds);
  const speaker = speakers.find((clip) => !overlaps(clip));
  const used = parts.reduce((sum, clip) => sum + clip.durationSeconds, CARD_SECONDS);
  if (speaker && used + speaker.durationSeconds <= MAX_TOTAL_SECONDS) parts.push(speaker);
  return parts.length >= 2 ? parts : [];
}

export async function renderTrailer(browser: Browser, project: Project, design: DesignSystem, artifacts: ProjectArtifacts, directory: string): Promise<{ trailer?: VideoArtifact; notes: string[] }> {
  const parts = planTrailer(artifacts);
  if (!parts.length) return { notes: ['No episode trailer: it needs at least two clips.'] };
  if (!(await ffmpegAvailable())) return { notes: ['Episode trailer skipped: ffmpeg is not installed on this server.'] };
  const outDir = path.join(directory, 'trailer');
  const card = path.join(outDir, 'closing-card.png');
  const file = path.join(outDir, 'episode-trailer.mp4');
  const partial = path.join(outDir, '.episode-trailer.partial.mp4');
  const poster = path.join(outDir, 'episode-trailer.poster.jpg');
  await mkdir(outDir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: SOCIAL_WIDTH, height: SOCIAL_HEIGHT }, deviceScaleFactor: 1 });
  try {
    const cover = artifacts.guidePages?.[0];
    const coverData = cover ? `data:image/jpeg;base64,${(await readFile(cover)).toString('base64')}` : '';
    await loadDocument(page, socialDocument(design, closingCardHtml(project, coverData), CARD_CSS));
    await page.screenshot({ path: card });
  } finally {
    await page.close();
  }
  try {
    const vertical = path.join(outDir, 'episode-trailer-9x16.mp4');
    await concatenate(parts, card, partial, { width: SOCIAL_WIDTH, height: SOCIAL_HEIGHT });
    await rename(partial, file);
    // The 9:16 cut extends each part in its own background, so the switch between dark and paper reads as a cut, not a frame.
    const verticalMade = await concatenate(parts, card, partial, { width: VERTICAL_WIDTH, height: VERTICAL_HEIGHT, cardColor: design.palette.paper, fallback: design.palette.dark })
      .then(() => rename(partial, vertical)).then(() => true, () => false);
    await runFfmpeg(['-i', card, '-q:v', '3', poster]);
    const info = await probe(file);
    return {
      trailer: { file, poster, kind: 'trailer', title: `Episode trailer · ${project.bundle?.title ?? project.intake.companyName}`, durationSeconds: Math.round(info.durationSeconds * 10) / 10, background: design.palette.paper, ...(verticalMade ? { vertical } : {}), voiced: parts.some((part) => part.voiced || part.kind === 'speaker' || part.kind === 'audiogram') },
      notes: verticalMade ? [] : ['The 9:16 trailer could not be rendered.'],
    };
  } catch (error) {
    await rm(partial, { force: true });
    return { notes: [`Episode trailer could not be rendered: ${error instanceof Error ? error.message : String(error)}`] };
  } finally {
    await rm(card, { force: true });
  }
}

async function concatenate(parts: VideoArtifact[], card: string, output: string, frame: { width: number; height: number; cardColor?: string; fallback?: string }): Promise<void> {
  const pad = (color: string | undefined) => `0x${(color ?? frame.fallback ?? '#000000').replace('#', '')}`;
  const args: string[] = [];
  for (const part of parts) args.push('-i', part.file);
  args.push('-loop', '1', '-framerate', String(FPS), '-t', String(CARD_SECONDS), '-i', card);
  args.push('-f', 'lavfi', '-t', String(CARD_SECONDS), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  const filters: string[] = [];
  const streams: string[] = [];
  parts.forEach((_, i) => {
    filters.push(`[${i}:v]scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease,pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2:color=${pad(parts[i]?.background)},setsar=1,fps=${FPS},format=yuv420p[v${i}]`);
    filters.push(`[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo[a${i}]`);
    streams.push(`[v${i}][a${i}]`);
  });
  const c = parts.length;
  filters.push(`[${c}:v]scale=${frame.width}:${frame.height}:force_original_aspect_ratio=decrease,pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2:color=${pad(frame.cardColor)},setsar=1,fps=${FPS},format=yuv420p,fade=t=in:st=0:d=0.45[v${c}]`);
  filters.push(`[${c + 1}:a]aformat=sample_rates=48000:channel_layouts=stereo[a${c}]`);
  streams.push(`[v${c}][a${c}]`);
  filters.push(`${streams.join('')}concat=n=${c + 1}:v=1:a=1[vout][aout]`);
  args.push('-filter_complex', filters.join(';'), '-map', '[vout]', '-map', '[aout]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output);
  await runFfmpeg(args);
}

const CARD_CSS = `
.card{position:relative;width:${SOCIAL_WIDTH}px;height:${SOCIAL_HEIGHT}px;overflow:hidden;background:var(--paper);color:var(--ink)}
.glow{position:absolute;inset:0;background:radial-gradient(900px 600px at 50% 46%,color-mix(in srgb,var(--accent) 12%,transparent),transparent 65%)}
.card .top{position:absolute;left:92px;right:92px;top:88px}
.stage{position:absolute;left:0;right:0;top:170px;height:700px;perspective:2000px;display:grid;place-items:center}
.tablet{width:430px;height:600px;border-radius:34px;background:#141414;padding:18px;transform:rotateX(10deg) rotateY(-14deg) rotateZ(3deg);box-shadow:30px 50px 70px rgba(40,30,20,.28),inset 0 0 0 2px #2b2b2b}
.screen{width:100%;height:100%;border-radius:18px;background:var(--dark) center/cover no-repeat;position:relative;overflow:hidden}
.screen:after{content:'';position:absolute;inset:0;background:linear-gradient(120deg,rgba(255,255,255,.16),rgba(255,255,255,0) 42%)}
.copy{position:absolute;left:92px;right:92px;top:900px}
.copy h2{max-height:190px;font-size:66px;line-height:1.08}
.row{position:absolute;left:92px;right:92px;bottom:96px;display:flex;justify-content:space-between;align-items:center}
.chip{display:inline-flex;align-items:center;gap:16px;padding:26px 34px;border-radius:8px;background:var(--accent);color:var(--on-accent);font:650 32px/1 var(--font-text)}
.who strong{display:block;font:600 32px/1.2 var(--font-text)}
.who span{display:block;margin-top:6px;font:500 24px/1.3 var(--font-text)}
`;

function closingCardHtml(project: Project, coverData: string): string {
  const expert = expertParts(project);
  const cta = project.bundle?.landingPage.buttonLabel || 'Get the guide';
  return `<section class="card"><div class="glow"></div>
    <div class="top"><span class="label">${escapeHtml(project.intake.companyName)}</span><span class="label muted">The full guide</span></div>
    <div class="stage"><div class="tablet"><div class="screen" style="${coverData ? `background-image:url('${coverData}')` : ''}"></div></div></div>
    <div class="copy"><h2 class="display fit" data-max="66" data-min="44">${escapeHtml(project.bundle?.title ?? '')}</h2></div>
    <div class="row"><div class="who"><strong>${escapeHtml(expert.name)}</strong><span class="muted">${escapeHtml(displayDomain(project.intake.website))}</span></div><span class="chip">${escapeHtml(cta)} →</span></div>
  </section>`;
}
