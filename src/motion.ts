import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import { displayQuote, escapeHtml, unitRatio, type DesignSystem } from './design.js';
import { audioEnvelope, encodeJpegFrames, ffmpegAvailable, probeUpload, verticalVersion } from './media.js';
import { parseTranscriptSegments } from './quality.js';
import { collectClipQuotes, guestSpeaker, MOTION_QUOTE_MAX_WORDS, quoteKey, rankSpokenQuotes, referencedSpeaker } from './quote-quality.js';
import { locateSpokenQuote, type SpokenQuote } from './speaker-clips.js';
import { expertParts, loadDocument, socialDocument, SOCIAL_HEIGHT, SOCIAL_WIDTH } from './social.js';
import { effectiveLayout, type CampaignBundle, type Project, type VideoArtifact } from './types.js';

export const MOTION_FPS = 30;
const MAX_CLIPS = 2;

export type MotionSpec =
  | { kind: 'stat'; setup: string; value: string; label: string; payoff: string; timestamp: string }
  | { kind: 'quote'; quote: string; timestamp?: string; voice?: Voice; speaker?: string };

/** The speaker saying the quote: where it is in the recording, when each displayed word lands, and its loudness per frame. */
interface Voice { spoken: SpokenQuote; offset: number; times: number[]; envelope: number[] }

/** Seconds of animation before the voice starts. */
const VOICE_LEAD = 0.7;

/** Clips alternate between the dark and the paper world of the brand, so a feed of them does not look like one template. */
export type SceneTheme = 'dark' | 'paper';
export function sceneTheme(spec: MotionSpec): SceneTheme {
  return spec.kind === 'quote' ? 'paper' : 'dark';
}

/**
 * Chooses the clips from content that already passed the source checks: one guide figure
 * (verified near its timestamp) and the strongest standalone spoken line. Nothing new is written.
 * The figure's own pull quote is skipped so the two clips are different moments.
 */
export function planMotionClips(bundle: CampaignBundle, options?: { transcript?: string; expertName?: string }): MotionSpec[] {
  const specs: MotionSpec[] = [];
  const statSection = bundle.sections.find((section) => effectiveLayout(section) === 'stat' && section.stat);
  if (statSection?.stat) {
    specs.push({ kind: 'stat', setup: statSection.stat.context, value: statSection.stat.value, label: statSection.stat.label, payoff: statSection.title, timestamp: statSection.stat.sourceTimestamp });
  }
  const statQuote = statSection?.pullQuote ? quoteKey(statSection.pullQuote) : '';
  const segments = options?.transcript ? parseTranscriptSegments(options.transcript) : undefined;
  const quotes = rankSpokenQuotes(
    collectClipQuotes(bundle).filter((candidate) => !statQuote || quoteKey(candidate.quote) !== statQuote),
    { segments, expertName: options?.expertName, maxWords: MOTION_QUOTE_MAX_WORDS },
  );
  for (const quote of quotes) {
    if (specs.length >= MAX_CLIPS) break;
    const speaker = guestSpeaker(quote.speaker || referencedSpeaker(bundle, quote.quote), options?.expertName);
    specs.push({ kind: 'quote', quote: quote.quote, timestamp: quote.timestamp, ...(speaker ? { speaker } : {}) });
  }
  return specs.slice(0, MAX_CLIPS);
}

export async function renderMotionClips(browser: Browser, project: Project, design: DesignSystem, directory: string): Promise<{ clips: VideoArtifact[]; notes: string[] }> {
  if (!project.bundle) return { clips: [], notes: [] };
  const specs = planMotionClips(project.bundle, { transcript: project.transcript, expertName: project.intake.expertName });
  if (!specs.length) return { clips: [], notes: ['No verified figure or pull quote suitable for a motion clip.'] };
  if (!(await ffmpegAvailable())) return { clips: [], notes: ['Motion clips skipped: ffmpeg is not installed on this server.'] };
  const outDir = path.join(directory, 'motion');
  await mkdir(outDir, { recursive: true });
  const clips: VideoArtifact[] = [];
  const notes: string[] = [];
  // With the recording uploaded, the quote clip carries the speaker's own voice under the words.
  const recording = project.sourceFile ? await probeUpload(project.sourceFile).catch(() => undefined) : undefined;
  for (const spec of specs) {
    if (spec.kind !== 'quote' || !recording?.hasAudio || !project.sourceFile) continue;
    try {
      const spoken = await locateSpokenQuote(project, spec.quote, spec.timestamp, recording.durationSeconds, path.join(outDir, '.work'));
      if (spoken) {
        const shown = displayQuote(spec.quote).split(/\s+/).filter(Boolean).length;
        spec.voice = {
          spoken,
          offset: VOICE_LEAD,
          times: wordTimes(spoken, shown),
          envelope: await audioEnvelope(project.sourceFile, spoken.start, spoken.end - spoken.start, MOTION_FPS),
        };
      }
    } catch (error) {
      notes.push(`The quote clip uses no voice: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await rm(path.join(outDir, '.work'), { recursive: true, force: true });
  const page = await browser.newPage({ viewport: { width: SOCIAL_WIDTH, height: SOCIAL_HEIGHT }, deviceScaleFactor: 1 });
  try {
    for (const [index, spec] of specs.entries()) {
      const name = `${spec.kind === 'stat' ? 'figure' : 'quote'}-clip-${String(index + 1).padStart(2, '0')}`;
      const file = path.join(outDir, `${name}.mp4`);
      const partial = path.join(outDir, `.${name}.partial.mp4`);
      const poster = path.join(outDir, `${name}.poster.jpg`);
      try {
        const theme = sceneTheme(spec);
        await loadDocument(page, socialDocument(design, sceneHtml(project, design, spec, theme), SCENE_CSS));
        const duration = await page.evaluate(() => (window as unknown as { setupScene: () => number }).setupScene());
        const frames = Math.round(duration * MOTION_FPS);
        const voice = spec.kind === 'quote' ? spec.voice : undefined;
        const encoder = encodeJpegFrames(partial, MOTION_FPS, voice && project.sourceFile ? { file: project.sourceFile, start: voice.spoken.start, duration: voice.spoken.end - voice.spoken.start, delay: voice.offset } : undefined);
        try {
          for (let frame = 0; frame < frames; frame += 1) {
            await page.evaluate((t) => (window as unknown as { renderFrame: (time: number) => void }).renderFrame(t), frame / MOTION_FPS);
            await encoder.write(await page.screenshot({ type: 'jpeg', quality: 92 }));
          }
          await encoder.finish();
        } catch (error) {
          encoder.abort();
          throw error;
        }
        // Only a complete file ever gets the final name, so a failed clip never reaches the delivery zip.
        await rename(partial, file);
        await writeFile(poster, await page.screenshot({ type: 'jpeg', quality: 85 }));
        const background = theme === 'paper' ? design.palette.paper : design.palette.dark;
        const vertical = path.join(outDir, `${name}-9x16.mp4`);
        await verticalVersion(file, vertical, background).catch((error: unknown) => notes.push(`9:16 version of motion clip ${index + 1} failed: ${error instanceof Error ? error.message : String(error)}`));
        clips.push({ file, poster, kind: spec.kind, durationSeconds: frames / MOTION_FPS, title: spec.kind === 'stat' ? `${spec.value} ${spec.label}` : displayQuote(spec.quote), background, ...(await exists(vertical) ? { vertical } : {}), ...(voice ? { voiced: true, sourceStart: voice.spoken.start, sourceEnd: voice.spoken.end } : {}) });
      } catch (error) {
        await rm(partial, { force: true });
        notes.push(`Motion clip ${index + 1} could not be rendered: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await page.close();
  }
  return { clips, notes };
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false);
}

/** When each displayed word should appear: on the spoken word it corresponds to, proportionally when the counts differ. */
export function wordTimes(spoken: SpokenQuote, shown: number): number[] {
  const words = spoken.words;
  if (!words.length || !shown) return [];
  return Array.from({ length: shown }, (_, i) => words[Math.min(words.length - 1, Math.round((i * words.length) / shown))]?.start ?? 0);
}

const SCENE_CSS = `
.stage{position:relative;width:${SOCIAL_WIDTH}px;height:${SOCIAL_HEIGHT}px;overflow:hidden;background:var(--dark);color:var(--on-dark)}
.theme-paper{--dark:var(--paper);--on-dark:var(--ink);--accent-on-dark:var(--accent-text);--muted-on-dark:var(--muted);--rule-on-dark:var(--rule)}
.glow{position:absolute;inset:0;background:radial-gradient(900px 560px at 86% 42%,color-mix(in srgb,var(--accent-on-dark) 16%,transparent),transparent 62%)}
.abs{position:absolute;left:96px;right:96px}
.topbar{top:96px;display:flex;justify-content:space-between;color:var(--muted-on-dark)}
.topbar b{color:var(--on-dark);font-weight:600}
.topline{top:152px;height:3px;background:var(--accent-on-dark);transform-origin:left}
.w{display:inline-block;white-space:pre;will-change:transform,opacity}
.setup{top:232px;max-height:300px;font-size:80px;line-height:1.1}
.grid{top:660px;left:96px;right:auto;display:grid;gap:12px}
.sq{border-radius:4px;box-shadow:inset 0 0 0 2px var(--rule-on-dark)}
.stats{position:absolute;top:640px;right:72px}
.stat .n{font-family:var(--font-display);font-weight:600;font-size:118px;line-height:1;letter-spacing:-.03em;font-variant-numeric:lining-nums tabular-nums}
.stat .of{margin-top:6px;font-family:var(--font-display);font-size:48px;line-height:1.1;color:var(--accent-on-dark)}
.stat .t{margin-top:18px;font:500 31px/1.3 var(--font-text);color:var(--muted-on-dark)}
.big{top:600px;text-align:left}
.big .n{max-height:300px;font-size:250px;line-height:1;color:var(--accent-on-dark)}
.big .t{margin-top:22px;max-height:160px;font-size:44px;line-height:1.28;color:var(--on-dark);font-family:var(--font-text);font-weight:500}
.payoff{top:420px;max-height:420px;font-size:96px;line-height:1.06}
.underline{left:96px;right:auto;height:6px;background:var(--accent-on-dark);transform-origin:left;border-radius:3px}
.mark{top:200px;font-family:var(--font-display);font-size:300px;line-height:1;height:200px;color:var(--accent-on-dark);transform-origin:20% 70%}
.quote{top:430px;max-height:520px;font-size:84px;line-height:1.1}
.voicewave{top:250px;left:330px;height:120px;display:flex;align-items:center;gap:8px}
.voicewave i{flex:1;height:100%;border-radius:6px;background:var(--accent-on-dark);transform-origin:center;opacity:.9}
.voicetag{top:392px;left:330px;color:var(--muted-on-dark)}
.source{top:1010px;display:flex;align-items:center;gap:14px;color:var(--muted-on-dark)}
.source i{width:12px;height:12px;border-radius:50%;background:var(--accent-on-dark)}
.footline{top:1068px;height:2px;background:var(--rule-on-dark);transform-origin:left}
.foot{top:1108px;display:flex;justify-content:space-between;align-items:center}
.who strong{display:block;font:600 38px/1.2 var(--font-text)}
.who span{display:block;margin-top:8px;font:500 28px/1.3 var(--font-text);color:var(--muted-on-dark)}
.chip{padding:22px 28px;border:2px solid var(--accent-on-dark);border-radius:6px;color:var(--accent-on-dark);font:600 28px/1 var(--font-text)}
`;

function sceneHtml(project: Project, design: DesignSystem, spec: MotionSpec, theme: SceneTheme = 'dark'): string {
  // A guest's words are credited to the guest, never to the client's expert.
  const expert = spec.kind === 'quote' && spec.speaker ? { name: spec.speaker, role: `Guest on ${project.intake.companyName}'s ${project.intake.sourceType}` } : expertParts(project);
  const sourceType = project.intake.sourceType;
  const cta = project.bundle?.landingPage.buttonLabel || 'Get the guide';
  const chrome = `
    <div class="abs topbar label" id="top"><span><b>${escapeHtml(project.intake.companyName)}</b></span><span>From the ${escapeHtml(sourceType)}</span></div>
    <div class="abs topline" id="topline"></div>
    <div class="abs source label" id="source"><i></i><span>Source · ${escapeHtml(sourceType)}${spec.timestamp ? ` ${escapeHtml(spec.timestamp)}` : ''}</span></div>
    <div class="abs footline" id="footline"></div>
    <div class="abs foot" id="foot"><div class="who"><strong>${escapeHtml(expert.name)}</strong>${expert.role ? `<span>${escapeHtml(expert.role)}</span>` : ''}</div><div class="chip">${escapeHtml(cta)}</div></div>`;
  const words = (text: string) => escapeHtml(text).split(/\s+/).map((word) => `<span class="w">${word} </span>`).join('');
  const body = spec.kind === 'stat' ? statBody(spec, words) : quoteBody(spec, words);
  return `<div class="stage theme-${theme}"><div class="glow"></div>${chrome}${body}</div><script>${SCENE_SCRIPT}\nwindow.SPEC=${scriptJson({ kind: spec.kind, ...(spec.kind === 'stat' ? { value: spec.value } : {}), ...(spec.kind === 'quote' && spec.voice ? { voice: { offset: spec.voice.offset, duration: spec.voice.spoken.end - spec.voice.spoken.start, times: spec.voice.times, env: spec.voice.envelope.map((v) => Math.round(v * 100) / 100) } } : {}), accent: theme === 'paper' ? design.palette.accent : design.palette.accentOnDark })};</script>`;
}

/** JSON that is safe inside an inline <script>: model text can never close the tag. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function statBody(spec: Extract<MotionSpec, { kind: 'stat' }>, words: (text: string) => string): string {
  const ratio = unitRatio(spec.value);
  const viz = ratio
    ? `<div class="abs grid" id="grid" data-of="${ratio.of}" data-total="${ratio.total}"></div>
       <div class="stats" id="stats"><div class="stat"><div class="n" id="counter">0</div><div class="of">of ${ratio.total}</div><div class="t">${escapeHtml(spec.label)}</div></div></div>`
    : `<div class="abs big" id="stats"><div class="n display fit" id="counter" data-max="250" data-min="120">${escapeHtml(spec.value)}</div><p class="t fit" data-max="44" data-min="30">${escapeHtml(spec.label)}</p></div>`;
  return `<div class="abs setup display fit" id="setup" data-max="80" data-min="52">${words(spec.setup)}</div>
    ${viz}
    <div class="abs payoff display fit" id="payoff" data-max="96" data-min="58">${words(spec.payoff)}</div>
    <div class="abs underline" id="underline"></div>`;
}

function quoteBody(spec: Extract<MotionSpec, { kind: 'quote' }>, words: (text: string) => string): string {
  const wave = spec.voice ? `<div class="abs voicewave" id="wave">${'<i></i>'.repeat(36)}</div><div class="abs voicetag label" id="voicetag">In their own words</div>` : '';
  return `<div class="abs mark" id="mark">“</div>${wave}<div class="abs quote display fit" id="quote" data-max="104" data-min="50">${words(displayQuote(spec.quote))}</div>`;
}

/** Runs in the page: deterministic, frame-addressable animation (no timers), so every render is identical. */
const SCENE_SCRIPT = String.raw`
var $=function(id){return document.getElementById(id)};
var clamp=function(v){return Math.min(1,Math.max(0,v))};
var p=function(t,s,d){return clamp((t-s)/d)};
var outCubic=function(x){return 1-Math.pow(1-x,3)};
var inOut=function(x){return x<.5?4*x*x*x:1-Math.pow(-2*x+2,3)/2};
var outExpo=function(x){return x===1?1:1-Math.pow(2,-10*x)};
var T={};
function hex(c){var m=c.replace('#','');return[parseInt(m.slice(0,2),16),parseInt(m.slice(2,4),16),parseInt(m.slice(4,6),16)]}
function words(el,t,start,stagger,dur,rise){if(!el)return;[].forEach.call(el.children,function(w,i){var k=outCubic(p(t,start+i*stagger,dur));w.style.opacity=k;w.style.transform='translateY('+((1-k)*rise)+'px)'})}
function fadeUp(el,t,start,dur,rise){if(!el)return;var k=outCubic(p(t,start,dur));el.style.opacity=k;el.style.transform='translateY('+((1-k)*(rise||24))+'px)'}
function counterParts(value){var m=value.match(/^(\D*?)(\d+(?:[.,]\d+)?)(.*)$/);if(!m)return null;var raw=m[2].replace(',','.');return{prefix:m[1],n:parseFloat(raw),decimals:(raw.split('.')[1]||'').length,suffix:m[3],sep:m[2].indexOf(',')>=0?',':'.'}}
window.setupScene=function(){
  var s=window.SPEC;
  if(s.kind==='stat'){
    var setupWords=$('setup').children.length;T.setupEnd=0.3+setupWords*0.07+0.55;
    T.vizStart=Math.max(2.0,T.setupEnd+0.1);T.exit=T.vizStart+3.9;T.payoff=T.exit+0.55;
    var payoffWords=$('payoff').children.length;T.payoffEnd=T.payoff+payoffWords*0.09+0.7;
    T.outro=T.payoffEnd+0.6;T.end=T.outro+2.3;
    var grid=$('grid');
    if(grid){var total=+grid.dataset.total,cols=Math.min(10,Math.max(4,Math.ceil(Math.sqrt(total*1.6)))),size=Math.min(64,Math.floor((500-(cols-1)*12)/cols));
      grid.style.gridTemplateColumns='repeat('+cols+','+size+'px)';
      for(var i=0;i<total;i++){var d=document.createElement('div');d.className='sq';d.style.width=d.style.height=size+'px';grid.appendChild(d)}
      $('stats').style.left=(96+cols*size+(cols-1)*12+56)+'px';}
    var pay=$('payoff');$('underline').style.top=(pay.offsetTop+pay.offsetHeight+38)+'px';$('underline').style.width='200px';
  } else {
    var qWords=$('quote').children.length,stagger=Math.max(0.06,Math.min(0.14,3.6/qWords));
    if(s.voice){T.quoteStart=s.voice.offset;T.quoteEnd=s.voice.offset+s.voice.duration;T.outro=Math.max(T.quoteEnd+0.3,5.2);T.end=T.outro+3.0;}
    else{T.quoteStart=0.55;T.stagger=stagger;T.quoteEnd=T.quoteStart+qWords*stagger+0.7;T.outro=Math.max(T.quoteEnd+0.9,5.2);T.end=T.outro+3.2;}
  }
  window.renderFrame(0);return T.end;
};
window.renderFrame=function(t){
  var s=window.SPEC;
  fadeUp($('top'),t,0,0.5,14);
  $('topline').style.transform='scaleX('+inOut(p(t,0.1,0.8))+')';
  if(s.kind==='stat'){
    var exit=inOut(p(t,T.exit,0.6));
    ['setup','grid','stats'].forEach(function(id){var el=$(id);if(el){el.style.opacity=1-exit;el.style.translate='0 '+(-60*exit)+'px'}});
    words($('setup'),t,0.3,0.07,0.55,46);
    var grid=$('grid');
    if(grid){var of=+grid.dataset.of,total=+grid.dataset.total,acc=hex(s.accent);
      [].forEach.call(grid.children,function(sq,i){var a=outCubic(p(t,T.vizStart+i*0.02,0.35));var f=outCubic(p(t,T.vizStart+0.8+i*0.025,0.35));
        sq.style.transform='scale('+(0.6+0.4*a)+')';sq.style.opacity=a*(1-exit);
        sq.style.background=i<of?'rgba('+acc.join(',')+','+f+')':'transparent'})}
    var stats=$('stats');var k=outCubic(p(t,T.vizStart+0.6,0.5));stats.style.opacity=k*(1-exit);stats.style.transform='translateY('+((1-k)*24)+'px)';
    var parts=counterParts(s.value),counter=$('counter');
    if(parts&&grid){var c=outExpo(p(t,T.vizStart+0.8,1.4));counter.textContent=String(Math.round(+grid.dataset.of*c))}
    else if(parts){var c2=outExpo(p(t,T.vizStart+0.5,1.4));counter.textContent=parts.prefix+(parts.n*c2).toFixed(parts.decimals).replace('.',parts.sep)+parts.suffix}
    words($('payoff'),t,T.payoff,0.09,0.7,54);
    $('underline').style.transform='scaleX('+inOut(p(t,T.payoffEnd-0.2,0.7))+')';
  } else {
    var m=outCubic(p(t,0.15,0.7));$('mark').style.opacity=m;$('mark').style.transform='scale('+(0.7+0.3*m)+')';
    if(s.voice){
      [].forEach.call($('quote').children,function(w,i){var k=outCubic(p(t,s.voice.offset+(s.voice.times[i]||0)-0.08,0.35));w.style.opacity=k;w.style.transform='translateY('+((1-k)*30)+'px)'});
      var bars=$('wave').children,n=bars.length,f=Math.round((t-s.voice.offset)*30),env=s.voice.env;
      var on=outCubic(p(t,0.2,0.5))*(1-p(t,T.quoteEnd+0.2,0.6));
      [].forEach.call(bars,function(b,i){var idx=f-(n-1-i)*2;var v=idx>=0&&idx<env.length?env[idx]:0;b.style.transform='scaleY('+Math.max(0.06,v*on)+')'});
      fadeUp($('voicetag'),t,0.3,0.5,10);$('voicetag').style.opacity=Math.min(+$('voicetag').style.opacity,1-p(t,T.quoteEnd+0.2,0.6));
    } else words($('quote'),t,T.quoteStart,T.stagger,0.6,50);
  }
  fadeUp($('source'),t,T.outro,0.6,16);
  $('footline').style.transform='scaleX('+inOut(p(t,T.outro+0.1,0.8))+')';
  fadeUp($('foot'),t,T.outro+0.3,0.7,20);
};`;
