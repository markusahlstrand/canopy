import type { ProcessingRun } from '../../api';
import { RUN_TITLE, runStatus } from '../../processing-text';
import type { Change, Space } from '../data';
import { entryOf, stampOf, type Entry } from './log';

export type SourceChange = { id: string; op: string; kind: string; name: string; newName: string | null; at: string; state: 'sending' | 'failed'; error: string | null; waiting: boolean };

const VERBS: Record<string, string> = { 'create-folder': 'Make folder', rename: 'Rename', move: 'Move', delete: 'Delete' };

/** A run of background work on a file, as a line. */
export function runEntry(space: { site: { slug: string; name: string } }, run: ProcessingRun): Entry {
  const done = run.state === 'done' || run.state === 'failed';
  return {
    id: `${space.site.slug}:run:${run.id}`,
    at: Date.parse(done ? (run.endedAt ?? run.updatedAt) : run.startedAt) || 0,
    space: space.site.slug,
    spaceName: space.site.name,
    kind: 'ai',
    title: `${RUN_TITLE[run.kind]}${run.file ? ` · ${run.file.name}` : ' · every file in the space'}`,
    detail: run.state === 'failed' ? (run.error ?? 'No reason was given.') : run.state === 'done' && !run.outcome ? undefined : runStatus(run),
    state: run.state === 'failed' ? 'failed' : done ? 'done' : 'working',
  };
}

/** A change on its way to a connected space's own storage. */
export function sourceEntry(space: { site: { slug: string; name: string } }, change: SourceChange): Entry {
  const verb = VERBS[change.op] ?? 'Change';
  const id = `${space.site.slug}:source:${change.id}`;
  return {
    id,
    // The request's own time while it is sending; a refusal keeps that time, so the failure is dated from when it was first seen.
    at: change.state === 'failed' ? stampOf('failed:' + id) : Date.parse(change.at) || 0,
    space: space.site.slug,
    spaceName: space.site.name,
    kind: 'source',
    title: `${verb} “${change.name}” at its source`,
    detail: change.state === 'failed' ? (change.error ?? 'It was not made.') : change.waiting ? 'Waiting its turn' : undefined,
    state: change.state === 'failed' ? 'failed' : 'working',
  };
}

/**
 * One list from every part: what is working now (newest first), then what ended (newest first).
 * A write that is still on its way or refused is told from the space's queue, which knows better than the log.
 */
export function merge(parts: { spaces: Space[]; log: Entry[]; runs: Entry[]; source: Entry[] }): Entry[] {
  const live = new Map<string, Entry>();
  for (const space of parts.spaces)
    for (const change of space.changes as Change[]) {
      const state = change.error ? 'failed' : 'working';
      const id = `${space.site.slug}:${change.id}`;
      // Each keeps the time it was first seen so, drawn again, it does not look new.
      live.set(id, entryOf(space, change, state, stampOf(`${state}:${id}`)));
    }
  const all = new Map<string, Entry>();
  for (const e of [...parts.log, ...parts.runs, ...parts.source]) all.set(e.id, e);
  for (const [id, e] of live) {
    all.set(id, e);
  }
  const now = Date.now();
  const working = [...all.values()].filter((e) => e.state === 'working').map((e) => (e.at ? e : { ...e, at: now }));
  const ended = [...all.values()].filter((e) => e.state !== 'working');
  const recent = (a: Entry, b: Entry) => b.at - a.at;
  return [...working.sort(recent), ...ended.sort(recent)];
}

/** How many are working, and how many failed since the list was last looked at. */
export function summarize(list: Entry[], seen: number) {
  return {
    working: list.filter((e) => e.state === 'working').length,
    failed: list.filter((e) => e.state === 'failed' && e.at > seen).length,
  };
}

/** "just now", "4 min ago", "09:46", or the date. */
export function ago(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString()} ${time}`;
}
