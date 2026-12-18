import { deliverPilotHandoff } from './handoff.js';
import { readyForClientReview } from './review.js';
import { randomUUID } from 'node:crypto';
import { customerEmailEnabled, sendMembershipFollowUp } from './notifications.js';
import type { ProjectStore } from './store.js';
import { paymentsEnabled } from './stripe.js';
import type { Project } from './types.js';

const DAY_MS = 86_400_000;

export const FOLLOW_UP_DAYS = { day3: 3, day7: 7 } as const;
export type FollowUpId = keyof typeof FOLLOW_UP_DAYS;

/** Customer email and the membership price are both required. Otherwise nobody is emailed. */
export function followUpsEnabled(): boolean {
  return customerEmailEnabled() && paymentsEnabled('membership');
}

/**
 * Day-3 and day-7 touches still owed to a paid $499 customer who has not started membership
 * and has not been refunded. Timing is measured from reviewSentAt and ignores anything already recorded.
 */
export function followUpTouches(project: Project, now = Date.now()): FollowUpId[] {
  if (!project.paidAt || project.paidPlan !== 'pilot' || !project.reviewSentAt) return [];
  if (project.refundedAt || project.membershipStartedAt || !project.intake.contactEmail) return [];
  const start = Date.parse(project.reviewSentAt);
  if (!Number.isFinite(start)) return [];
  const sent = project.membershipFollowUps ?? {};
  const age = now - start;
  if (project.membershipOptOut || age < 3 * DAY_MS || age >= 14 * DAY_MS || sent.day7) return [];
  if (age < 7 * DAY_MS) return sent.day3 ? [] : ['day3'];
  if (sent.day3 && now - Date.parse(sent.day3) < 2 * DAY_MS) return [];
  return ['day7'];
}

/** Sends every due follow-up once. Safe to run again after a restart: sent touches live on the project. */
export async function runMembershipFollowUps(store: ProjectStore, now = Date.now()): Promise<number> {
  if (running || !followUpsEnabled()) return 0;
  running = true;
  let sent = 0;
  try {
    for (const project of await store.list()) {
      for (const touch of followUpTouches(project, now)) {
        const fresh = await store.get(project.id);
        if (!fresh || !followUpTouches(fresh, now).includes(touch)) continue;
        try {
          if (!await sendMembershipFollowUp(fresh, touch, now)) continue;
        } catch (error) {
          console.error('Membership follow-up failed:', fresh.id, error);
          continue;
        }
        const recorded = await store.claimOnce(fresh.id, (current) => {
          if (current.membershipFollowUps?.[touch]) return false;
          current.membershipFollowUps = { ...(current.membershipFollowUps ?? {}), [touch]: new Date(now).toISOString() };
          current.events.push({
            id: randomUUID(),
            at: new Date(now).toISOString(),
            type: 'note',
            message: touch === 'day3' ? 'Day 3 membership follow-up emailed' : 'Day 7 membership follow-up emailed',
          });
          return true;
        });
        if (recorded) sent += 1;
      }
    }
    return sent;
  } finally {
    running = false;
  }
}

let running = false;
let scheduled = false;

/** One pass shortly after boot, then every 15 minutes. The timer does not keep the process alive. */
export function startMembershipFollowUps(store: ProjectStore): void {
  if (scheduled || process.env.NODE_ENV === 'test') return;
  scheduled = true;
  const tick = async () => {
    try {
      if (customerEmailEnabled()) {
        for (const project of await store.list()) {
          if (project.pilotHandoffEmail === 'receipt' && readyForClientReview(project)) {
            try { await deliverPilotHandoff(store, project); }
            catch (error) { console.error('Review delivery failed', project.id, error); }
          }
        }
      }
      await runMembershipFollowUps(store);
    } catch (error) { console.error('Delivery scheduler failed', error); }
  };
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 15 * 60_000).unref();
}
