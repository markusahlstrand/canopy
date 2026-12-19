/** What a space's source is doing, in words. Shared by space settings (v1) and Connections (v2). */
import type { SourceSignIn, SourceStatus, SourceSyncOutcome, SourceSyncReport } from './api';
import { connectorOf } from './source-abilities';

/** What a source is called to a person. One nobody listed is only "the source", never another connector's name. */
export const sourceLabel = (provider: string | undefined) => older[provider ?? ''] ?? connectorOf(provider).label;
/** Sources the older drive had and this one has no connector for. */
const older: Record<string, string> = { 'canopy.synology': 'Synology NAS', 'canopy.github': 'GitHub repository' };

export const when = (iso: string) => new Date(iso).toLocaleString();
const documents = (count: number) => `${count} ${count === 1 ? 'document' : 'documents'}`;

/**
 * What a full read found, said so the numbers add up. `files` counts what the source holds HERE,
 * one file per placement: a3doc files one document in several folders (its categories), and each
 * placement is its own file, so a space usually holds more files than a3doc has documents. Files only
 * in Canopy (a flow's copies, uploads still on their way) are not in either number.
 */
export function fullReadSummary(report: Pick<SourceSyncReport, 'total' | 'read' | 'skipped' | 'files'>): string {
  const read = report.read === report.total ? `all ${documents(report.total)} read` : `${report.read} of ${documents(report.total)} read`;
  const landed = report.read - report.skipped;
  const files = `${report.files} ${report.files === 1 ? 'file' : 'files'} here`;
  // A likely reason, not a proven one: a held document can also outlive a read that missed it.
  if (report.files > landed) return `${read}, ${files}: a document can sit in more than one a3doc folder, and shows in each`;
  if (report.files === landed) return `${read}, one file here for each`;
  return `${read}, ${files}`;
}

/** Why a3doc wants a person, and what that means for the space. */
export function signInNote({ reason, since }: SourceSignIn, provider?: string, waiting = 0): string {
  const label = sourceLabel(provider);
  const why = reason === 'mfa' ? `${label} now asks for a code when this user signs in.`
    : reason === 'refused' ? `${label} refused the saved login.` : `The ${label} sign-in has ended.`;
  const held = waiting === 1 ? ' 1 file waits to be sent, and goes by itself after a sign-in.' : waiting ? ` ${waiting} files wait to be sent, and go by themselves after a sign-in.` : '';
  return `${why} Nothing has synced since ${when(since)}.${held}`;
}

/**
 * Why a connected space holds what it holds, in the order worth reading: a failure, then what the
 * last full read found. Shared by space settings and the empty folder, where the question comes up.
 */
export function sourceSyncNote({ source, binding, report, signIn, waiting }: SourceStatus): { failed: boolean; text: string } | null {
  if (!source) return null;
  // First: every failure after it only repeats that nobody has signed in.
  if (signIn) return { failed: true, text: signInNote(signIn, source.provider, waiting) };
  if (binding?.lastError && (!binding.lastSyncedAt || binding.lastError.at > binding.lastSyncedAt)) return { failed: true, text: `Last sync failed ${when(binding.lastError.at)}: ${binding.lastError.message}` };
  // `error` only says that the last request failed, whatever the reason: an address Canopy may not
  // reach or a proxy's answer, as well as a key. The sync says which, so S3's login is not blamed here.
  if (source.provider === 'canopy.s3' && binding?.status === 'error') return { failed: true, text: 'The last request to S3 failed. Canopy tries again by itself; Sync now shows the reason if it is still there.' };
  if (binding && binding.status !== 'active') return { failed: true, text: `The ${sourceLabel(source.provider)} login needs attention (${binding.status}). Connect again with current details.` };
  if (!report) return { failed: false, text: binding?.lastSyncedAt ? `Last synced ${when(binding.lastSyncedAt)}.` : 'The first sync is under way. Folders and documents appear here as it lands them.' };
  if (report.total === 0) return { failed: true, text: `a3doc listed no documents in this folder for this login (checked ${when(report.at)}). Check the folder, and that this user can see it in a3doc.` };
  if (report.skipped > 0) {
    const ids = report.skippedContainers.length ? ` They name a3doc folder ${report.skippedContainers.join(', ')}.` : ' a3doc gave no folder for them.';
    return { failed: true, text: `${report.skipped} of ${documents(report.read)} read were skipped because a3doc files them outside this folder.${ids}` };
  }
  if (!report.complete) return { failed: false, text: `Syncing: read ${report.read} of ${documents(report.total)} so far.` };
  return { failed: false, text: `Last full read ${when(report.at)}: ${fullReadSummary(report)}.` };
}

/** What a **Sync now** did, in a sentence. */
export function syncOutcomeNote(o: SourceSyncOutcome, label = 'the source'): { failed: boolean; text: string } {
  const more = o.pending ? ' More is left; it continues on the next sync.' : '';
  switch (o.outcome) {
    case 'landed': return { failed: false, text: `Synced: new or changed documents arrived.${more}` };
    case 'unchanged': return { failed: false, text: `Synced: nothing changed in ${label}.${more}` };
    case 'in-progress': return { failed: false, text: 'A sync is already running. Documents appear as it lands them.' };
    case 'failed': return { failed: true, text: `Sync failed: ${o.error ?? 'the platform gave no reason.'}` };
  }
}

/** How often a page re-reads the status until the first sync has finished. */
export const FIRST_SYNC_POLL_MS = 10_000;
