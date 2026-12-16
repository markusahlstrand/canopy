import { taskDatesProblem } from '@canopy/scope-drive/spec/model';

/** A repeat starts today unless the person gave a date. A later show date adds nothing. */
export function quickTaskDates(today: string, when: string | undefined, repeats: boolean, showFrom?: string) {
  const due = when || (repeats ? today : null);
  return { due, ...(showFrom && !taskDatesProblem(due, showFrom) ? { showFrom } : {}) };
}

/** Editing an existing task must not silently drop either its repeat or its show rule. */
export function taskDateError(due: string, repeats: boolean, showFrom: string | null): string | null {
  if (repeats && !due) return 'A repeating task needs a due date.';
  return taskDatesProblem(due || null, showFrom) ? 'Show it from a day on or before it’s due.' : null;
}
