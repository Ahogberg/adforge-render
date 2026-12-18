import path from 'node:path';
import { config } from './config.js';
import Handlebars from 'handlebars';
import { guidePageLive } from './guide-page.js';
import { nextPlan, pilotCredit, membershipTerms } from './stripe.js';
import type { Project, ProjectArtifacts, ProjectStatus, VideoArtifact } from './types.js';

/** Revisions per campaign. Unlimited by default (the membership promises unlimited revisions); set ADFORGE_CLIENT_REVISION_ROUNDS to cap it. */
const configuredRounds = Number(process.env.ADFORGE_CLIENT_REVISION_ROUNDS || 0);
export const CLIENT_REVISION_ROUNDS = Number.isFinite(configuredRounds) && configuredRounds > 0 ? Math.floor(configuredRounds) : Number.POSITIVE_INFINITY;

const STATUS_LABELS: Partial<Record<ProjectStatus, string>> = {
  'client-review': 'Ready for your review',
  revision: 'Revision in progress',
  approved: 'Approved',
};

const template = Handlebars.compile(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{{intake.companyName}} campaign review</title><style>
:root{--paper:#f6f2ea;--paper2:#efe9dd;--card:#fffdf8;--ink:#1c1b18;--ink2:#2f2c26;--muted:#6b665c;--muted2:#8a847a;--forest:#1f4d3a;--tint:#e4ece5;--rule:rgba(28,27,24,.14)}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font-family:Arial,sans-serif;-webkit-font-smoothing:antialiased}.top{height:76px;padding:0 clamp(20px,5vw,64px);display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--rule)}.brand{font:400 23px Georgia,serif}.brand b{color:var(--forest)}.status{color:var(--muted);font-size:13px}.wrap{max-width:1240px;margin:auto;padding:52px clamp(20px,5vw,64px) 100px}h1{max-width:850px;margin:0;font:400 clamp(40px,5vw,68px)/1.05 Georgia,serif;letter-spacing:-.02em}.lead{max-width:760px;margin:22px 0 48px;color:var(--muted);font-size:17px;line-height:1.65}.workspace{display:grid;grid-template-columns:minmax(0,1fr) 330px;border:1px solid var(--rule);border-radius:8px;background:var(--card);box-shadow:0 30px 80px rgba(60,50,30,.12);overflow:hidden}.document{padding:42px clamp(24px,4vw,56px)}.campaign-meta{padding-bottom:25px;border-bottom:1px solid var(--rule);display:flex;justify-content:space-between;gap:20px;color:var(--muted2);font-size:13px}.intro{padding:36px 0 28px}.intro h2,.section h2{margin:7px 0 16px;font:400 28px/1.2 Georgia,serif}.intro p,.section p{color:var(--ink2);font-size:15px;line-height:1.72;white-space:pre-line}.section{padding:30px 0;border-top:1px solid var(--rule)}.section small,.eyebrow{color:var(--muted2);font-size:12px}.quote{padding:15px 18px;background:var(--tint);border-left:3px solid var(--forest);font:italic 17px/1.55 Georgia,serif!important}.quote b{display:block;margin-top:7px;color:var(--forest);font:11px ui-monospace,monospace}.side{padding:28px 24px;background:#fbf8f1;border-left:1px solid var(--rule)}.side>div{position:sticky;top:24px}.score-card,.source-card,.actions{padding:22px;background:var(--card);border:1px solid var(--rule);border-radius:5px;margin-bottom:16px}.score{font:400 52px Georgia,serif;color:var(--forest)}.checks{display:grid;gap:9px;margin-top:12px}.checks p{margin:0;color:var(--muted);font-size:12px;line-height:1.4}.source-card p{margin:8px 0 0;color:var(--ink2);font-size:13px;line-height:1.55}.source-card time{color:var(--forest);font:11px ui-monospace,monospace}.actions textarea{width:100%;min-height:130px;margin:14px 0;padding:13px;background:var(--paper);border:1px solid var(--rule);border-radius:3px;color:var(--ink);font:14px/1.5 Arial;resize:vertical}.actions textarea:focus{outline:1px solid var(--forest);border-color:var(--forest)}.buttons{display:grid;gap:8px}.buttons button{min-height:44px;border:1px solid var(--rule);border-radius:3px;background:transparent;color:var(--ink);font-weight:700;cursor:pointer}.buttons .approve{background:var(--forest);color:var(--paper);border-color:var(--forest)}.actions>p{margin:11px 0 0;color:var(--muted2);font-size:11px;line-height:1.45;text-align:center}.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 8px;padding:18px 0 0}.tabs a{padding:8px 12px;border:1px solid var(--rule);border-radius:999px;color:var(--ink2);font-size:13px;text-decoration:none}.group{padding-top:34px;margin-top:34px;border-top:2px solid var(--ink)}.group>h2{margin:0 0 6px;font:400 32px/1.15 Georgia,serif}.group>.hint{margin:0 0 10px;color:var(--muted);font-size:14px}.asset{padding:24px 0;border-top:1px solid var(--rule)}.asset h3{margin:6px 0 12px;font:400 21px/1.3 Georgia,serif}.asset p{margin:0 0 10px;color:var(--ink2);font-size:15px;line-height:1.72;white-space:pre-line}.asset .cta{color:var(--forest);font-weight:700}.asset ul{margin:8px 0 12px;padding-left:20px;color:var(--ink2);line-height:1.7}.meta{color:var(--muted2);font-size:12px}.post-grid{display:grid;grid-template-columns:210px minmax(0,1fr);gap:24px;align-items:start}.post-card{width:100%;border-radius:4px;border:1px solid var(--rule);display:block}.strip{display:flex;gap:12px;overflow-x:auto;padding:8px 0 14px;scroll-snap-type:x mandatory}.strip img{width:230px;flex:none;border-radius:4px;border:1px solid var(--rule);scroll-snap-align:start}.videos{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:20px;margin-top:18px}.videos figure{margin:0}.videos video{width:100%;aspect-ratio:4/5;background:#111;border-radius:6px;display:block}.videos figcaption{margin-top:10px}.videos figcaption b{display:block;margin-top:4px;font:400 16px/1.35 Georgia,serif;color:var(--ink)}.file-link{display:inline-block;margin-top:6px;color:var(--forest);font-weight:700;font-size:14px}.preview-note{margin:14px 0 0;padding:10px 14px;background:var(--paper2);border-radius:4px;color:var(--muted);font-size:13px!important;line-height:1.5}.guide-pages{display:flex;gap:14px;overflow-x:auto;padding:16px 0 8px;scroll-snap-type:x mandatory}.guide-pages img{width:300px;flex:none;border-radius:3px;border:1px solid var(--rule);box-shadow:0 8px 22px rgba(60,50,30,.12);scroll-snap-align:start;user-select:none;-webkit-user-drag:none}.brief{margin:26px 0 8px;padding:24px 26px;background:var(--tint);border-left:3px solid var(--forest);border-radius:4px}.brief h2{margin:6px 0 10px;font:400 24px/1.25 Georgia,serif}.brief h3{margin:18px 0 8px;font:400 18px/1.3 Georgia,serif}.brief p,.brief li{color:var(--ink2);font-size:15px;line-height:1.65}.brief ol,.brief ul{margin:0;padding-left:20px;display:grid;gap:8px}.plan{width:100%;border-collapse:collapse;margin-top:12px;font-size:14px}.plan th{text-align:left;padding:8px 10px 8px 0;border-bottom:2px solid var(--ink);color:var(--muted2);font-size:11px;letter-spacing:.08em;text-transform:uppercase}.plan td{padding:10px 10px 10px 0;border-bottom:1px solid var(--rule);vertical-align:top;color:var(--ink2)}.plan td:first-child{white-space:nowrap;color:var(--muted)}.plan td span{display:block;color:var(--muted);font-size:13px;margin-top:2px}@media(max-width:520px){.plan td:first-child{white-space:normal}}.locked{padding:22px;background:var(--tint);border:1px solid var(--rule);border-radius:5px;color:var(--ink2);font-size:14px;line-height:1.55}@media(max-width:850px){.workspace{grid-template-columns:minmax(0,1fr)}.side{border-left:0;border-top:1px solid var(--rule)}.side>div{position:static}}@media(max-width:520px){.post-grid{grid-template-columns:1fr}.post-card{max-width:260px}.top{height:68px}.wrap{padding-top:36px}.campaign-meta{flex-direction:column}.document{padding-inline:20px}.side{padding:20px}}
.email-shot{display:block;width:100%;max-width:600px;margin-top:12px;border:1px solid var(--line, #e4dfd6);border-radius:4px}.readers{margin:0 0 18px}.mockups{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:0 0 18px}.mockups img{width:100%;display:block;border-radius:4px}.mockups img:first-child{grid-column:1/-1}.pay{padding:22px;background:var(--forest);color:var(--paper);border-radius:5px;margin-bottom:16px}.pay .eyebrow{color:var(--paper);opacity:.8}.pay p{margin:10px 0 16px;font-size:14px;line-height:1.55}.pay a{display:block;text-align:center;padding:13px 16px;background:var(--paper);color:var(--forest);border-radius:3px;font-weight:600;text-decoration:none}</style></head><body><header class="top"><span class="brand">Afterword<b>.</b> × {{intake.companyName}}</span><span class="status">{{statusLabel}}</span></header><main class="wrap">{{#if notice}}<p class="preview-note" role="status">{{notice}}</p>{{/if}}<h1>{{bundle.title}}</h1><p class="lead">{{bundle.subtitle}}</p><div class="workspace"><section class="document"><div class="campaign-meta"><span>{{pieceLabel}} · review draft</span><span>{{revisionLabel}}</span></div><nav class="tabs">{{#if brief}}<a href="#brief">Editorial brief</a>{{/if}}<a href="#guide">Premium guide</a><a href="#linkedin">8 LinkedIn posts</a><a href="#emails">3 emails</a><a href="#landing">Landing page</a>{{#if slides.length}}<a href="#carousel">LinkedIn carousel</a>{{/if}}{{#if videos.length}}<a href="#clips">Video clips</a>{{/if}}{{#if plan.length}}<a href="#plan">30-day plan</a>{{/if}}</nav>{{#if brief}}<div class="brief" id="brief"><span class="eyebrow">Editorial brief</span><h2>Why we chose this angle</h2><p>{{brief.angleRationale}}</p><h3>The strongest ideas in your recording</h3><ol>{{#each brief.strongestIdeas}}<li><b>{{idea}}</b> {{why}}</li>{{/each}}</ol>{{#if brief.leftOut.length}}<h3>Left out, on purpose</h3><ul>{{#each brief.leftOut}}<li><b>{{idea}}</b> {{why}}</li>{{/each}}</ul>{{/if}}{{#if briefPdf}}<a class="file-link" href="{{briefPdf}}" target="_blank" rel="noopener">Open the brief and plan (PDF)</a>{{/if}}</div>{{/if}}<div class="intro" id="guide"><span class="eyebrow">Campaign direction</span><h2>{{bundle.campaignAngle}}</h2><p>{{bundle.executiveSummary}}</p>{{#if guidePdf}}<a class="file-link" href="{{guidePdf}}" target="_blank" rel="noopener">Open the designed guide (PDF)</a>{{/if}}{{#unless paid}}<p class="preview-note">Review preview. Downloads and final files unlock once the pilot is paid.</p>{{/unless}}{{#if guidePages.length}}<div class="guide-pages" oncontextmenu="return false">{{#each guidePages}}<img src="{{this}}" alt="Guide page {{inc @index}}" loading="lazy" draggable="false">{{/each}}</div>{{/if}}</div>{{#each bundle.sections}}<article class="section"><small>{{eyebrow}}</small><h2>{{title}}</h2>{{#each body}}<p>{{this}}</p>{{/each}}{{#if pullQuote}}<p class="quote">“{{pullQuote}}”{{#if sourceTimestamp}}<b>Source {{sourceTimestamp}}</b>{{/if}}</p>{{/if}}</article>{{/each}}<article class="section"><small>Implementation checklist</small><ul>{{#each bundle.actionChecklist}}<li>{{this}}</li>{{/each}}</ul></article><div class="group" id="linkedin"><h2>LinkedIn posts</h2><p class="hint">Eight standalone posts built on the same argument.</p>{{#each posts}}<article class="asset"><span class="meta">Post {{inc @index}}</span>{{#if card}}<div class="post-grid"><img class="post-card" src="{{card}}" alt="Visual for post {{inc @index}}" loading="lazy"><div>{{/if}}<h3>{{hook}}</h3><p>{{body}}</p><p class="cta">{{cta}}</p>{{#if card}}</div></div>{{/if}}</article>{{/each}}</div><div class="group" id="emails"><h2>Email sequence</h2><p class="hint">Deliver, develop, invite: one job per email.</p>{{#each emails}}<article class="asset"><span class="meta">Email {{inc @index}} · preview text: {{preview}}</span>{{#if image}}<img class="email-shot" src="{{image}}" alt="Email {{inc @index}} as it arrives in the inbox" loading="lazy">{{else}}<h3>{{subject}}</h3><p>{{body}}</p><p class="cta">{{cta}}</p>{{/if}}</article>{{/each}}</div><div class="group" id="landing"><h2>Guide page</h2><p class="hint">{{#if guidePageUrl}}Live at <a href="{{guidePageUrl}}" target="_blank" rel="noopener">{{guidePageUrl}}</a>. Every sign-up is saved and you get the guide's readers as a list.{{else}}Hosted on its own page with a sign-up form once the pilot is paid and you approve the campaign. The copy, in labelled blocks:{{/if}}</p>{{#if guidePageUrl}}<div class="readers"><span class="meta">Readers so far: {{leadCount}}</span>{{#if leads.length}}<table class="plan"><thead><tr><th>Signed up</th><th>Name</th><th>Email</th></tr></thead><tbody>{{#each leads}}<tr><td>{{dateLabel}}</td><td>{{firstName}}</td><td>{{email}}</td></tr>{{/each}}</tbody></table>{{#if leadsCsv}}<a class="file-link" href="{{leadsCsv}}">Download every sign-up (.csv)</a>{{/if}}{{else}}<p class="hint">Sign-ups appear here as soon as the first reader downloads the guide.</p>{{/if}}</div>{{/if}}{{#if mockups.length}}<div class="mockups">{{#each mockups}}<img src="{{this}}" alt="Guide mockup {{inc @index}}" loading="lazy">{{/each}}</div>{{/if}}<article class="asset"><span class="meta">Eyebrow</span><p>{{bundle.landingPage.eyebrow}}</p><span class="meta">Headline</span><h3>{{bundle.landingPage.headline}}</h3><span class="meta">Subheadline</span><p>{{bundle.landingPage.subheadline}}</p><span class="meta">Bullets</span><ul>{{#each bundle.landingPage.bullets}}<li>{{this}}</li>{{/each}}</ul><span class="meta">Form heading</span><p>{{bundle.landingPage.formHeading}}</p><span class="meta">Button</span><p class="cta">{{bundle.landingPage.buttonLabel}}</p></article></div>{{#if slides.length}}<div class="group" id="carousel"><h2>LinkedIn carousel</h2><p class="hint">A document post that teaches the guide's argument in {{slides.length}} slides. It is uploaded to LinkedIn as a PDF{{#unless paid}} once your membership starts{{/unless}}.</p><div class="strip"{{#unless ../paid}} oncontextmenu="return false"{{/unless}}>{{#each slides}}<img src="{{this}}" alt="Carousel slide {{inc @index}}" loading="lazy">{{/each}}</div>{{#if carouselPdf}}<a class="file-link" href="{{carouselPdf}}" target="_blank" rel="noopener">Open the carousel PDF</a>{{/if}}</div>{{/if}}{{#if videos.length}}<div class="group" id="clips"><h2>Video clips</h2><p class="hint">Captioned 4:5 clips in your brand for LinkedIn. Every figure and quote in them is checked against the recording.</p><div class="videos">{{#each videos}}<figure><video controls preload="metadata" playsinline poster="{{poster}}" src="{{src}}"{{#unless ../paid}} controlslist="nodownload" disablepictureinpicture oncontextmenu="return false"{{/unless}}></video><figcaption><span class="meta">{{label}} · {{duration}} s</span><b>{{title}}</b>{{#if vertical}}<a class="file-link" href="{{vertical}}" target="_blank" rel="noopener">9:16 version for Reels and Shorts</a>{{/if}}</figcaption></figure>{{/each}}</div></div>{{/if}}{{#if plan.length}}<div class="group" id="plan"><h2>30-day publishing plan</h2><p class="hint">When each piece goes out. {{#if planIcs}}Add it to your calendar in one click.{{else}}The calendar file comes with your final files.{{/if}}</p><table class="plan"><thead><tr><th>When</th><th>Channel</th><th>What</th></tr></thead><tbody>{{#each plan}}<tr><td>Week {{week}} · {{dateLabel}}</td><td>{{channel}}</td><td><b>{{title}}</b><span>{{detail}}</span></td></tr>{{/each}}</tbody></table>{{#if planIcs}}<a class="file-link" href="{{planIcs}}">Download the calendar file (.ics)</a>{{/if}}</div>{{/if}}</section><aside class="side"><div>{{#if pay}}<div class="pay"><span class="eyebrow">{{pay.eyebrow}}</span>{{#if pay.episodes}}<p>Our picks for your next two campaigns</p><ol>{{#each pay.episodes}}<li>{{this}}</li>{{/each}}</ol>{{/if}}<p>{{pay.text}}</p><a href="{{pay.url}}">{{pay.label}}</a>{{#if pay.stop}}<form method="post" action="{{pay.stop}}"><button type="submit">Stop membership reminders</button></form>{{/if}}</div>{{/if}}{{#each bundle.sourceReferences}}<div class="source-card"><span class="eyebrow">Source reference</span><p>“{{quote}}”</p><time>{{speaker}} · {{timestamp}}</time></div>{{/each}}{{#if canDecide}}<form class="actions" method="post" action="/api/review/{{reviewToken}}"><span class="eyebrow">Your review</span>{{#if canRevise}}<textarea name="note" placeholder="Put every change for this round in one note: facts, terminology, and preferences across the whole campaign. You can ask for more rounds after."></textarea>{{else}}<p class="meta">Your revision rounds have been used. Approve the campaign, or reply to our email if a factual error remains.</p>{{/if}}<div class="buttons">{{#if canRevise}}<button name="decision" value="revise">Request changes</button>{{/if}}<button class="approve" name="decision" value="approve">Approve campaign</button></div><p>Term and fact corrections are applied across the entire campaign.</p></form>{{else}}<div class="locked">{{lockedMessage}}</div>{{/if}}</div></aside></div></main></body></html>`);

Handlebars.registerHelper('inc', (value: number) => value + 1);

const VIDEO_LABELS: Record<VideoArtifact['kind'], string> = { stat: 'Figure clip', quote: 'Quote clip', speaker: 'Clip from the recording', audiogram: 'Audio clip', trailer: 'Episode trailer' };

/** Every file a client may load from the review page; nothing outside this list is ever served. */
export function reviewAssetFiles(artifacts: ProjectArtifacts | undefined, paid = false): string[] {
  if (!artifacts) return [];
  const videos = [...(artifacts.trailer ? [artifacts.trailer] : []), ...(artifacts.motionClips ?? []), ...(artifacts.speakerClips ?? [])];
  return [
    // Before payment the review is view-only: the guide is shown as page images and the PDFs are not served.
    ...(paid ? [artifacts.pdf, artifacts.carouselPdf, artifacts.briefPdf, artifacts.publishingPlanIcs].filter((file): file is string => Boolean(file)) : []),
    ...(artifacts.guidePages ?? []),
    ...(artifacts.carouselSlides ?? []),
    ...(artifacts.postCards ?? []),
    ...(artifacts.emailPreviews ?? []),
    ...(artifacts.mockups ? Object.values(artifacts.mockups) : []),
    ...videos.flatMap((video) => [video.file, video.poster, ...(paid && video.vertical ? [video.vertical] : [])]),
  ].filter(Boolean);
}

/** Client review or approved, with a version that passed the quality gate. */
export function readyForClientReview(project: Project): boolean {
  return reviewAvailable(project) && (project.status === 'client-review' || project.status === 'approved');
}

/** Membership checkout stays available through client review and after approval. */
export function membershipCheckoutAllowed(project: Project): boolean {
  if (!project.paidAt || project.refundedAt || !readyForClientReview(project)) return false;
  if (config.stripePilotCreditCoupon && project.paidPlan === 'pilot' && !project.reviewSentAt) return false;
  if (project.status !== 'client-review' && project.status !== 'approved') return false;
  if (project.membershipStartedAt && !project.membershipEndedAt) return false;
  return true;
}

function payOffer(project: Project) {
  const plan = nextPlan(project);
  if (!plan || (plan === 'membership' && !membershipCheckoutAllowed(project))) return undefined;
  const url = `/pay/${encodeURIComponent(project.reviewToken)}?plan=${plan}`;
  if (plan === 'pilot') {
    return { eyebrow: 'First campaign · $499', text: 'Pay $499 once for this full campaign to unlock the final files: the guide PDF, carousel, clips and calendar. You decide when to publish.', label: 'Pay $499 and unlock the files', url };
  }
  const credit = pilotCredit(project);
  return {
    eyebrow: credit ? 'Your first campaign counts toward membership' : 'Two recordings a month',
    text: membershipTerms(!!credit) + (credit ? ' Offer ends ' + new Date(credit).toUTCString() + '.' : ''),
    label: credit ? 'Continue for $1,001' : 'Start membership · $1,500/month',
    url: url + (credit ? '&credit=499' : ''),
    episodes: project.nextEpisodes,
    stop: !project.membershipOptOut && '/api/review/' + encodeURIComponent(project.reviewToken) + '/stop-reminders',
  };
}

/**
 * A version the client may see: written, passed by the quality gate and rendered. The pipeline
 * stores all three together only on success, so a failed or half-finished draft never shows.
 */
export function reviewAvailable(project: Project | undefined): project is Project & { artifacts: ProjectArtifacts } {
  return Boolean(project?.bundle && project.quality && !project.quality.blockers.length && project.artifacts);
}

export type PaymentReturn = 'pilot' | 'membership' | 'cancelled' | undefined;

/** The line shown at the top of the review page after a trip to Stripe Checkout. */
export function paymentNotice(project: Project, payment: PaymentReturn): string | undefined {
  if (payment === 'cancelled') return 'Payment was cancelled and nothing was charged. You can pay whenever you are ready, from this page.';
  if (payment === 'pilot' || payment === 'membership') {
    if (payment === 'membership' && (!project.membershipStartedAt || project.membershipEndedAt)) return 'We’re waiting for Stripe to confirm your membership. Refresh this page shortly.';
    if (!project.paidAt) return 'Thank you. Stripe is confirming your payment; refresh this page in a minute. You will not be charged twice.';
    return payment === 'membership' ? 'Thank you. Your membership is active.' : 'Thank you. Your payment is received and the final files are unlocked below.';
  }
  return undefined;
}

/** Shown on the review link before a version is ready, so a paid client never lands on an error. */
export function renderStatusPage(project: Project, payment: PaymentReturn): string {
  const paidNow = payment === 'pilot' || payment === 'membership';
  const title = payment === 'cancelled' ? 'Payment cancelled' : paidNow ? 'Payment received' : 'Your campaign is in production';
  const lines = [
    payment === 'cancelled' ? 'Nothing was charged. You can come back to this link whenever you are ready.' : '',
    paidNow && !project.paidAt ? 'Stripe is confirming your payment. You will not be charged twice, and you do not need to pay again.' : '',
    project.status === 'failed' || !project.transcript && !project.sourceFile
      ? 'We are preparing your campaign and will email you if we need anything from you, such as the recording itself.'
      : 'We are writing and checking your campaign now.',
    'Your private review link is this page. We email you as soon as it is ready, within 72 hours (business days) of receiving the recording and your intake answers.',
  ].filter(Boolean);
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)} — Afterword</title></head><body style="margin:0;background:#f6f2ea;color:#1c1b18;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;text-align:center"><main style="max-width:560px;padding:40px 24px"><p style="font:22px Georgia,serif">Afterword<span style="color:#1f4d3a">.</span> × ${escape(project.intake.companyName)}</p><h1 style="font:400 40px Georgia,serif;margin:0 0 18px">${escape(title)}</h1>${lines.map((line) => `<p style="color:#6b665c;line-height:1.6">${escape(line)}</p>`).join('')}</main></body></html>`;
}

export function renderReviewPage(project: Project, payment?: PaymentReturn): string {
  const revisionsUsed = project.revisionCount ?? 0;
  const canDecide = project.status === 'client-review';
  const asset = (file: string | undefined) => (file ? `/review/${encodeURIComponent(project.reviewToken)}/assets/${encodeURIComponent(path.basename(file))}` : undefined);
  const artifacts = project.artifacts;
  const paid = Boolean(project.paidAt);
  const videos = [...(artifacts?.trailer ? [artifacts.trailer] : []), ...(artifacts?.motionClips ?? []), ...(artifacts?.speakerClips ?? [])];
  const slides = (artifacts?.carouselSlides ?? []).map((file) => asset(file));
  const extras = [
    slides.length ? `${slides.length}-slide carousel` : '',
    artifacts?.postCards?.length ? `${artifacts.postCards.length} post visuals` : '',
    videos.length ? `${videos.length} video clip${videos.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return template({
    ...project,
    pieceLabel: ['Guide, 8 posts, 3 emails, landing copy', ...extras].join(' · '),
    paid,
    guidePdf: paid ? asset(artifacts?.pdf) : undefined,
    carouselPdf: paid ? asset(artifacts?.carouselPdf) : undefined,
    guidePages: paid ? [] : (artifacts?.guidePages ?? []).map((file) => asset(file)),
    brief: project.bundle?.editorialBrief,
    plan: (artifacts?.publishingPlan ?? []).map((item) => ({ ...item, dateLabel: new Date(`${item.date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) })),
    briefPdf: paid ? asset(artifacts?.briefPdf) : undefined,
    planIcs: paid ? asset(artifacts?.publishingPlanIcs) : undefined,
    slides,
    posts: (project.bundle?.linkedinPosts ?? []).map((post, index) => ({ ...post, card: asset(artifacts?.postCards?.[index]) })),
    emails: (project.bundle?.emails ?? []).map((email, index) => ({ ...email, preview: email.preview, image: asset(artifacts?.emailPreviews?.[index]) })),
    mockups: artifacts?.mockups ? [artifacts.mockups.book, artifacts.mockups.spread, artifacts.mockups.tablet].map((file) => asset(file)) : [],
    leads: paid ? [...(project.leads ?? [])].reverse().slice(0, 25).map((lead) => ({ ...lead, dateLabel: new Date(lead.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) })) : [],
    leadCount: project.leads?.length ?? 0,
    leadsCsv: paid && project.leads?.length ? `/review/${encodeURIComponent(project.reviewToken)}/leads.csv` : undefined,
    guidePageUrl: guidePageLive(project) && project.guideSlug ? `${config.guideBaseUrl}/${project.guideSlug}` : undefined,
    notice: paymentNotice(project, payment),
    videos: videos.map((video) => ({ src: asset(video.file), poster: asset(video.poster), title: video.title, label: VIDEO_LABELS[video.kind], duration: Math.round(video.durationSeconds), vertical: paid ? asset(video.vertical) : undefined })),
    canDecide,
    pay: payOffer(project),
    canRevise: canDecide && revisionsUsed < CLIENT_REVISION_ROUNDS,
    statusLabel: STATUS_LABELS[project.status] ?? 'In production',
    revisionLabel: revisionsUsed >= CLIENT_REVISION_ROUNDS ? 'Revision rounds used' : Number.isFinite(CLIENT_REVISION_ROUNDS) ? `${CLIENT_REVISION_ROUNDS - revisionsUsed} revision round${CLIENT_REVISION_ROUNDS - revisionsUsed === 1 ? '' : 's'} left` : (revisionsUsed ? `Revision ${revisionsUsed + 1} · unlimited` : 'Unlimited revisions'),
    lockedMessage: project.status === 'approved'
      ? (paid ? 'This campaign is approved and locked. Your final files are on their way.' : (nextPlan(project) ? 'Thank you for approving. Pay $499 above and the final files unlock right away.' : 'Thank you for approving. We will email you a payment link; the final files unlock as soon as it is paid.'))
      : 'Your changes are being applied. We will email you when the revised campaign is ready to review.',
  });
}

/** Every sign-up from the hosted guide page as CSV, newest last. */
export function leadsCsv(project: Project): string {
  const cell = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return ['signed_up_at,first_name,email', ...(project.leads ?? []).map((lead) => [lead.at, lead.firstName, lead.email].map(cell).join(','))].join('\n') + '\n';
}
