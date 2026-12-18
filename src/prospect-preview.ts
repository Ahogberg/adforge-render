import path from 'node:path';
import { designSystemFor, waveformSvg } from './design.js';
import { config } from './config.js';
import type { Worksheet, Project, Prospect, VideoArtifact } from './types.js';

/** The real pieces of a finished production shown on a Campaign Preview. */
export interface PreviewSample {
  sections?: Worksheet['sections'];
  cover?: string;
  pages: string[];
  clip?: { file: string; poster: string; title: string; vertical: boolean };
  /** Two finished LinkedIn posts: the visual plus the copy that goes with it. */
  posts: Array<{ card?: string; hook: string; body: string; cta: string }>;
}

/** Picks the guide cover, two inner pages and one clip (9:16 when there is one) from the prospect's sample production. */
export function previewSample(project: Project | undefined): PreviewSample | undefined {
  const artifacts = project?.artifacts;
  const guidePages = artifacts?.guidePages ?? [];
  if (!artifacts || !guidePages.length) return undefined;
  const videos: VideoArtifact[] = [...(artifacts.speakerClips ?? []), ...(artifacts.motionClips ?? []), ...(artifacts.trailer ? [artifacts.trailer] : [])];
  const video = videos.find((item) => item.vertical && item.voiced) ?? videos.find((item) => item.vertical) ?? videos[0];
  return {
    cover: artifacts.mockups?.book ?? guidePages[0],
    pages: guidePages.slice(1, 3),
    clip: video ? { file: video.vertical ?? video.file, poster: video.poster, title: video.title, vertical: Boolean(video.vertical) } : undefined,
    posts: (project?.bundle?.linkedinPosts ?? []).slice(0, 2).map((post, index) => ({ card: artifacts.postCards?.[index], hook: post.hook, body: post.body, cta: post.cta })),
  };
}

/** Every file the Campaign Preview may serve; nothing else from the production is reachable. */
export function previewSampleFiles(sample: PreviewSample | undefined): string[] {
  if (!sample) return [];
  return [sample.cover, ...sample.pages, sample.clip?.file, sample.clip?.poster, ...sample.posts.map((post) => post.card)].filter((file): file is string => Boolean(file));
}

export type PreviewAction = 'apply' | 'checkout' | 'paid' | 'unavailable' | 'pending';

/** Links and credit copy for the paid preview. Absent before payment. */
export interface PreviewHandoff {
  reviewUrl?: string;
  membershipUrl?: string;
  /** Mention the 14-day $499 credit. The window has not closed. */
  credit?: boolean;
}

export function renderProspectPreview(prospect: Prospect, sample?: PreviewSample, state: PreviewAction = 'apply', handoff?: PreviewHandoff): string {
  if (!prospect.preview || !prospect.qualification) throw new Error('Campaign Preview is not ready');
  const preview = prospect.preview;
  const { palette, type, cssVariables } = designSystemFor(prospect.brand);
  const company = escapeHtml(prospect.input.companyName);
  const source = new URL(prospect.input.sourceUrl);
  const params = new URLSearchParams({ ref: prospect.previewToken });
  const publicLink = ['https:', 'http:'].includes(source.protocol) && !source.username && !source.password;
  if (publicLink) params.set('feed', source.href);
  params.set('episode', prospect.input.sourceTitle);
  const applyUrl = escapeAttribute(`${config.marketingUrl.replace(/\/$/, '')}/apply?${params}`);
  const sourceTitle = escapeHtml(prospect.input.sourceTitle);
  const asset = (file: string) => `/preview/${encodeURIComponent(prospect.previewToken)}/sample/${encodeURIComponent(path.basename(file))}`;
  const checkout = `/preview/${encodeURIComponent(prospect.previewToken)}/checkout`;
  const notice = state === 'paid' ? 'Payment received.'
    : state === 'pending' ? 'We’re confirming your payment. Please don’t pay again.'
    : state === 'unavailable' ? 'Checkout is unavailable. Reply to your preview email for help.' : '';
  const action = (placement: string) => {
    if (notice) return '';
    if (state === 'checkout') return `<form method="post" action="${escapeAttribute(checkout)}">
      ${placement === 'nav' ? '<span class="nav-price">$499 once</span>' : ''}
      <button class="pilot" type="submit" data-placement="${placement}">Get my full campaign <span aria-hidden="true">→</span></button>
    </form>`;
    return `<a class="pilot" data-placement="${placement}" href="${applyUrl}">Request my free preview <span aria-hidden="true">→</span></a>`;
  };
  const nextStep = notice ? '' : `<aside class="next"><div><strong>Want the full campaign?</strong>
    <p>$499 for this episode. No subscription required.</p></div>${action('proof')}</aside>`;
  const hasSample = Boolean(sample?.pages.length || sample?.clip || sample?.posts.length);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${company} — Private campaign preview by Afterword</title>
<style>
  ${type.css}
  ${cssVariables}
  *{box-sizing:border-box}
  html{scroll-padding-top:90px}
  body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 var(--font-text);overflow-wrap:anywhere}
  h1,h2,h3,.next strong{margin:0;font:var(--display-weight) 1em/1.08 var(--font-display);letter-spacing:var(--display-tracking);text-wrap:balance}
  p{margin:0}a{color:var(--accent-text);text-underline-offset:3px}
  a:focus-visible,video:focus-visible{outline:3px solid currentColor;outline-offset:4px}
  .nav{position:sticky;top:0;z-index:2;background:var(--paper);border-bottom:1px solid var(--rule)}
  .bar,.hero,.section,.next{width:min(1120px,90%);margin:auto}
  .bar,.next{display:flex;align-items:center;justify-content:space-between;gap:14px}
  .bar{padding:12px 0}
  .logo{font:24px Georgia,serif}.logo b{color:var(--accent-text)}
  .logo small{font:13px var(--font-text);border-left:1px solid var(--rule);padding-left:18px;margin-left:18px;color:var(--muted)}
  .pilot{border:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:14px;text-decoration:none;background:var(--accent-text);color:white;padding:15px 23px;font:600 16px/1.3 var(--font-text);border-radius:6px;min-height:44px}
  .pilot:hover{background:var(--dark)}.pilot:focus-visible{outline-color:var(--ink)}
  .bar form{display:flex;align-items:center;gap:14px}
  .nav-price{font-size:14px;white-space:nowrap}
  .bar .pilot{font-size:14px;padding:10px 16px;background:transparent;border:1px solid var(--accent-text);color:var(--accent-text)}
  .bar .pilot:hover{background:var(--accent-text);color:white}
  .hero{padding:clamp(36px,6vw,84px) 0;display:grid;grid-template-columns:1.35fr 1fr;gap:7%;align-items:center}
  .hero>*{min-width:0}
  .eyebrow{display:flex;gap:12px;align-items:center;color:var(--accent-text);font-size:15px;font-weight:600}
  .eyebrow:before{content:'';flex:none;width:32px;height:3px;background:var(--accent)}
  h1{font-size:clamp(38px,4.4vw,64px);margin:18px 0}
  .why{font-size:18px;line-height:1.55}
  .hero .pilot{margin:26px 0 12px}
  .fine,.note,figcaption{font-size:14px;color:var(--muted)}
  .cover{background:var(--dark);color:var(--on-dark);border-top:8px solid var(--accent);border-radius:4px;padding:9%;box-shadow:0 20px 36px #16161622;display:grid;gap:30px}
  .cover svg{width:100%;height:auto}.cover h2{font-size:clamp(28px,3vw,42px);margin:12px 0}
  .cover small,.cover footer{color:var(--accent-on-dark);font-weight:600}
  .cover footer{padding-top:16px;border-top:1px solid var(--rule-on-dark)}
  .section{padding:clamp(40px,6vw,80px) 0;border-top:1px solid var(--rule)}
  .worksheet{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:18px}
  .worksheet article{background:var(--tint);padding:30px;border-top:4px solid var(--accent)}
  .worksheet b{color:var(--accent-text);letter-spacing:.1em;font-size:13px}
  .worksheet h3{font-size:27px;margin:20px 0 14px}
  .section-head{display:grid;grid-template-columns:1fr 1fr;gap:6%;margin-bottom:32px}
  .section h2{font-size:clamp(30px,3.8vw,48px)}
  .source{font:var(--display-weight) 24px/1.4 var(--font-display);border-left:4px solid var(--accent);padding:24px;background:var(--tint)}
  .grid,.bundle,.sample,.posts{display:grid;gap:18px}
  .grid{grid-template-columns:repeat(3,1fr)}.bundle{grid-template-columns:repeat(4,1fr)}
  .bundle div,.card,.post{background:white;border:1px solid var(--rule);border-radius:8px;overflow:hidden}
  .card,.bundle div,.post div{padding:24px}
  .card span,.bundle b,.post-cta{color:var(--accent-text);font-weight:600}
  .bundle b{display:block;font-size:30px}.card p,.post p,.note{margin-top:16px}
  .posts{grid-template-columns:repeat(2,1fr)}.post h3{font-size:24px}.post p{white-space:pre-line}
  .sample{grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));align-items:start}
  figure{margin:0}img,video{display:block;width:100%;height:auto}
  .sample img,.cover-shot img,video{border-radius:5px;box-shadow:0 12px 30px #18181819}
  video.tall{aspect-ratio:9/16;object-fit:cover}figcaption{margin-top:14px}
  .next{background:var(--tint);padding:28px;margin-bottom:48px;border-radius:8px}
  .next strong{font-size:26px}.next p{margin-top:6px}
  .plan-grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}
  .plan-grid .card b{display:block;margin:8px 0 0;color:var(--ink);font:var(--display-weight) 28px/1.15 var(--font-display)}
  .handoff .pilot{margin-top:18px}
  .cta{text-align:center;background:var(--dark);color:var(--on-dark);padding:75px 5%}
  .cta h2{font-size:clamp(34px,4vw,54px)}.cta p{max-width:620px;margin:18px auto 26px}
  .cta .pilot{background:var(--paper);color:var(--accent-text)}.cta .pilot:hover{background:white}.cta .pilot:focus-visible{outline-color:white}
  @media(max-width:760px){
    .bar form{gap:7px}.nav-price{font-size:12px}
    .logo small{display:none}.bar{gap:6px}.logo{font-size:20px}.bar .pilot{font-size:13px;padding:10px;gap:6px}
    .hero,.section-head,.grid,.posts,.sample,.plan-grid{grid-template-columns:minmax(0,1fr);gap:20px}
    .handoff .pilot{width:100%}
    .hero{gap:32px}.hero .pilot,.next .pilot{width:100%}.why{font-size:16px}
    .next{align-items:stretch;flex-direction:column;padding:20px}.bundle{grid-template-columns:repeat(2,1fr);gap:10px}.bundle div{padding:14px}
  }
  @media(max-width:380px){.nav-price{display:none}}
</style></head>
<body>
  <nav class="nav"><div class="bar"><div class="logo">Afterword<b>.</b><small>Private campaign preview</small></div>${state === 'paid' ? '<strong>Paid</strong>' : action('nav')}</div></nav>
  <main>
    <section class="hero">
      <div>
        <div class="eyebrow">Prepared for ${company}</div>
        <h1>${escapeHtml(preview.campaignAngle)}</h1>
        <p class="why">${escapeHtml(preview.whyNow)}</p>
        ${action('hero')}
        <p class="fine">${notice || (state === 'checkout' ? '$499 once, no subscription required. Review your campaign within 72 hours.' : 'No payment required. Decide after you see the free sample.')}</p>
      </div>
      ${sample?.cover ? `<aside class="cover-shot"><img src="${escapeAttribute(asset(sample.cover))}" alt="${escapeAttribute(preview.guideTitle)}"></aside>` : `
      <aside class="cover">
        <div><small>${company}</small><h2>${escapeHtml(preview.guideTitle)}</h2><p>${escapeHtml(preview.guideSubtitle)}</p></div>
        ${waveformSvg(preview.guideTitle, { width: 360, height: 94, color: palette.accentOnDark })}
        <footer>Field guide · Concept preview</footer>
      </aside>`}
    </section>
    ${sample && (sample.pages.length || sample.clip) ? sampleSection(sample, asset, prospect.input.sourceTitle) : ''}
    ${sample?.sections ? `<section class="section"><div class="section-head"><h2>Inside the guide</h2><p>${escapeHtml(preview.guideSubtitle)}</p></div>
    <div class="worksheet">${sample.sections.map((s, i) => `<article><b>0${i + 1} / 03</b><h3>${escapeHtml(s.heading)}</h3><p>${escapeHtml(s.text)}</p></article>`).join('')}</div></section>` : ''}
    ${sample?.posts.length ? postsSection(sample, asset) : ''}
    ${hasSample ? nextStep : ''}
    <section class="section">
      <div class="section-head"><h2>From your episode</h2><p>${publicLink ? `<a href="${escapeAttribute(source.href)}" rel="noreferrer">${sourceTitle}</a>` : sourceTitle}</p></div>
      <div class="source">${escapeHtml(preview.sourceMoment)}</div>
    </section>
    <section class="section">
      <div class="section-head"><h2>Three publishing angles</h2><p>Here’s how we’d develop your central idea across the campaign.</p></div>
      <div class="grid">${preview.articleAngles.map((angle, index) => `<article class="card"><span>0${index + 1}</span><p>${escapeHtml(angle)}</p></article>`).join('')}</div>
    </section>
    ${hasSample ? '' : nextStep}
    <section class="section">
      <div class="section-head"><h2>One episode. Thirteen finished assets.</h2><p>Afterword checks the sources, edits the copy and designs each piece for ${company}. Unlimited revisions are included.</p></div>
      <div class="bundle"><div><b>01</b>Branded guide</div><div><b>08</b>LinkedIn posts</div><div><b>03</b>Follow-up emails</div><div><b>01</b>Landing page</div></div>
    </section>
    ${state === 'apply' || state === 'checkout' ? plansSection() : ''}
    ${state === 'paid' ? paidNext(handoff) : `<section class="cta">
      ${notice ? `<h2>${notice}</h2>` : `<h2>Your full campaign for $499</h2>
      <p>${state === 'checkout'
        ? sample?.sections ? 'We’ll use the published episode notes and the worksheet above to build your campaign. After checkout, we’ll email a private review link within 72 hours. You decide what goes live.' : 'We already have your episode. After checkout, we’ll finish your campaign and email you a private review link within 72 hours. You decide what goes live.'
        : 'Apply with your episode details. We’ll reply within 24 hours to confirm the direction and request the recording or transcript. Once we have your payment and complete brief, you’ll get a private review link within 72 hours.'}</p>
      ${action('end')}
      <p>The first campaign is a one-time purchase. An optional $1,500/month membership covers two recordings a month. Cancel anytime.</p>
      <a style="color:inherit" href="${escapeAttribute(config.marketingUrl)}/terms">Campaign terms and refund policy</a>`}
    </section>`}
  </main>
  ${state === 'pending' ? `<script>
    let attempts = 0;
    async function checkPayment() {
      try {
        const response = await fetch('?paymentStatus=1', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        if (response.ok && (await response.json()).paid === true) {
          location.reload();
          return;
        }
      } catch { /* Retry temporary network errors. */ }
      if (++attempts < 20) setTimeout(checkPayment, 3000);
      else document.querySelector('.fine').textContent =
        'Still waiting for confirmation. Please refresh this page or reply to your preview email for help. Do not pay again.';
    }
    setTimeout(checkPayment, 2000);
  </script>` : ''}
</body></html>`;
}

function plansSection(): string {
  const credit = config.stripePilotCreditCoupon
    ? '<p>Your $499 is credited toward month 1 if you upgrade within 14 days of delivery.</p>'
    : '';
  return `<section class="section"><div class="section-head"><h2>What you pay</h2><p>$499 once, no subscription required. The membership is optional.</p></div>
    <div class="plan-grid">
      <article class="card"><span>This campaign</span><p><b>$499 once.</b> No subscription required.</p></article>
      <article class="card"><span>Optional next step</span><p><b>$1,500/month</b> for two recordings a month. Cancel anytime.</p>${credit}</article>
    </div></section>`;
}

function paidNext(handoff?: PreviewHandoff): string {
  const review = handoff?.reviewUrl
    ? `<p>Your campaign is ready. This private link is the same one in your email.</p><a class="pilot" href="${escapeAttribute(handoff.reviewUrl)}">Open your review</a>`
    : '<p>Payment received. We’re producing your campaign now and will email your private review link within 72 hours.</p>';
  const credit = handoff?.credit ? '<p>Your $499 is credited toward month 1 if you start within 14 days of your review link.</p>' : '';
  const membership = handoff?.membershipUrl
    ? `<div class="plan-grid"><article class="card"><span>Optional membership</span><p><b>$1,500/month</b> for two recordings a month. Cancel anytime.</p>${credit}<a class="pilot" href="${escapeAttribute(handoff.membershipUrl)}">Start membership · $1,500/month</a></article></div>`
    : '';
  return `<section class="section handoff"><div class="section-head"><h2>What happens next</h2>${review}</div>${membership}</section>`;
}


function sampleSection(sample: PreviewSample, asset: (file: string) => string, sourceTitle: string): string {
  const pages = sample.pages.map((page, index) => `<figure><img src="${escapeAttribute(asset(page))}" alt="Guide page ${index + 2}" loading="lazy"><figcaption>Guide · page ${index + 2}</figcaption></figure>`).join('');
  const clip = sample.clip ? `<figure>${sample.clip.vertical
    // The poster is the 4:5 frame; on the 9:16 player it would be cropped, so the clip shows its own first frame instead.
    ? `<video class="tall" src="${escapeAttribute(`${asset(sample.clip.file)}#t=0.5`)}" controls playsinline preload="metadata"></video>`
    : `<video src="${escapeAttribute(asset(sample.clip.file))}" poster="${escapeAttribute(asset(sample.clip.poster))}" controls playsinline preload="metadata"></video>`}<figcaption>${escapeHtml(sample.clip.title)}${sample.clip.vertical ? ' · 9:16 for Reels, Shorts and LinkedIn' : ''}</figcaption></figure>` : '';
  return `<section class="section"><div class="section-head"><h2>Already made from your episode.</h2><p>A private selection from <em>${escapeHtml(sourceTitle)}</em>.</p></div><div class="sample">${pages}${clip}</div><p class="note">Private sample prepared for you. Not published anywhere.</p></section>`;
}

function postsSection(sample: PreviewSample, asset: (file: string) => string): string {
  const posts = sample.posts.map((post, index) => `<article class="post">${post.card ? `<img src="${escapeAttribute(asset(post.card))}" alt="Visual for LinkedIn post ${index + 1}" loading="lazy">` : ''}<div><h3>${escapeHtml(post.hook)}</h3><p>${escapeHtml(post.body)}</p><p class="post-cta">${escapeHtml(post.cta)}</p></div></article>`).join('');
  return `<section class="section"><div class="section-head"><h2>Two of the eight LinkedIn posts.</h2><p>${sample.sections ? 'Two ways to introduce the guide to your audience.' : 'Written from the same episode, each with its own visual in your brand. Ready to publish as they are.'}</p></div><div class="posts">${posts}</div></section>`;
}

export function renderUnsubscribePage(companyName: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f6f2ea;color:#1c1b18;font-family:Arial;display:grid;place-items:center;min-height:100vh;text-align:center"><main><p style="font:22px Georgia,serif">Afterword<span style="color:#1f4d3a">.</span></p><h1>You are opted out.</h1><p style="color:#6b665c">We will not send further outreach to ${escapeHtml(companyName)} at this address.</p></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[character] ?? character);
}

function escapeAttribute(value: string): string { return escapeHtml(value); }
