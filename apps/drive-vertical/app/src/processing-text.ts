/** The words a processing run is told in. Kept apart from the panels so any of them can use it. */
import type { ProcessingRun } from './api';

export const RUN_TITLE: Record<ProcessingRun['kind'], string> = {
  text: 'Reading the text',
  label: 'Document AI',
  entities: 'People and companies',
  flow: 'Flow',
  'flow-backfill': 'Flow over existing files',
};

/** How a finished run ended, by the outcome its job recorded. */
const OUTCOME: Record<string, string> = {
  labelled: 'Labelled and described',
  extracted: 'Read',
  proposed: 'Waiting for approval',
  'not-matching': 'Did not match the flow',
  'skipped:no-text': 'Skipped: there is no text to read',
  'skipped:not-extracted': 'Skipped: its text could not be read',
  'skipped:nothing-new': 'Nothing new to add',
  'skipped:already-read': 'Already read',
  'skipped:kept-changing': 'Skipped: the file kept changing',
  'skipped:disabled': 'Skipped: turned off in this space',
  'skipped:no-model': 'Skipped: no model is available here',
  'skipped:read-only': 'Skipped: you can’t change this file',
  'skipped:gone': 'Skipped: the file is gone',
};

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Where a run is, in one line. */
export function runStatus(run: ProcessingRun): string {
  switch (run.state) {
    case 'queued': return 'Queued';
    case 'running': return 'Working on it…';
    case 'waiting':
      if (run.waitingFor === 'text') return 'Waiting for its text to be read';
      if (run.waitingFor === 'cooldown') return run.nextAttemptAt ? `Waiting out its daily limit, until ${clock(run.nextAttemptAt)}` : 'Waiting out its daily limit';
      return run.nextAttemptAt ? `Starts at ${clock(run.nextAttemptAt)}` : 'Waiting';
    case 'retrying': {
      const when = run.nextAttemptAt ? ` at ${clock(run.nextAttemptAt)}` : '';
      return `Trying again${when}${run.error ? ` — ${run.error}` : ''}`;
    }
    case 'done': return (run.outcome && OUTCOME[run.outcome]) || 'Done';
    case 'failed': return `Failed${run.error ? `: ${run.error}` : ''}`;
  }
}

export const isActive = (run: ProcessingRun) => run.state !== 'done' && run.state !== 'failed';
