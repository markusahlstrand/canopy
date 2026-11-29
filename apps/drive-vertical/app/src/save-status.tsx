/**
 * What says whether everything is saved: a note in the topbar while changes are on their way
 * (and briefly once they have landed), and a list of the ones that did not make it.
 */
import { useEffect, useState } from 'react';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, Icon } from '@canopy/ui';
import { useNavigationGuard } from './navigation-guards';
import { dismissWrite, retryWrite, useSavedCount, useWrites } from './pending-writes';

/** How long "Saved" stays after the last change lands. */
export const SAVED_NOTE_MS = 2_000;

const changes = (n: number) => `${n} ${n === 1 ? 'change' : 'changes'}`;

export function SaveStatus() {
  const saving = useWrites().filter(w => w.status === 'saving');
  const failed = useWrites().some(w => w.status === 'failed');
  // Leaving the space or closing the tab asks first while anything is unsaved.
  useNavigationGuard(saving.length > 0, saving.at(-1)?.id);
  const saved = useSavedCount();
  const [fresh, setFresh] = useState(false);
  const [shownAt] = useState(saved);
  useEffect(() => {
    if (saved === shownAt) return;
    setFresh(true);
    const timer = setTimeout(() => setFresh(false), SAVED_NOTE_MS);
    return () => clearTimeout(timer);
  }, [saved, shownAt]);

  const text = saving.length ? `Saving ${changes(saving.length)}…` : fresh && !failed ? 'All changes saved' : null;
  // The region stays mounted so a screen reader hears each change of its words.
  // Empty, it takes back the gap the topbar would otherwise leave around nothing.
  return <div role="status" aria-label="Save status" className="flex shrink-0 items-center empty:-ml-2 sm:empty:-ml-3">
    {saving.length ? <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* On a phone the spinner alone: the topbar has no room beside the folder's name. */}
        <button type="button" title={text!} className="flex h-9 items-center gap-1.5 rounded-md px-0.5 text-xs text-muted-foreground hover:bg-accent sm:px-2">
          <Icon name="refresh" size={14} className="animate-spin" />
          <span className="sr-only lg:not-sr-only">{text}</span>
          <span aria-hidden className="hidden font-medium sm:inline lg:hidden">{saving.length}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <p className="px-2 py-1.5 text-xs font-medium">Not saved yet</p>
        <ul className="max-h-60 overflow-auto px-2 pb-1.5 text-xs text-muted-foreground">
          {saving.map(w => <li key={w.id} className="truncate py-0.5" title={w.label}>{w.label}</li>)}
        </ul>
      </DropdownMenuContent>
    </DropdownMenu> : text ? <span title={text} className="flex items-center gap-1.5 px-0.5 text-xs text-muted-foreground sm:px-2">
      <Icon name="circle-check" size={14} />
      <span className="sr-only lg:not-sr-only">{text}</span>
    </span> : null}
  </div>;
}

/** Beside a row whose change is still being saved. */
export function SavingMark() {
  return <span title="Not saved yet" className="inline-flex shrink-0 text-muted-foreground">
    <Icon name="refresh" size={13} className="animate-spin" />
    <span className="sr-only">Saving…</span>
  </span>;
}

/** The changes that were not saved. Each has already been undone on screen. */
export function SaveFailures() {
  const failed = useWrites().filter(w => w.status === 'failed');
  if (!failed.length) return null;
  return <section role="alert" aria-label="Changes not saved" className="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm">
    <ul className="flex max-h-40 flex-col gap-1 overflow-auto">
      {failed.map(w => <li key={w.id} className="flex flex-wrap items-center gap-x-2">
        <Icon name="alert-triangle" size={14} className="shrink-0 text-destructive" />
        <span className="min-w-0 flex-1"><span className="font-medium">Not saved: {w.label}.</span> <span className="text-muted-foreground">{w.error}</span></span>
        {w.retryable ? <Button size="sm" variant="outline" onClick={() => retryWrite(w.id)}>Try again</Button> : null}
        <Button size="sm" variant="ghost" onClick={() => dismissWrite(w.id)}>Dismiss</Button>
      </li>)}
    </ul>
  </section>;
}
