import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import type { PreviewEngagementEvent } from './types.js';

interface PreviewAnalyticsShape { events: PreviewEngagementEvent[] }

const MAX_EVENTS_PER_PROSPECT = 250;
const MAX_EVENTS_TOTAL = 20_000;

export class PreviewAnalyticsStore {
  private writeChain: Promise<void> = Promise.resolve();

  private filePath(): string {
    return path.join(config.dataDir, 'preview-analytics.json');
  }

  async initialize(): Promise<void> {
    await mkdir(config.dataDir, { recursive: true });
    try { await readFile(this.filePath(), 'utf8'); }
    catch { await this.write({ events: [] }); }
  }

  async list(): Promise<PreviewEngagementEvent[]> {
    return (await this.read()).events;
  }

  async listByProspect(prospectId: string): Promise<PreviewEngagementEvent[]> {
    return (await this.read()).events.filter((event) => event.prospectId === prospectId);
  }

  async record(event: PreviewEngagementEvent): Promise<PreviewEngagementEvent> {
    return this.mutate((data) => {
      data.events.push(event);
      prune(data);
      return event;
    });
  }

  private async read(): Promise<PreviewAnalyticsShape> {
    try {
      const parsed = JSON.parse(await readFile(this.filePath(), 'utf8')) as PreviewAnalyticsShape;
      return { events: Array.isArray(parsed.events) ? parsed.events : [] };
    } catch {
      return { events: [] };
    }
  }

  private async write(data: PreviewAnalyticsShape): Promise<void> {
    const filePath = this.filePath();
    const temp = `${filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(data, null, 2), 'utf8');
    await rename(temp, filePath);
  }

  private async mutate<T>(callback: (data: PreviewAnalyticsShape) => T): Promise<T> {
    const run = this.writeChain.catch(() => undefined).then(async () => {
      const data = await this.read();
      const result = callback(data);
      await this.write(data);
      return result;
    });
    this.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }
}

function prune(data: PreviewAnalyticsShape): void {
  const counts = new Map<string, number>();
  const kept: PreviewEngagementEvent[] = [];
  for (let index = data.events.length - 1; index >= 0; index -= 1) {
    const event = data.events[index]!;
    const count = counts.get(event.prospectId) ?? 0;
    if (count >= MAX_EVENTS_PER_PROSPECT) continue;
    counts.set(event.prospectId, count + 1);
    kept.push(event);
    if (kept.length >= MAX_EVENTS_TOTAL) break;
  }
  data.events = kept.reverse();
}
