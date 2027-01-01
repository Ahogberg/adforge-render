import { deliverPilotHandoff } from './handoff.js';
import { scrapeBrand } from './brand.js';
import { config } from './config.js';
import { demoSourceTranscript, generateCampaign, isLiveAi, repairCampaign, transcribeFile, type CampaignContext } from './ai.js';
import { ClientStore } from './client-store.js';
import { inspectCampaign } from './quality.js';
import { uniqueGuideSlug } from './guide-page.js';
import { renderArtifacts } from './render.js';
import { ProjectStore } from './store.js';
import type { BrandProfile, Project, ProjectArtifacts, QualityReport } from './types.js';

const MAX_REPAIR_ATTEMPTS = 1;

type Task = () => Promise<void>;

class WorkQueue {
  private active = 0;
  private waiting: Task[] = [];

  constructor(private readonly concurrency: number) {}

  add(task: Task): void {
    this.waiting.push(task);
    this.drain();
  }

  private drain(): void {
    while (this.active < this.concurrency && this.waiting.length) {
      const task = this.waiting.shift();
      if (!task) return;
      this.active += 1;
      void task().finally(() => { this.active -= 1; this.drain(); });
    }
  }
}

export class ProductionPipeline {
  private queue = new WorkQueue(config.maxConcurrentJobs);
  private enqueued = new Set<string>();

  constructor(private readonly store: ProjectStore, private readonly clients: ClientStore) {}

  enqueue(projectId: string): void {
    if (this.enqueued.has(projectId)) return;
    this.enqueued.add(projectId);
    this.queue.add(async () => {
      try { await this.run(projectId); }
      finally { this.enqueued.delete(projectId); }
    });
  }

  private async run(projectId: string): Promise<void> {
    try {
      let project = await this.requireProject(projectId);
      // A real order never gets demo output: without the AI service the job stops with a clear reason.
      if (project.mode !== 'demo' && !isLiveAi()) throw new Error('The AI service is not configured (OPENAI_API_KEY is missing), so real productions are paused. Demo output is only used for demo projects.');
      await this.store.setStatus(projectId, 'transcribing', 16, 'Preparing and transcribing the source');
      let transcript = project.transcript;
      if (!transcript && project.sourceFile) transcript = await transcribeFile(project.sourceFile);
      const mediaTranscript = transcript;
      if (project.worksheet) {
        const { notes, sections } = project.worksheet;
        transcript = [transcript, 'Publisher episode notes (not verbatim speech):', notes,
          'Editorial worksheet (original suggestions, never quote as speech):',
          ...sections.map(s => s.heading + '\n' + s.text)].filter(Boolean).join('\n\n');
      }
      if (!transcript) {
        // Demo projects have no upload; never send a placeholder path to the transcription API.
        if (project.mode === 'demo') transcript = demoSourceTranscript();
        else throw new Error('A source upload or transcript is required before production can begin. Add the recording or transcript to this project, then run it again.');
      }
      project = await this.store.update(projectId, { transcript: project.worksheet ? mediaTranscript : transcript });

      await this.store.setStatus(projectId, 'extracting', 32, 'Extracting brand and source signals');
      let brand: BrandProfile;
      try { brand = await scrapeBrand(project.intake.website, project.intake.primaryColor); }
      catch (error) {
        brand = fallbackBrand(project);
        await this.store.update(projectId, { brand }, { type: 'note', message: `Brand URL could not be read automatically; safe fallback profile applied (${messageOf(error)}).` });
      }
      project = await this.store.update(projectId, { brand });

      // Brand memory: every run reads the client's accumulated rules, voice, and history.
      const client = await this.clients.upsertFromIntake(project.intake);
      if (project.clientId !== client.id) project = await this.store.update(projectId, { clientId: client.id });

      // The new draft, its quality report and its rendered files are kept off the project until all
      // three are done and the draft has passed the quality gate. Until then the review page keeps
      // showing the last version that passed, and a draft that fails is never shown to anyone.
      await this.store.setStatus(projectId, 'writing', 52, 'Developing the guide and campaign assets');
      const context: CampaignContext = {
        intake: project.intake, brand, transcript, revisionNote: project.revisionNote, client,
        onStage: (message) => this.store.update(projectId, {}, { type: 'status', message }),
      };
      let bundle = await generateCampaign(context);

      await this.store.setStatus(projectId, 'quality-check', 72, 'Checking completeness, source coverage, and consistency');
      let quality: QualityReport = inspectCampaign(bundle, transcript, client.memory);
      for (let attempt = 1; quality.blockers.length && attempt <= MAX_REPAIR_ATTEMPTS; attempt += 1) {
        const failures = quality.checks.filter((check) => check.status === 'fail').map((check) => `${check.name}: ${check.detail}`);
        await this.store.update(projectId, {}, { type: 'note', message: `Quality gate failed; repairing. ${failures.join(' ')}` });
        bundle = await repairCampaign(context, bundle, failures);
        quality = inspectCampaign(bundle, transcript, client.memory);
      }
      if (quality.blockers.length) throw new Error(`Quality gate failed: ${quality.blockers.join(', ')}`);

      await this.store.setStatus(projectId, 'rendering', 84, 'Rendering the guide, LinkedIn visuals, and clips');
      if (!project.guideSlug) project = await this.store.update(projectId, { guideSlug: uniqueGuideSlug(project, await this.store.list()) });
      const artifacts = await renderArtifacts({ ...project, bundle, quality }, { onStage: (message) => this.store.update(projectId, {}, { type: 'status', message }) });
      if (artifacts.notes?.length) await this.store.update(projectId, {}, { type: 'note', message: `Rendering notes: ${artifacts.notes.join(' ')}` });
      const ready = await this.store.update(projectId, { bundle, quality, artifacts, status: 'client-review', progress: 100, error: undefined }, { type: 'status', message: `Campaign ready for one consolidated review (${describeArtifacts(artifacts)})` });
      if (ready.pilotHandoffEmail === 'receipt') {
        await deliverPilotHandoff(this.store, ready).catch(error => console.error('Review delivery pending retry', error));
      }
    } catch (error) {
      await this.store.update(projectId, { status: 'failed', error: messageOf(error) }, { type: 'error', message: messageOf(error) });
    }
  }

  /**
   * Renders the files again from the approved draft, without writing or any AI call: for template and
   * layout fixes on a finished campaign. The draft, its quality report and the review status stay as they are.
   */
  rerender(projectId: string): void {
    if (this.enqueued.has(projectId)) return;
    this.enqueued.add(projectId);
    this.queue.add(async () => {
      try {
        const project = await this.requireProject(projectId);
        if (!project.bundle || !project.quality) throw new Error('Only a finished campaign can be rendered again');
        const status = project.status;
        await this.store.update(projectId, {}, { type: 'status', message: 'Rendering the files again from the approved draft' });
        const artifacts = await renderArtifacts(project, { onStage: (message) => this.store.update(projectId, {}, { type: 'status', message }) });
        await this.store.update(projectId, { artifacts, status }, { type: 'note', message: `Files rendered again (${describeArtifacts(artifacts)})` });
      } catch (error) {
        await this.store.update(projectId, {}, { type: 'error', message: `Rendering again failed: ${messageOf(error)}` });
      } finally { this.enqueued.delete(projectId); }
    });
  }

  private async requireProject(id: string): Promise<Project> {
    const project = await this.store.get(id);
    if (!project) throw new Error('Project not found');
    return project;
  }
}

function fallbackBrand(project: Project): BrandProfile {
  return {
    title: project.intake.companyName,
    description: project.intake.offer,
    logoUrl: '',
    primaryColor: project.intake.primaryColor,
    backgroundColor: '#ffffff',
    textColor: '#171717',
    // Empty so the guide uses the house type pairing rather than matching a generic Arial.
    fontFamily: '',
    borderRadius: '4px',
    voiceSample: project.intake.toneNotes,
    sourceUrl: project.intake.website,
  };
}

function describeArtifacts(artifacts: ProjectArtifacts): string {
  const parts = ['guide PDF', 'landing page'];
  if (artifacts.carouselSlides?.length) parts.push(`${artifacts.carouselSlides.length}-slide carousel`);
  if (artifacts.postCards?.length) parts.push(`${artifacts.postCards.length} post visuals`);
  if (artifacts.motionClips?.length) parts.push(`${artifacts.motionClips.length} motion clip${artifacts.motionClips.length === 1 ? '' : 's'}`);
  if (artifacts.trailer) parts.push(`a ${Math.round(artifacts.trailer.durationSeconds)} s episode trailer`);
  if (artifacts.speakerClips?.length) parts.push(`${artifacts.speakerClips.length} clip${artifacts.speakerClips.length === 1 ? '' : 's'} from the recording`);
  return parts.join(', ');
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }
