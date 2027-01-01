# Afterword Production Engine

Afterword turns expert recordings into reviewed B2B campaigns (a $499 first campaign, then $1,500/month for two recordings a month, each delivered within 72 hours with unlimited revisions): a premium guide, eight LinkedIn posts, three emails, and landing-page copy. The internal repository keeps its original `adforge-render` name; the customer-facing service is Afterword Monthly.

It also includes the acquisition layer: import source-qualified prospects, score the fit, generate a private Campaign Preview and meeting-free outreach, approve the exact message, and track the prospect through reply, the $499 first campaign, and $1,500/month membership conversion.

## What the client receives

Every campaign renders in the client's own design system: the palette is derived from the brand colour on their website (adjusted until it passes contrast checks) and the type pairing is matched to the fonts on their website from 25 bundled open-source families, embedded as static files.

- **Premium guide (PDF):** cover, introduction with contents and page numbers, one page per section in one of four layouts (essay, framework, figure, comparison), a working checklist, and a back cover with the call to action. Overlong sections flow onto continuation pages.
- **LinkedIn carousel:** a document-post PDF plus one PNG per slide (1080x1350).
- **Post visuals:** one 1080x1350 card per LinkedIn post, built from its hook.
- **Motion clips:** up to two 4:5 MP4 clips built only from verified material: a figure clip (counter, unit chart, payoff) and a quote clip from the strongest standalone spoken line.
- **Clips from the recording:** when the client uploads the audio or video, up to two 15-55 second captioned clips cut around the strongest standalone quotes, framed in the brand, loudness-normalised to -16 LUFS. Audio-only sources become audiograms. Captions use word-level timings from `OPENAI_CAPTION_MODEL` (default `whisper-1`), or estimated timings in demo mode.
- **9:16 versions:** every clip and the trailer also come as a 1080x1920 file for Reels, Shorts and TikTok, padded in the clip's own background colour. Clips alternate between the dark and the paper theme.
- **Guide mockups:** a standing book, an open spread and a tablet shot of the guide, rendered from its own pages in the client's palette (`mockups/`).
- **Designed emails:** the three emails as send-ready HTML in the client's brand (tables and inline styles only), the first opening with the spread mockup, every call to action pointing at the hosted guide page. Paste into any ESP; replace `{{unsubscribe_url}}` with its merge tag. PNG previews are shown on the review page.
- **Hosted guide page:** `afterwordmonthly.com/g/{firm}` (the site rewrites `/g/*` to this engine) goes live when the campaign is paid: book mockup hero, sign-up form, thank-you page with the PDF. Sign-ups are saved on the project (`leads`) and the operator is notified. Set `ADFORGE_GUIDE_URL` to host it elsewhere.
- Eight LinkedIn posts, three emails and landing-page copy in editable Markdown and HTML, the campaign JSON, and the source-reference map, all in one ZIP.

Video needs `ffmpeg` and `ffprobe` on the server (installed in the Docker image; set `FFMPEG_PATH`/`FFPROBE_PATH` to override). Without them the campaign still renders and the dashboard notes that clips were skipped; rendering problems never block delivery of the guide.

## What is included

- Public multipart intake endpoint for a transcript or source file
- Safe brand-signal extraction with DNS and browser-request SSRF protection
- Speaker-aware transcription and structured campaign generation when OpenAI is configured
- Fully functional demo mode when no API key is present
- Deterministic editorial QA gates before anything reaches a client
- Branded A4 PDF, HTML landing page, Markdown assets, source map, and ZIP delivery
- Tokenized client review page with one-click approval or one consolidated revision
- Automatic application confirmation and optional operator notification through Resend
- Password-style operator API and a responsive production dashboard
- Atomic local persistence, queue concurrency control, rate limiting, upload limits, and a non-root Docker runtime
- CSV/JSON prospect import with duplicate protection and batches of up to 500 records
- Evidence-based qualification, public-source Campaign Previews, and concise outreach drafts
- Mandatory operator approval, duplicate-send protection, one-click opt-out, and manual sending from your own outreach mailbox

## Local setup

```bash
npm install
npm run setup:browsers
cp .env.example .env
npm run dev
```

Install ffmpeg as well (`apt install ffmpeg` or `brew install ffmpeg`) to render video locally.

Open `http://localhost:3001`. The default local operator key is `local-adforge-demo`. Click **Create demo project** to exercise the entire pipeline without external credentials.

The dashboard opens on **Prospect engine**. Click **Create demo prospect** to exercise qualification and preview generation. Import `examples/prospects.csv` to see the required bulk format.

For live projects, set `OPENAI_API_KEY`. The content and transcription model names are configurable through the environment. Uploaded source material may be audio, video, PDF, or presentation media; live transcription currently applies to audio/video files. A pasted transcript is the most deterministic input.

## API flow

1. `POST /api/intake` accepts the customer brief and optional `sourceFile`. Public applications are stored with status `intake` and do not start paid production or return the review link; the operator confirms fit and payment and clicks **Run production**. Operator-created intakes also wait and do not send application mail. Explicitly select a private sample to start unpaid production with a source (POST /api/projects/:id/run with {"sample":true}). A `referral` field carrying a Campaign Preview token links the application to its prospect.
2. The in-process queue transcribes, extracts brand signals, writes, checks, and renders. If the quality gate fails (for example a quote that cannot be found in the transcript), the draft is rewritten once with the failed checks as editor notes before the project fails. Guide sections that overflow an A4 page continue on a new page.
   Writing runs in stages: extract ideas and verbatim quotes from the full transcript, choose one thesis and plan, write the guide, derive the LinkedIn posts, emails, and landing copy from the guide in the expert's first-person voice, then an editor pass. A failed quality gate triggers one targeted repair pass instead of a full rewrite.
3. `GET /review/:token` gives the client a private review page showing the guide, all eight LinkedIn posts, the three emails, and the landing-page copy.
4. Approval locks the delivery. Each revision request (one consolidated note per round) re-enters the same controlled pipeline. Revision rounds are unlimited by default, matching the membership offer; set `ADFORGE_CLIENT_REVISION_ROUNDS` to cap them. Decisions outside `client-review` are refused. Approvals and revisions notify `ADFORGE_INTAKE_NOTIFY_TO`.
5. Operators download the finished ZIP from the dashboard or authenticated API.

## Payments

With the `STRIPE_*` variables set, the review page offers the $499 first campaign through Stripe Checkout until the campaign is paid, and the $1,500/month membership (two recordings a month, cancel anytime) while a paid campaign is in client review or approved. `GET /pay/:reviewToken?plan=pilot` (or `plan=membership`) sends a client straight to Checkout. The signed webhook at `POST /api/stripe/webhook` unlocks downloads, records the customer and subscription, marks the linked prospect as won when a membership starts, and notes cancellations. A paid $499 checkout also emails the customer when Resend is configured: the private review link, if the campaign is already ready (and `reviewSentAt` is set then), or a receipt that the campaign is delivered within 72 hours. The send is stored on the project, so a retried webhook does not send it again. Payments are never inferred from the redirect alone. Without Stripe configured, the operator still marks payment by hand (`POST /api/projects/:id/mark-paid`).

When `STRIPE_PILOT_CREDIT_COUPON` is set, the preview, the review page, the handoff email, and the follow-ups say that the $499 is credited toward month 1 for 14 days after `reviewSentAt`. Membership checkout then has to come back as USD 1,001 on the first invoice, or USD 1,500 when the coupon is not applied.

Day 3 and day 7 after `reviewSentAt`, a paid $499 customer who has not started membership and has not been refunded gets a short follow-up with the review link and the membership checkout link. Each touch is stored on the project. The runner starts again after a restart and will not email the same touch twice. Follow-ups stay off unless customer email and `STRIPE_PRICE_MEMBERSHIP` are both configured.

Authenticated operator routes require `x-adforge-key: <ADFORGE_OPERATOR_KEY>`. Preview engagement is available at `GET /api/analytics/previews`.

## Brand memory

Each client company (keyed by website domain) has a reusable memory that is sent into every run: the expert's own posts as the voice reference (`expertName` and `voiceExamples` on intake, posts separated by `---`), terminology rules, banned phrases, style notes, the angles and hooks of approved months (so they are not repeated), and past revision notes. When a client requests a revision, durable preferences are distilled from the note into memory automatically. A banned phrase anywhere in a campaign blocks delivery; stock AI phrasing is flagged as a warning. Operators view and edit memory from the project detail in the dashboard or through `GET /api/clients` and `PUT /api/clients/:id/memory`.

## Prospect flow

1. Import a CSV through the dashboard or `POST /api/prospects/import`.
2. Generate up to 50 queued previews at a time through `POST /api/prospects/batch/generate`.
3. Review the fit score, reasons, private preview, subject, and exact email in the dashboard.
4. Approve one prospect explicitly with `POST /api/prospects/:id/approve`.
5. Send with `{ "confirm": true }` to `POST /api/prospects/:id/send`.
6. Track replies and conversions through `POST /api/prospects/:id/status`.

Opening a sent Campaign Preview is logged on the prospect and in `data/preview-analytics.json`. Obvious bots, crawlers, prefetchers, and `HEAD` requests are stored with `isBot` so they do not inflate human counts. The first human open after sending notifies `ADFORGE_INTAKE_NOTIFY_TO`, except in the first minute after send when mail scanners commonly prefetch links. Checkout clicks from `POST /preview/:token/checkout` (and `/pay/:token` when the payment belongs to a prospect) are recorded the same way. Operators and the follow-up assistant can read `GET /api/analytics/previews` with optional `since=<ISO timestamp>` and `includeBots=true|false` (human events by default). `GET /api/prospects` and `GET /api/prospects/:id` also include a lightweight `engagement` summary. Analytics writes never block the preview or checkout response. Opt-outs go on a do-not-contact list keyed by email address, which blocks later imports, approvals, and sends even under a new source URL. Add an address or a whole domain with `POST /api/suppressions` and `{ "value": "@example.com" }`.

By default step five does not send anything. It returns the exact approved email (recipient, subject, body with the Campaign Preview and opt-out links) for you to send from a warmed outreach mailbox, and `POST /api/prospects/:id/mark-sent` with `{ "confirm": true }` records it as sent. Resend is used only for transactional mail (application confirmations, operator alerts): its acceptable use policy prohibits cold outreach, and a suspended account would also stop client mail. Automatic sending through Resend exists only behind the explicit `ADFORGE_OUTREACH_VIA_RESEND=true` opt-in; leave it off. The engine never discovers or guesses personal email addresses; import only business contacts you are permitted to approach, respect regional marketing rules, and honor suppression immediately.

Required CSV fields are `companyName`, `website`, `sourceUrl`, `sourceTitle`, and `sourceSummary`. The summary should contain enough genuine source detail to support useful personalization. `contactName`, `contactEmail`, `role`, `country`, `offerHint`, and `notes` are optional at import time, although a verified email is required before sending.

### Outreach assistant (Grok Bot)

`POST /mcp/outreach` is a stateless MCP server for an assistant that researches prospects and sends from the outreach mailbox. It exists only when `ADFORGE_OUTREACH_AGENT_KEY` (32+ characters) is set, and takes that key as `Authorization: Bearer <key>`. The key cannot reach projects, previews, clients or any other operator route.

The assistant sends only what `claim_email` returns. Each claim checks, in one write: the daily cap (`ADFORGE_OUTREACH_DAILY_CAP`, US Eastern weekdays), that nobody at the company was contacted before, the do-not-contact list, that the company is in the United States, and that the mail is link-free with the postal address and opt-out line. A claim counts toward the cap until it is confirmed or released, so a crash never causes a second send. Two follow-ups are allowed, after 4 and then 7 days without a reply. Any reply stops mail to the company; opt-outs and bounces block the address. Nothing can be claimed until `record_sent_history` has covered the mail already in the Sent folder. Set the cap to 0 to pause. `list_next` looks up each address's MX records and orders first emails Microsoft 365, Google Workspace, other; private Outlook addresses (outlook.com, hotmail.com, live.com, msn.com) are held back. A company behind a separate mail filter counts as other.

## Production deployment

Build and run the container with a persistent volume mounted over `/app/data`, `/app/uploads`, and `/app/artifacts`:

```bash
docker build -t adforge-production-engine .
docker run --rm -p 3001:3001 \
  -e ADFORGE_OPERATOR_KEY='replace-with-a-long-secret' \
  -e ADFORGE_PUBLIC_URL='https://production.example.com' \
  -e ADFORGE_ALLOWED_ORIGINS='https://www.example.com' \
  -e OPENAI_API_KEY='...' \
  -e RESEND_API_KEY='...' \
  -e ADFORGE_OUTREACH_FROM='Afterword <hello@your-domain.com>' \
  -v adforge-data:/app/data \
  -v adforge-uploads:/app/uploads \
  -v adforge-artifacts:/app/artifacts \
  adforge-production-engine
```

This storage design is intentionally optimized for the first 5-10 retained clients on one worker. Before horizontal scaling, move the store and queue to Postgres/Redis and artifacts to object storage. The current API and project model provide a clean migration boundary.

## Quality and security

```bash
npm run check
```

The renderer validates fixed-page overflow before creating a PDF. Remote brand extraction blocks loopback, private, link-local, credentialed, and non-HTTP URLs, and validates subresources independently. In production the application refuses to start with the local demo operator key.

The original proof-of-concept server and fixed templates are preserved under `legacy/`; they are not part of the production build.

Do not expose the operator dashboard publicly without TLS and a strong key. Configure CORS to the exact marketing-site origin and back up the three persistent data directories.

## Pilot launch checklist

- Set ADFORGE_POSTAL_ADDRESS to a valid physical business address before using outreach. Verify the sender and reply inbox. Use **Draft first email** on an imported prospect and enter a verified observation. Review and send the link-free introduction manually. Confirm only after sending. Record objections with **Do not contact**. Generate and approve the separate Campaign Preview after interest.
- Check ADFORGE_PUBLIC_URL against the deployed engine. The desk reports configuration presence only. Use a test environment to confirm STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PILOT_ENABLED=true (USD 499 once via server-side price_data, with STRIPE_PRICE_PILOT retained only as a legacy opt-in) and STRIPE_PRICE_MEMBERSHIP (USD 1,500 monthly). Verify the signed webhook updates the right project.
- Add a recording or transcript. Copy the pilot checkout link or open a draft in the local email client. Only use **Confirm external payment** after confirming receipt outside Checkout. For unpaid previews use the separate sample action. A private sample consumes production credits.
- A paid worksheet checkout queues production. After quality checks and rendering, the customer gets a separate private review email. Its delivery starts the credit window. Failed review emails are retried every 15 minutes.
- Confirm approval, lead collection, file delivery, cancellation and full refund in test mode. Verify persistent storage survives restart. Repeat-member work still requires manual account checks.

## Pay from a Campaign Preview

Verify the recipient, source, commercial brief and rights before attaching a real production. In Prospects, use **Attach real sample** for the same episode. When the live project is ready for client review or approved, has a recording or transcript, and Stripe pilot checkout is configured, all four buttons POST directly to the preview checkout. No intake is created. Concepts without a linked sample keep the application form. Confirm the price is USD 499 once in Stripe test mode before sending a link.

The shared preview never links to the private review or membership checkout. Add two recommendations with operator POST `/api/projects/:id/next-episodes` and JSON `{"titles":["Episode A","Episode B"]}`. Stale discounted links return to review for fresh pricing. Reminders skip missed touches and stop at day 14 or opt-out.

To provision a one-time USD 499 credit with a key permitted to create coupons, operator POST `/api/projects/activate-credit` with `{"confirm":"USD499-once"}`. A successful verification expires the unshared checkout and saves the coupon ID and price ID under data. An explicit STRIPE_PILOT_CREDIT_COUPON takes precedence.
