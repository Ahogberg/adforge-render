import { activateCredit, restoreCredit, verifyMembershipPricing } from './credit-setup.js';
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { closeBrowser } from './brand.js';
import { ClientStore } from './client-store.js';
import { rememberApproval, rememberRevision } from './memory.js';
import { config } from './config.js';
import { guidePageAsset, guidePageLive, guidePdfName, parseLead, thanksPage } from './guide-page.js';
import { startMembershipFollowUps } from './follow-ups.js';
import { deliverPilotHandoff } from './handoff.js';
import { notifyOperator, sendApplicationEmails } from './notifications.js';
import { firstContact, assertSendable, outreachSendsAutomatically, sendProspectEmail } from './outreach.js';
import { mountOutreachMcp } from './outreach-mcp.js';
import { ProductionPipeline } from './pipeline.js';
import { buildPreviewEvent, classifyPreviewRequest, parseAnalyticsQuery, summarizeEngagement } from './preview-analytics.js';
import { PreviewAnalyticsStore } from './preview-analytics-store.js';
import { ProspectEngine } from './prospect-engine.js';
import { type PreviewAction, previewSample, previewSampleFiles, renderProspectPreview, renderUnsubscribePage } from './prospect-preview.js';
import { ProspectStore, SuppressedContactError } from './prospect-store.js';
import { CLIENT_REVISION_ROUNDS, leadsCsv, membershipCheckoutAllowed, renderReviewPage, renderStatusPage, reviewAssetFiles, reviewAvailable, type PaymentReturn } from './review.js';
import { ProjectStore } from './store.js';
import { paymentsEnabled, createCheckout, paymentIntentOf, paymentUpdate, pilotCheckoutPaid, pilotCredit, projectIdOf, verifyStripeEvent, type Plan } from './stripe.js';
import { worksheetSchema, prospectPreviewSchema, prospectQualificationSchema, clientMemorySchema, intakeSchema, prospectInputSchema, prospectStatusSchema, type PreviewEngagementEventType, type Project, type Prospect, type ProspectInput } from './types.js';

mkdirSync(config.uploadDir, { recursive: true });
mkdirSync(config.artifactDir, { recursive: true });

const store = new ProjectStore();
const clientStore = new ClientStore();
const pipeline = new ProductionPipeline(store, clientStore);
const prospectStore = new ProspectStore();
const previewAnalytics = new PreviewAnalyticsStore();
const prospectEngine = new ProspectEngine(prospectStore);
const upload = multer({
  dest: config.uploadDir,
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (_request, file, callback) => {
    const allowed = /^(audio|video)\//.test(file.mimetype) || /pdf|presentation|powerpoint/.test(file.mimetype);
    if (allowed) callback(null, true);
    else callback(new Error('Only audio, video, PDF, and presentation files are accepted'));
  },
});
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

export async function createApp() {
  await store.initialize();
  await restoreCredit();
  await prospectStore.initialize();
  await previewAnalytics.initialize();
  await clientStore.initialize();
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }));
  app.use(cors({ origin: (origin, callback) => callback(null, !origin || config.allowedOrigins.includes(origin)) }));
  // Stripe signs the raw body, so the webhook is parsed before the JSON middleware.
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), asyncHandler(async (request, response) => {
    let event;
    try {
      event = verifyStripeEvent(request.body as Buffer, request.header('stripe-signature'));
    } catch (error) {
      return response.status(400).json({ error: error instanceof Error ? error.message : 'Invalid webhook' });
    }
    const projectId = projectIdOf(event);
    const paymentIntent = paymentIntentOf(event);
    const project = projectId ? await store.get(projectId)
      : paymentIntent ? (await store.list()).find((item) => item.stripePaymentIntentId === paymentIntent) : undefined;
    if (!project) return response.json({ received: true });
    const update = paymentUpdate(event, project);
    let current = project;
    if (update) {
      if (project.worksheet && !project.paidAt && update.patch.paidAt) {
        const buyer = z.object({ email: z.string().email().max(200) }).safeParse(event.data.object.customer_details);
        if (buyer.success) update.patch.intake = { ...project.intake, contactEmail: buyer.data.email };
        update.message = 'Worksheet campaign paid through Stripe. Prepare the private review within 72 hours.';
      }
      current = await store.update(project.id, update.patch, { type: 'note', message: update.message });
      if (current.prospectId && update.patch.membershipStartedAt) {
        await prospectStore.update(current.prospectId, { status: 'won', conversionValue: 1500 }, { type: 'conversion', message: 'Started the $1,500/month membership' }).catch(() => undefined);
      }
      alertOperator(`${update.message} · ${project.intake.companyName}`, [update.message, `Dashboard: ${config.publicUrl}/`], `afterword-stripe-${event.id}`);
    }
    // A retried pilot event still tries the customer email. The project records the send, so it goes out once.
    if (pilotCheckoutPaid(event)) {
      try {
        await deliverPilotHandoff(store, current);
        if (current.worksheet && current.mode === 'live' && current.status === 'intake' &&
            current.paidPlan === 'pilot' && !current.refundedAt && current.intake.contactEmail &&
            event.data.object.amount_total === 49900 && event.data.object.currency === 'usd') {
          const queued = await store.claimOnce(current.id, p => {
            if (p.status !== 'intake' || p.refundedAt) return false;
            p.status = 'queued';
            return true;
          });
          if (queued) pipeline.enqueue(current.id);
        }
      } catch (error) {
        console.error('Pilot handoff email failed:', error);
        return response.status(500).json({ error: 'Customer email failed' });
      }
    }
    response.json({ received: true });
  }));
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));
  app.use(express.static(path.resolve(process.cwd(), 'public')));

  app.get('/health', (_request, response) => response.json({
    status: 'ok',
    service: 'adforge-production-engine',
    mode: config.openaiKey ? 'live' : 'demo',
    outreach: outreachSendsAutomatically() ? 'resend' : 'manual',
    applicationEmails: config.resendKey && config.intakeFrom ? 'on' : 'off',
    operatorAlerts: config.resendKey && config.intakeFrom && config.intakeNotifyTo ? 'on' : 'off',
  }));

  const intakeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });
  app.post('/api/intake', intakeLimiter, upload.single('sourceFile'), asyncHandler(async (request, response) => {
    const intake = intakeSchema.parse(normalizeIntake(request.body));
    // Real applications are always live projects. Production only runs when the operator starts it,
    // and the writer falls back to demo output only if no OpenAI key is configured at that moment.
    let project = await store.create(intake, 'live');
    if (request.file) project = await store.update(project.id, { sourceFile: request.file.path });
    else if (!project.transcript) project = await store.update(project.id, {}, { type: 'note', message: 'No recording or transcript yet. Add one with "Add source" before asking for payment or running production.' });
    project = await linkReferral(project);
    // Operator-created projects can be private samples. Never email the prospect on creation.
    if (!isOperator(request)) void recordApplicationEmails(project);
    response.status(202).json({ projectId: project.id, status: 'received' });
  }));

  app.get('/review/:token', asyncHandler(async (request, response) => {
    const project = (await store.list()).find((item) => item.reviewToken === request.params.token);
    if (!project) return response.status(404).send('Review is not available.');
    const payment = paymentReturn(request);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Robots-Tag', 'noindex');
    // Only a version that passed the quality gate is ever shown. Before one exists the link still
    // works, as a status page, so a client coming back from Stripe never sees an error.
    if (!reviewAvailable(project)) return response.type('html').send(renderStatusPage(project, payment));
    response.type('html').send(renderReviewPage(project, payment));
  }));

  app.get('/review/:token/leads.csv', asyncHandler(async (request, response) => {
    const project = (await store.list()).find((item) => item.reviewToken === request.params.token);
    if (!project?.paidAt) return response.status(404).send('Not found');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Robots-Tag', 'noindex');
    response.attachment(`${project.guideSlug ?? 'guide'}-sign-ups.csv`).type('text/csv').send(leadsCsv(project));
  }));
  app.get('/review/:token/assets/:name', asyncHandler(async (request, response) => {
    const project = (await store.list()).find((item) => item.reviewToken === request.params.token);
    const file = reviewAssetFiles(reviewAvailable(project) ? project.artifacts : undefined, Boolean(project?.paidAt)).find((candidate) => path.basename(candidate) === request.params.name);
    if (!file) return response.status(404).send('Not found');
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Robots-Tag', 'noindex');
    response.sendFile(file);
  }));
  // Hosted guide page (afterwordmonthly.com/g/{firm} is rewritten here). Live once the client has paid.
  const guideProject = async (slug: string) => {
    const project = (await store.list()).find((item) => item.guideSlug === slug);
    return guidePageLive(project) ? project : undefined;
  };
  const publicHeaders = (response: Response) => {
    response.setHeader('Cache-Control', 'public, max-age=300');
    response.setHeader('X-Robots-Tag', 'noindex');
  };
  app.get('/g/:slug', asyncHandler(async (request, response) => {
    const project = await guideProject(String(request.params.slug));
    if (!project) return response.status(404).send('This guide is not available.');
    publicHeaders(response);
    response.type('html').sendFile(project.artifacts.landingPage);
  }));
  app.get('/g/:slug/mockups/:name', asyncHandler(async (request, response) => {
    const project = await guideProject(String(request.params.slug));
    const file = project && guidePageAsset(project.artifacts, String(request.params.name));
    if (!file) return response.status(404).send('Not found');
    publicHeaders(response);
    response.sendFile(file);
  }));
  app.get('/g/:slug/guide.pdf', asyncHandler(async (request, response) => {
    const project = await guideProject(String(request.params.slug));
    if (!project) return response.status(404).send('Not found');
    publicHeaders(response);
    response.download(project.artifacts.pdf, guidePdfName(project));
  }));
  app.post('/g/:slug/lead', intakeLimiter, express.urlencoded({ extended: false, limit: '8kb' }), asyncHandler(async (request, response) => {
    const project = await guideProject(String(request.params.slug));
    if (!project) return response.status(404).send('This guide is not available.');
    const lead = parseLead(request.body);
    if (!lead) return response.status(400).send(successPage('Check your details', 'Please go back and enter your first name and a valid email address.'));
    if ('spam' in lead) return response.type('html').send(thanksPage(project, 'there'));
    const { added, total } = await store.addLead(project.id, { ...lead, at: new Date().toISOString() });
    if (added) {
      void notifyOperator(`New guide sign-up · ${project.intake.companyName}`, [
        `${lead.firstName} <${lead.email}> downloaded "${project.bundle?.title ?? 'the guide'}".`,
        `Total sign-ups: ${total}`,
      ], `afterword-lead-${project.id}-${lead.email}`).catch((error: unknown) => console.error('Lead notification failed:', error));
    }
    response.type('html').send(thanksPage(project, lead.firstName));
  }));
  // Sends the client to Stripe Checkout for the pilot or the membership. Safe to link from an email.
  app.get('/pay/:token', intakeLimiter, asyncHandler(async (request, response) => {
    const project = (await store.list()).find((item) => item.reviewToken === request.params.token);
    if (!project) return response.status(404).send('Not found');
    const plan: Plan = request.query.plan === 'membership' ? 'membership' : 'pilot';
    // Payment is asked for only once there is something real to deliver from: a version that passed
    // review, or at least the recording or transcript on the project.
    if (plan === 'pilot' && !project.paidAt && !reviewAvailable(project) && !hasSource(project)) {
      return response.status(409).send(successPage('One step before payment', 'We need the recording or a transcript of your episode first. Reply to our email with it and we will send the payment link once it is in.'));
    }
    if (project.refundedAt) return response.status(409).send('This payment is unavailable. Please contact Afterword.');
    if (plan === 'membership' && project.membershipStartedAt && !project.membershipEndedAt) return response.redirect(303, `/review/${encodeURIComponent(project.reviewToken)}`);
    if (plan === 'membership' && request.query.credit === '499' && !pilotCredit(project)) {
      return response.redirect(303, '/review/' + encodeURIComponent(project.reviewToken) + '?price=changed');
    }
    if (plan === 'membership' && !membershipCheckoutAllowed(project)) {
      return response.status(409).send('This payment is unavailable. Please contact Afterword.');
    }
    if (plan === 'pilot' && project.paidAt) return response.redirect(303, `/review/${encodeURIComponent(project.reviewToken)}`);
    try {
      response.redirect(303, await createCheckout(project, plan, undefined, request.query.credit === '499'));
    } catch (error) {
      console.error(error);
      response.status(503).send(successPage('Payment is not available right now', 'Please reply to our email and we will send you a payment link.'));
    }
    if (project.prospectId) {
      void prospectStore.get(project.prospectId).then((prospect) => {
        if (prospect) trackPreviewEngagement(request, prospect, 'pay_start');
      }).catch((error: unknown) => console.error('Preview analytics failed:', error));
    }
  }));
  app.post('/api/review/:token/stop-reminders', asyncHandler(async (request, response) => {
    const project = (await store.list()).find(item => item.reviewToken === request.params.token);
    if (!project) return response.sendStatus(404);
    await store.update(project.id, { membershipOptOut: true });
    response.send(successPage('Reminders stopped', 'Your campaign and delivery emails are unchanged.'));
  }));
  app.post('/api/review/:token', intakeLimiter, asyncHandler(async (request, response) => {
    const project = (await store.list()).find((item) => item.reviewToken === request.params.token);
    if (!project) return response.status(404).send('Project not found');
    if (project.status !== 'client-review') {
      return response.status(409).send(successPage('Nothing to decide right now', project.status === 'approved' ? 'This campaign is already approved and locked.' : 'Your campaign is being updated. We will email you when it is ready to review.'));
    }
    const decision = request.body.decision === 'approve' ? 'approve' : 'revise';
    if (decision === 'approve') {
      const approved = await store.update(project.id, { status: 'approved', approvedAt: new Date().toISOString() }, { type: 'approval', message: 'Client approved the campaign' });
      remember(rememberApproval(clientStore, approved));
      alertOperator(`Approved · ${project.intake.companyName}`, [`${project.intake.contactName} approved the campaign.`, `Dashboard: ${config.publicUrl}/`], `afterword-client-approved-${project.id}`);
      return response.send(successPage('Campaign approved', 'The final delivery is locked. Afterword has been notified.'));
    }
    const revisionsUsed = project.revisionCount ?? 0;
    if (revisionsUsed >= CLIENT_REVISION_ROUNDS) return response.status(409).send(successPage('Revision rounds used', 'This campaign has used its revision rounds. Approve the campaign, or reply to our email if a factual error remains.'));
    const note = String(request.body.note || '').trim();
    if (note.length < 3) return response.status(400).send('Please include the requested changes.');
    await store.update(project.id, { status: 'revision', progress: 10, revisionNote: note, revisionCount: revisionsUsed + 1 }, { type: 'note', message: 'Client submitted consolidated revision notes' });
    remember(rememberRevision(clientStore, store, project, note));
    pipeline.enqueue(project.id);
    alertOperator(`Revision requested · ${project.intake.companyName}`, [`${project.intake.contactName} requested the consolidated revision:`, '', note], `afterword-client-revision-${project.id}-${revisionsUsed + 1}`);
    return response.send(successPage('Revision received', 'The requested changes have entered the production queue. We will email you when the revised campaign is ready.'));
  }));

  async function previewOrder(token: string) {
    const prospect = await prospectStore.findByToken(token);
    if (!prospect?.preview || !prospect.qualification) return;
    const project = prospect.sampleProjectId ? await store.get(prospect.sampleProjectId) : undefined;
    let state: PreviewAction = 'apply';
    if (prospect.sampleProjectId) {
      state = 'unavailable';
      if (project && project.prospectId === prospect.id && !project.refundedAt) {
        if (project.paidAt) state = 'paid';
        else if (project.mode === 'live' && prospect.mode === 'live' && hasSource(project) &&
          ((project.worksheet && project.status === 'intake' && project.worksheet.sourceUrl === prospect.input.sourceUrl) ||
            (reviewAvailable(project) && ['client-review', 'approved'].includes(project.status))) &&
          (!prospect.appliedProjectId || prospect.appliedProjectId === project.id) &&
          paymentsEnabled('pilot')) state = 'checkout';
      }
    }
    return { prospect, project, state };
  }

  // Never start checkout on GET: private links are visited by mail scanners.
  // Shared office networks can open several independent proposals. Limit each
  // separately and retain an overall IP cap for arbitrary token requests.
  const previewLimit = rateLimit({ windowMs: 3600000, limit: 40 });
  const proposalLimit = rateLimit({ windowMs: 3600000, limit: 10,
    keyGenerator: req => JSON.stringify([req.ip, req.params.token]) });
  app.post('/preview/:token/checkout', previewLimit, proposalLimit, asyncHandler(async (request, response) => {
    const order = await previewOrder(param(request, 'token'));
    response.setHeader('Cache-Control', 'private, no-store');
    if (!order) return response.status(404).send('Campaign Preview is not available.');
    if (order.state !== 'checkout' || !order.project) {
      trackPreviewEngagement(request, order.prospect, 'checkout_start');
      return response.redirect(303, `${config.previewBaseUrl}/${encodeURIComponent(order.prospect.previewToken)}`);
    }
    try {
      response.redirect(303, await createCheckout(order.project, 'pilot', order.prospect.previewToken));
    } catch {
      response.status(503).send(successPage('Checkout unavailable', 'Please reply to your preview email for help.'));
    }
    trackPreviewEngagement(request, order.prospect, 'checkout_start');
  }));

  app.get('/preview/:token', asyncHandler(async (request, response) => {
    const order = await previewOrder(param(request, 'token'));
    if (!order) return response.status(404).send('Campaign Preview is not available.');
    const { prospect, project, state } = order;
    const linked = project?.prospectId === prospect.id ? project : undefined;
    const sample = previewSample(linked) ?? (linked?.worksheet ? {
      pages: [], posts: linked.worksheet.posts, sections: linked.worksheet.sections,
    } : undefined);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Robots-Tag', 'noindex');
    if (request.query.paymentStatus === '1') {
      return response.json({ paid: state === 'paid' });
    }
    const view = state === 'checkout' && request.query.confirming === '1' ? 'pending' : state;
    response.type('html').send(renderProspectPreview(prospect, sample, view));
    trackPreviewEngagement(request, prospect, 'preview_view');
  }));
  app.get('/preview/:token/sample/:name', asyncHandler(async (request, response) => {
    const prospect = await prospectStore.findByToken(param(request, 'token'));
    const sample = prospect?.preview && prospect.sampleProjectId ? previewSample(await store.get(prospect.sampleProjectId)) : undefined;
    const file = previewSampleFiles(sample).find((candidate) => path.basename(candidate) === request.params.name);
    if (!file) return response.status(404).send('Not found');
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Robots-Tag', 'noindex');
    response.sendFile(file);
    if (prospect) trackPreviewEngagement(request, prospect, 'sample_view', { asset: path.basename(file) });
  }));

  app.get('/unsubscribe/:token', asyncHandler(async (request, response) => {
    const prospect = await prospectStore.findByToken(param(request, 'token'));
    if (!prospect) return response.status(404).send('This preference link is not available.');
    response.type('html').send(unsubscribeConfirmation(prospect.previewToken, prospect.input.companyName));
  }));

  app.post('/api/unsubscribe/:token', express.urlencoded({ extended: false }), asyncHandler(async (request, response) => {
    const prospect = await prospectStore.findByToken(param(request, 'token'));
    if (!prospect) return response.status(404).send('This preference link is not available.');
    if (prospect.input.contactEmail) await prospectStore.suppress(prospect.input.contactEmail, 'Contact opted out of outreach');
    if (prospect.status !== 'unsubscribed') await prospectStore.update(prospect.id, { status: 'unsubscribed' }, { type: 'status', message: 'Contact opted out of outreach' });
    response.type('html').send(renderUnsubscribePage(prospect.input.companyName));
  }));

  app.use('/api/analytics', operatorOnly);
  app.get('/api/analytics/previews', asyncHandler(async (request, response) => {
    let query;
    try { query = parseAnalyticsQuery(request.query); }
    catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : 'Invalid query' }); }
    const [prospects, events] = await Promise.all([prospectStore.list(), previewAnalytics.list()]);
    const selected = prospects.filter((prospect) => {
      if (!prospect.preview) return false;
      if (query.prospectId && prospect.id !== query.prospectId) return false;
      if (query.token && prospect.previewToken !== query.token) return false;
      return true;
    });
    const eventsByProspect = groupEvents(events);
    response.json({
      generatedAt: new Date().toISOString(),
      includeBots: query.includeBots,
      since: query.since ?? null,
      prospects: selected.map((prospect) => previewAnalyticsRow(prospect, eventsByProspect.get(prospect.id) ?? [], query)),
    });
  }));

  app.use('/api/prospects', operatorOnly);
  app.get('/api/prospects', asyncHandler(async (_request, response) => response.json(await withEngagementList(await prospectStore.list()))));
  app.post('/api/prospects', asyncHandler(async (request, response) => {
    const input = prospectInputSchema.parse(request.body);
    try { response.status(201).json(await prospectStore.create(input, config.openaiKey ? 'live' : 'demo')); }
    catch (error) {
      if (error instanceof SuppressedContactError) return response.status(409).json({ error: error.message });
      throw error;
    }
  }));
  app.post('/api/prospects/import', csvUpload.single('file'), asyncHandler(async (request, response) => {
    const rows = request.file
      ? parse(request.file.buffer, { columns: true, skip_empty_lines: true, trim: true, bom: true }) as Array<Record<string, unknown>>
      : Array.isArray(request.body) ? request.body as Array<Record<string, unknown>> : [];
    if (!rows.length) return response.status(400).json({ error: 'Upload a CSV file or send a JSON array' });
    if (rows.length > 500) return response.status(400).json({ error: 'Import is limited to 500 prospects per batch' });
    const inputs = rows.map((row) => prospectInputSchema.parse(normalizeProspectRow(row)));
    const result = await prospectStore.createMany(inputs, config.openaiKey ? 'live' : 'demo');
    response.status(201).json({ created: result.created.length, duplicates: result.duplicates, suppressed: result.suppressed, prospectIds: result.created.map((item) => item.id) });
  }));
  app.post('/api/prospects/batch/generate', asyncHandler(async (request, response) => {
    const requested = Array.isArray(request.body.ids) ? request.body.ids.map(String) : [];
    const ids = requested.length ? requested : (await prospectStore.list()).filter((item) => ['imported', 'failed'].includes(item.status)).slice(0, 50).map((item) => item.id);
    prospectEngine.enqueueMany(ids);
    response.status(202).json({ queued: ids.length, ids });
  }));
  app.post('/api/prospects/demo/create', asyncHandler(async (_request, response) => {
    const input = prospectInputSchema.parse({
      companyName: 'Northstar Advisory', website: 'https://example.com', contactName: 'Maya Chen',
      contactEmail: 'maya@example.com', role: 'Managing Partner', country: 'United Kingdom',
      sourceUrl: 'https://example.com/webinar', sourceTitle: 'Building a Repeatable Growth Operating System',
      sourceSummary: 'Most teams already have sufficient expertise, but it remains trapped inside meetings and one-off presentations. The useful shift is to turn a source recording into decision-ready material rather than treating the transcript as finished content.',
      offerHint: 'Strategic growth advisory for expert-led companies', notes: 'Demo prospect for the complete asynchronous acquisition flow.',
    });
    const prospect = await prospectStore.create(input, 'demo');
    prospectEngine.enqueue(prospect.id);
    response.status(202).json(prospect);
  }));
  app.get('/api/prospects/:id', asyncHandler(async (request, response) => {
    const prospect = await prospectStore.get(param(request, 'id'));
    if (!prospect) return response.status(404).json({ error: 'Prospect not found' });
    response.json(await withEngagement(prospect));
  }));
  app.post('/api/prospects/:id/generate', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    prospectEngine.enqueue(id);
    response.status(202).json({ status: 'queued' });
  }));
  // Attaches (or with projectId null, detaches) a finished production of the prospect's own episode as the preview sample.
  // Publish an editor-written sample without running production, sending
  // application emails or granting access to the private client review.
  const publishing = new Set<string>();
  app.post('/api/prospects/:id/worksheet', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    if (publishing.has(id)) return response.status(409).json({ error: 'Already publishing' });
    publishing.add(id);
    try {
      const prospect = await prospectStore.get(id);
      if (!prospect || prospect.mode !== 'live' || prospect.status !== 'imported' ||
          prospect.sampleProjectId || prospect.appliedProjectId || await prospectStore.isSuppressed(prospect.input.contactEmail)) {
        return response.status(409).json({ error: 'Requires an unlinked, active live import' });
      }
      const { input } = prospect;
      const { worksheet, preview, qualification, primaryColor, transcript } = z.object({
        worksheet: worksheetSchema, preview: prospectPreviewSchema, qualification: prospectQualificationSchema,
        primaryColor: intakeSchema.shape.primaryColor, transcript: intakeSchema.shape.transcript,
      }).parse(request.body);
      if (worksheet.sourceUrl !== input.sourceUrl || !paymentsEnabled('pilot') || !config.openaiKey) {
        return response.status(409).json({ error: 'Check episode, production and checkout settings' });
      }
      // A buyer reached by a form or LinkedIn supplies their address at checkout.
      const intake = intakeSchema.extend({ contactEmail: prospectInputSchema.shape.contactEmail }).parse({
        ...input, episodeTitle: input.sourceTitle, sourceType: 'podcast', primaryColor, transcript,
        audience: qualification.likelyAudience, offer: qualification.likelyOffer,
        callToAction: input.offerHint, toneNotes: 'Develop the worksheet “' + preview.guideTitle + '”. Keep editorial suggestions separate from speaker statements.',
      });
      const project = await store.create(intake, 'live');
      await store.update(project.id, { prospectId: id, worksheet }, { type: 'note', message: 'Editorial sample. Check source and purchaser before delivery.' });
      await prospectStore.update(id, {
        preview, qualification, status: 'preview-ready', sampleProjectId: project.id,
        brand: { title: input.companyName, description: '', logoUrl: '', primaryColor,
          backgroundColor: '#ffffff', textColor: '#142029', fontFamily: 'Arial',
          headingFontFamily: 'Georgia', borderRadius: '4px', voiceSample: '', sourceUrl: input.website },
      }, { type: 'status', message: 'Private worksheet published for one-time checkout' });
      response.status(201).json({ projectId: project.id });
    } finally { publishing.delete(id); }
  }));

  app.post('/api/prospects/:id/sample', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const prospect = await prospectStore.get(id);
    if (!prospect) return response.status(404).json({ error: 'Prospect not found' });
    const projectId = request.body?.projectId;
    if (projectId === null) return response.json(await prospectStore.update(id, { sampleProjectId: undefined }, { type: 'note', message: 'Sample production removed from the Campaign Preview' }));
    if (typeof projectId !== 'string') return response.status(400).json({ error: 'projectId is required' });
    const project = await store.get(projectId);
    if (!project) return response.status(404).json({ error: 'Project not found' });
    if (!previewSample(project)) return response.status(409).json({ error: 'The project has no rendered guide pages yet' });
    if (project.prospectId && project.prospectId !== id) return response.status(409).json({ error: 'The project already belongs to another prospect' });
    await store.update(project.id, { prospectId: id }, { type: 'note', message: `Used as the Campaign Preview sample for ${prospect.input.companyName}` });
    response.json(await prospectStore.update(id, { sampleProjectId: project.id }, { type: 'note', message: `Real sample attached to the Campaign Preview (project ${project.id.slice(0, 8)})` }));
  }));
  // Operator-only: corrects the Campaign Preview's own copy by hand (hero, source note, directions). No AI call.
  app.post('/api/prospects/:id/preview', asyncHandler(async (request, response) => {
    const item = await prospectStore.get(param(request, 'id'));
    if (!item?.preview) return response.status(404).json({ error: 'Campaign Preview not found' });
    const parsed = previewEditSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Only campaignAngle, guideTitle, guideSubtitle, whyNow, sourceMoment and articleAngles (3) can be edited, as plain text' });
    const edits = parsed.data;
    if (!Object.keys(edits).length) return response.status(400).json({ error: 'Nothing to change' });
    const preview = { ...item.preview, ...edits };
    response.json(await prospectStore.update(item.id, { preview }, { type: 'note', message: `Preview copy edited by operator (${Object.keys(edits).join(', ')})` }));
  }));
  // Operator-only. The first message never goes through a mail provider.
  app.post('/api/prospects/:id/intro', asyncHandler(async (request, response) => {
    const item = await prospectStore.get(param(request, 'id'));
    if (!item) return response.status(404).json({ error: 'Prospect not found' });
    if (!item.input.contactEmail || item.sentAt || item.firstContactAt || item.outreachClaim ||
        !['imported', 'preview-ready', 'failed'].includes(item.status) ||
        await prospectStore.isSuppressed(item.input.contactEmail)) {
      return response.status(409).json({ error: 'Missing email, already contacted or opted out' });
    }
    if (!config.postalAddress) return response.status(409).json({ error: 'Set ADFORGE_POSTAL_ADDRESS before outreach' });
    const text = String(request.body.observation || '').trim();
    const email = firstContact(item, text);
    if (text.length < 15 || text.length > 500 || /https?:|www\.|\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(email.subject + ' ' + email.body)) {
      return response.status(400).json({ error: 'Use a specific observation (15–500 characters) without links. Check the episode title too.' });
    }
    if (request.body.confirm !== true) return response.json({ email });
    const firstContactAt = new Date().toISOString();
    await prospectStore.update(item.id, { firstContactAt }, { type: 'note', message: 'First contact sent manually: ' + text });
    response.json({ firstContactAt });
  }));

  app.post('/api/prospects/:id/approve', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const prospect = await prospectStore.get(id);
    if (!prospect?.preview) return response.status(409).json({ error: 'Campaign Preview must be generated before approval' });
    if (prospect.status === 'unsubscribed' || await prospectStore.isSuppressed(prospect.input.contactEmail)) return response.status(409).json({ error: 'This contact has opted out' });
    response.json(await prospectStore.update(id, { status: 'approved', approvedAt: new Date().toISOString() }, { type: 'status', message: 'Outreach approved by operator' }));
  }));
  app.post('/api/prospects/:id/send', asyncHandler(async (request, response) => {
    if (request.body.confirm !== true) return response.status(400).json({ error: 'Explicit send confirmation is required' });
    const id = param(request, 'id');
    const prospect = await prospectStore.get(id);
    if (!prospect) return response.status(404).json({ error: 'Prospect not found' });
    if (await prospectStore.isSuppressed(prospect.input.contactEmail)) return response.status(409).json({ error: 'This contact is on the do-not-contact list' });
    const result = await sendProspectEmail(prospect);
    if (result.dryRun) {
      await prospectStore.update(id, {}, { type: 'email', message: 'Email prepared for manual sending from the outreach mailbox' });
      return response.json({ status: 'manual', email: result.email, previewUrl: `${config.previewBaseUrl}/${prospect.previewToken}` });
    }
    response.json(await prospectStore.update(id, { status: 'sent', sentAt: new Date().toISOString(), providerMessageId: result.messageId }, { type: 'email', message: 'Personalized outreach sent' }));
  }));
  app.post('/api/prospects/:id/mark-sent', asyncHandler(async (request, response) => {
    if (request.body.confirm !== true) return response.status(400).json({ error: 'Explicit confirmation is required' });
    const id = param(request, 'id');
    const prospect = await prospectStore.get(id);
    if (!prospect) return response.status(404).json({ error: 'Prospect not found' });
    if (await prospectStore.isSuppressed(prospect.input.contactEmail)) return response.status(409).json({ error: 'This contact is on the do-not-contact list' });
    assertSendable(prospect);
    response.json(await prospectStore.update(id, { status: 'sent', sentAt: new Date().toISOString() }, { type: 'email', message: 'Outreach sent manually from the outreach mailbox' }));
  }));
  app.post('/api/prospects/:id/status', asyncHandler(async (request, response) => {
    const status = prospectStatusSchema.parse(request.body.status);
    if (!['replied', 'qualified', 'won', 'lost', 'unsubscribed'].includes(status)) return response.status(400).json({ error: 'This status cannot be set manually' });
    const note = String(request.body.note || '').trim();
    const conversionValue = status === 'won' ? Number(request.body.conversionValue || 1500) : undefined;
    response.json(await prospectStore.update(param(request, 'id'), { status, replyNote: note || undefined, conversionValue }, { type: status === 'won' ? 'conversion' : 'status', message: note || `Prospect marked ${status}` }));
  }));

  app.get('/api/suppressions', operatorOnly, asyncHandler(async (_request, response) => response.json(await prospectStore.listSuppressions())));
  app.post('/api/suppressions', operatorOnly, asyncHandler(async (request, response) => {
    const value = String(request.body.value || '');
    response.status(201).json(await prospectStore.suppress(value, `Added to do-not-contact list (${value.trim().toLowerCase()})`));
  }));

  mountOutreachMcp(app, prospectStore, alertOperator);

  app.use('/api/clients', operatorOnly);
  app.get('/api/clients', asyncHandler(async (_request, response) => response.json(await clientStore.list())));
  app.get('/api/clients/:id', asyncHandler(async (request, response) => {
    const client = await clientStore.get(param(request, 'id'));
    if (!client) return response.status(404).json({ error: 'Client not found' });
    response.json(client);
  }));
  app.put('/api/clients/:id/memory', asyncHandler(async (request, response) => {
    response.json(await clientStore.replaceMemory(param(request, 'id'), clientMemorySchema.parse(request.body)));
  }));

  app.use('/api/projects', operatorOnly);
  app.post('/api/projects/verify-membership', asyncHandler(async (request, response) => {
    if (request.body?.confirm !== 'verify-monthly') return response.sendStatus(400);
    try { response.json(await verifyMembershipPricing()); }
    catch (error) { response.status(502).json({ error: error instanceof Error ? error.message : 'Verification failed' }); }
  }));
  app.post('/api/projects/activate-credit', asyncHandler(async (request, response) => {
    if (request.body?.confirm !== 'USD499-once') return response.sendStatus(400);
    try { response.json(await activateCredit()); }
    catch (error) { response.status(502).json({ error: error instanceof Error ? error.message : 'Activation failed' }); }
  }));
  app.get('/api/projects/settings', (_request, response) => response.json({
    pilot: paymentsEnabled('pilot'), membership: paymentsEnabled('membership'),
    coupon: Boolean(config.stripePilotCreditCoupon), postal: Boolean(config.postalAddress),
    base: config.publicUrl.replace(/\/$/, ''),
  }));
  app.post('/api/projects/:id/next-episodes', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const project = await store.get(id);
    if (!project) return response.sendStatus(404);
    const titles = z.array(z.string().trim().min(4).max(300)).length(2).parse(request.body.titles);
    if (new Set(titles.map(t => t.toLowerCase())).size !== 2 || titles.includes(project.intake.episodeTitle || '')) {
      return response.status(400).json({ error: 'Choose two different upcoming campaigns' });
    }
    await store.update(id, { nextEpisodes: titles });
    response.json({ saved: true });
  }));
  app.post('/api/projects/:id/review-sent', asyncHandler(async (request, response) => {
    const project = await store.get(param(request, 'id'));
    if (!project || !project.paidAt || project.refundedAt || !reviewAvailable(project)) {
      return response.status(409).json({ error: 'A paid, finished campaign is required' });
    }
    if (project.reviewSentAt) return response.json(project);
    response.json(await store.update(project.id, { reviewSentAt: new Date().toISOString() },
      { type: 'note', message: 'Operator confirmed first review link sent' }));
  }));
  app.get('/api/projects', asyncHandler(async (_request, response) => response.json(await store.list())));
  app.get('/api/projects/:id', asyncHandler(async (request, response) => {
    const project = await store.get(param(request, 'id'));
    if (!project) return response.status(404).json({ error: 'Project not found' });
    response.json(project);
  }));
  app.post('/api/projects/:id/run', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const project = await store.get(id);
    if (!project) return response.status(404).json({ error: 'Project not found' });
    if (project.mode !== 'demo' && !hasSource(project)) return response.status(409).json({ error: 'Add the recording or a transcript first (POST /api/projects/:id/source), then run production.' });
    const sample = request.body?.sample === true;
    if (project.refundedAt || (project.mode !== 'demo' && !project.paidAt && !sample)) {
      return response.status(409).json({ error: 'Confirm payment or explicitly select a private sample' });
    }
    if (!['intake', 'failed'].includes(project.status)) return response.status(409).json({ error: 'Project already started' });
    await store.setStatus(id, 'queued', 8, sample ? 'Private sample queued by operator' : 'Project queued by operator');
    pipeline.enqueue(id);
    response.status(202).json({ status: 'queued' });
  }));
  // Adds the recording (multipart sourceFile) or a transcript to an existing application, so a public
  // application that came in with only a podcast link can be completed on the same project.
  app.post('/api/projects/:id/source', upload.single('sourceFile'), asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const project = await store.get(id);
    if (!project) return response.status(404).json({ error: 'Project not found' });
    if (['queued', 'transcribing', 'extracting', 'writing', 'quality-check', 'rendering'].includes(project.status)) return response.status(409).json({ error: 'The project is in production right now' });
    const transcript = typeof request.body?.transcript === 'string' ? request.body.transcript.trim().slice(0, 250_000) : '';
    if (!request.file && transcript.length < 200) return response.status(400).json({ error: 'Upload the recording as sourceFile, or send a transcript of at least 200 characters' });
    const patch: Partial<Project> = request.file ? { sourceFile: request.file.path, transcript: '' } : { transcript };
    response.json(await store.update(id, patch, { type: 'note', message: request.file ? 'Recording added by operator' : 'Transcript added by operator' }));
  }));
  // Operator-only: re-renders a finished campaign's files from its approved draft (no AI call, no new text).
  app.post('/api/projects/:id/rerender', asyncHandler(async (request, response) => {
    const project = await store.get(param(request, 'id'));
    if (!project) return response.status(404).json({ error: 'Project not found' });
    if (!project.bundle || !project.quality) return response.status(409).json({ error: 'Only a finished campaign can be rendered again' });
    pipeline.rerender(project.id);
    response.status(202).json({ status: 'rendering' });
  }));
  app.post('/api/projects/:id/mark-paid', asyncHandler(async (request, response) => {
    const id = param(request, 'id');
    const project = await store.get(id);
    if (!project) return response.status(404).json({ error: 'Project not found' });
    if (project.refundedAt || (!hasSource(project) && !reviewAvailable(project))) return response.status(409).json({ error: 'Check the source and refund status' });
    if (project.paidAt) return response.json(project);
    response.json(await store.update(id, { paidPlan: 'pilot', paidAt: new Date().toISOString() }, { type: 'note', message: 'Payment received; review page downloads unlocked' }));
  }));
  app.post('/api/projects/:id/approve', asyncHandler(async (request, response) => {
    const approved = await store.update(param(request, 'id'), { status: 'approved', approvedAt: new Date().toISOString() }, { type: 'approval', message: 'Campaign approved by operator' });
    remember(rememberApproval(clientStore, approved));
    response.json(approved);
  }));
  app.post('/api/projects/:id/revise', asyncHandler(async (request, response) => {
    const note = String(request.body.note || '').trim();
    if (note.length < 3) return response.status(400).json({ error: 'Revision note is required' });
    const id = param(request, 'id');
    const revised = await store.update(id, { status: 'revision', progress: 10, revisionNote: note }, { type: 'note', message: 'Operator submitted a consolidated revision' });
    remember(rememberRevision(clientStore, store, revised, note));
    pipeline.enqueue(id);
    response.status(202).json({ status: 'revision' });
  }));
  app.get('/api/projects/:id/download/:kind', asyncHandler(async (request, response) => {
    const project = await store.get(param(request, 'id'));
    const kind = param(request, 'kind') as 'pdf' | 'landingPage' | 'deliveryZip';
    const file = project?.artifacts?.[kind];
    if (!file) return response.status(404).json({ error: 'Artifact not found' });
    response.download(file);
  }));
  app.post('/api/projects/demo/create', asyncHandler(async (_request, response) => {
    const intake = intakeSchema.parse({ companyName: 'Northstar Advisory', contactName: 'Maya Chen', contactEmail: 'maya@example.com', website: 'https://example.com', sourceType: 'webinar', sourceUrl: 'https://example.com/webinar', transcript: '', audience: 'B2B leaders building a repeatable growth operating system', offer: 'Strategic growth advisory for expert-led companies', callToAction: 'Book a 30-minute operating-system review', toneNotes: 'Clear, commercially sharp, pragmatic, never breathless', primaryColor: '#D09B45' });
    const project = await store.create(intake, 'demo');
    pipeline.enqueue(project.id);
    response.status(202).json(project);
  }));

  startMembershipFollowUps(store);
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const message = error instanceof Error ? error.message : String(error);
    const status = 'issues' in Object(error) ? 400 : 500;
    if (status === 500) console.error(error);
    response.status(status).json({ error: message });
  });
  return app;
}

function hasSource(project: Project): boolean {
  return Boolean(project.transcript?.trim() || project.sourceFile || project.worksheet);
}

function paymentReturn(request: Request): PaymentReturn {
  const paid = request.query.paid;
  if (paid === 'pilot' || paid === 'membership') return paid;
  return request.query.payment === 'cancelled' ? 'cancelled' : undefined;
}

/** Sends both application emails and records on the project which ones went out. */
async function recordApplicationEmails(project: Project): Promise<void> {
  try {
    const result = await sendApplicationEmails(project);
    const failed = Object.entries(result).filter(([, value]) => value === 'failed').map(([key]) => key);
    await store.update(project.id, { applicationEmails: result }, {
      type: failed.length ? 'error' : 'note',
      message: `Application emails: confirmation ${result.confirmation}, operator alert ${result.operator}${failed.length ? ' (check the address and the email service)' : ''}`,
    });
  } catch (error) {
    console.error('Application email failed:', error);
  }
}

function isOperator(request: Request): boolean {
  const suppliedBytes = Buffer.from(request.header('x-adforge-key') || '');
  const expectedBytes = Buffer.from(config.operatorKey);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function operatorOnly(request: Request, response: Response, next: NextFunction): void {
  if (!isOperator(request)) { response.status(401).json({ error: 'Operator authentication required' }); return; }
  next();
}

function remember(task: Promise<void>): void {
  void task.catch((error: unknown) => console.error('Brand memory update failed:', error));
}

function alertOperator(subject: string, lines: string[], idempotencyKey: string): void {
  void notifyOperator(subject, lines, idempotencyKey).catch((error: unknown) => console.error('Operator notification failed:', error));
}

/** Connects an application that came from a Campaign Preview back to its prospect. */
async function linkReferral(project: Project): Promise<Project> {
  const token = project.intake.referral;
  if (!token) return project;
  const prospect = await prospectStore.findByToken(token);
  if (!prospect) return project;
  const status = ['won', 'lost', 'unsubscribed'].includes(prospect.status) ? prospect.status : 'qualified';
  await prospectStore.update(prospect.id, { status, appliedProjectId: project.id }, { type: 'conversion', message: `Applied through the Campaign Preview (project ${project.id.slice(0, 8)})` });
  return store.update(project.id, { prospectId: prospect.id }, { type: 'note', message: `Applied from the Campaign Preview sent to ${prospect.input.companyName}` });
}

function trackPreviewEngagement(request: Request, prospect: Prospect, type: PreviewEngagementEventType, extra?: { asset?: string }): void {
  void recordPreviewEngagement(request, prospect, type, extra).catch((error: unknown) => console.error('Preview analytics failed:', error));
}

async function recordPreviewEngagement(request: Request, prospect: Prospect, type: PreviewEngagementEventType, extra?: { asset?: string }): Promise<void> {
  const signals = classifyPreviewRequest(request);
  await previewAnalytics.record(buildPreviewEvent(prospect, type, signals, extra));
  if (type === 'preview_view') await noteHumanPreviewView(prospect.id, signals.isBot);
  if ((type === 'checkout_start' || type === 'pay_start') && !signals.isBot) await noteHumanCheckout(prospect);
}

/** Counts human opens after send. Mail-scanner prefetches in the first minute still skip the operator alert. */
async function noteHumanPreviewView(prospectId: string, isBot: boolean): Promise<void> {
  if (isBot) return;
  const prospect = await prospectStore.get(prospectId);
  if (!prospect?.sentAt) return;
  const views = (prospect.previewViews ?? 0) + 1;
  const first = views === 1;
  await prospectStore.update(prospectId, { previewViews: views, previewFirstViewedAt: prospect.previewFirstViewedAt ?? new Date().toISOString() }, first ? { type: 'note', message: 'Campaign Preview opened for the first time' } : undefined);
  if (first && Date.now() - Date.parse(prospect.sentAt) >= 60_000) {
    alertOperator(`Preview opened · ${prospect.input.companyName}`, [`${prospect.input.contactName || 'The contact'} (${prospect.input.contactEmail}) opened their Campaign Preview.`, `Preview: ${config.previewBaseUrl}/${prospect.previewToken}`], `afterword-preview-opened-${prospect.id}`);
  }
}

async function noteHumanCheckout(prospect: Prospect): Promise<void> {
  if (!prospect.sentAt) return;
  const current = await prospectStore.get(prospect.id);
  if (!current) return;
  const already = current.events.some((event) => event.message === 'Campaign Preview checkout started');
  await prospectStore.update(prospect.id, {}, already ? undefined : { type: 'note', message: 'Campaign Preview checkout started' });
  if (!already) {
    alertOperator(`Checkout started · ${prospect.input.companyName}`, [`${prospect.input.contactName || 'The contact'} (${prospect.input.contactEmail}) started checkout from their Campaign Preview.`, `Preview: ${config.previewBaseUrl}/${prospect.previewToken}`], `afterword-preview-checkout-${prospect.id}`);
  }
}

async function withEngagement(prospect: Prospect): Promise<Prospect> {
  const events = await previewAnalytics.listByProspect(prospect.id);
  return { ...prospect, engagement: summarizeEngagement(events).summary };
}

async function withEngagementList(prospects: Prospect[]): Promise<Prospect[]> {
  const eventsByProspect = groupEvents(await previewAnalytics.list());
  return prospects.map((prospect) => ({ ...prospect, engagement: summarizeEngagement(eventsByProspect.get(prospect.id) ?? []).summary }));
}

function groupEvents(events: Awaited<ReturnType<PreviewAnalyticsStore['list']>>): Map<string, typeof events> {
  const grouped = new Map<string, typeof events>();
  for (const event of events) {
    const list = grouped.get(event.prospectId) ?? [];
    list.push(event);
    grouped.set(event.prospectId, list);
  }
  return grouped;
}

function previewAnalyticsRow(
  prospect: Prospect,
  events: Awaited<ReturnType<PreviewAnalyticsStore['list']>>,
  query: { since?: string; includeBots: boolean },
) {
  const { summary, recentEvents } = summarizeEngagement(events, { includeBots: query.includeBots, since: query.since });
  return {
    prospectId: prospect.id,
    previewToken: prospect.previewToken,
    companyName: prospect.input.companyName,
    contactName: prospect.input.contactName,
    contactEmail: prospect.input.contactEmail,
    status: prospect.status,
    sentAt: prospect.sentAt ?? null,
    ...summary,
    recentEvents,
  };
}

function normalizeIntake(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, transcript: body.transcript || '', toneNotes: body.toneNotes || '', primaryColor: body.primaryColor || '#E8C97A', expertName: body.expertName || '', voiceExamples: body.voiceExamples || '' };
}

function normalizeProspectRow(row: Record<string, unknown>): Record<string, unknown> {
  const get = (...keys: string[]) => {
    const key = keys.find((candidate) => row[candidate] !== undefined);
    return key ? row[key] : '';
  };
  return {
    companyName: get('companyName', 'company', 'company_name'),
    website: get('website', 'companyWebsite', 'company_website'),
    contactName: get('contactName', 'contact', 'contact_name', 'name'),
    contactEmail: get('contactEmail', 'email', 'contact_email'),
    role: get('role', 'title', 'job_title'),
    country: get('country'),
    sourceUrl: get('sourceUrl', 'source_url', 'content_url'),
    sourceTitle: get('sourceTitle', 'source_title', 'content_title'),
    sourceSummary: get('sourceSummary', 'source_summary', 'summary', 'excerpt'),
    offerHint: get('offerHint', 'offer_hint', 'offer'),
    notes: get('notes'),
  };
}


/** Hand edits to a preview's own copy: short, plain text, the same shape the generator writes. */
const previewText = (max: number) => z.string().trim().min(3).max(max);
const previewEditSchema = z.object({
  campaignAngle: previewText(300),
  guideTitle: previewText(160),
  guideSubtitle: previewText(300),
  whyNow: previewText(600),
  sourceMoment: previewText(600),
  articleAngles: z.array(previewText(300)).length(3),
}).partial().strict();

function param(request: Request, name: string): string {
  const value = request.params[name];
  if (typeof value !== 'string') throw new Error(`Missing route parameter: ${name}`);
  return value;
}

function asyncHandler(handler: (request: Request, response: Response, next: NextFunction) => Promise<unknown>) {
  return (request: Request, response: Response, next: NextFunction) => { void handler(request, response, next).catch(next); };
}

function successPage(title: string, message: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f6f2ea;color:#1c1b18;font-family:Arial;display:grid;place-items:center;min-height:100vh;text-align:center"><main><p style="font-family:Georgia,serif;font-size:22px">Afterword<span style="color:#1f4d3a">.</span></p><h1 style="font:400 48px Georgia,serif">${title}</h1><p style="color:#6b665c">${message}</p></main></body></html>`;
}

function unsubscribeConfirmation(token: string, companyName: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f6f2ea;color:#1c1b18;font-family:Arial;display:grid;place-items:center;min-height:100vh;text-align:center"><main><p style="font:22px Georgia,serif">Afterword<span style="color:#1f4d3a">.</span></p><h1>Stop outreach?</h1><p style="color:#6b665c">Confirm that we should not contact ${escapeHtml(companyName)} at this address.</p><form method="post" action="/api/unsubscribe/${encodeURIComponent(token)}"><button style="border:0;border-radius:3px;background:#1f4d3a;color:#f6f2ea;padding:13px 18px;font-weight:800">Confirm opt-out</button></form></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[character] ?? character);
}

if (process.env.NODE_ENV !== 'test') {
  const app = await createApp();
  const server = app.listen(config.port, () => console.log(`AdForge production engine running at ${config.publicUrl}`));
  const shutdown = () => { server.close(() => { void closeBrowser().finally(() => process.exit(0)); }); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}
