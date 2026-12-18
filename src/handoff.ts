import { randomUUID } from 'node:crypto';
import { sendPilotHandoff } from './notifications.js';
import { readyForClientReview } from './review.js';
import type { ProjectStore } from './store.js';
import type { Project } from './types.js';

/** A paid pilot that has not yet received the one customer handoff email. */
export function pilotHandoffPending(project: Project): boolean {
  return Boolean(
    project.paidAt &&
    project.paidPlan !== 'membership' &&
    !project.refundedAt &&
    !project.reviewSentAt &&
    (!project.pilotHandoffEmail || (project.pilotHandoffEmail === 'receipt' && readyForClientReview(project))) &&
    project.intake.contactEmail,
  );
}

/**
 * Sends the post-$499 email once. The claim is recorded only after the provider accepts it,
 * and the idempotency key is the project id, so a retry cannot deliver a second copy.
 */
export async function deliverPilotHandoff(store: ProjectStore, project: Project): Promise<void> {
  if (!pilotHandoffPending(project)) return;
  const kind = await sendPilotHandoff(project);
  if (kind === 'off') return;
  await store.claimOnce(project.id, (current) => {
    if (!pilotHandoffPending(current)) return false;
    current.pilotHandoffEmail = kind;
    if (kind === 'review' && !current.reviewSentAt && readyForClientReview(current)) {
      current.reviewSentAt = new Date().toISOString();
    }
    current.events.push({
      id: randomUUID(),
      at: new Date().toISOString(),
      type: 'note',
      message: kind === 'review' ? 'Review link emailed to the client' : 'Payment receipt emailed to the client',
    });
    return true;
  });
}
