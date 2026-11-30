/**
 * The top of a shopping list: add something to buy, and see what it is about time to buy again.
 *
 * What was bought is what was ticked off: the scope reads each item's rhythm from those ticks
 * (`spec/shopping.ts`) and suggests the ones that are about due and not on the list. A suggestion
 * is only ever offered — adding it is a tap, "not now" holds it back for about one of its rhythms.
 * Typing completes from everything bought on the list before.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Icon, Input } from '@canopy/ui';
import { itemKey } from '@canopy/scope-drive/spec/model';
import { listSuggestions, snoozeSuggestion, type ListSuggestions, type Task } from './api';

/** "about monthly", in words someone would say about buying something. */
export function rhythmLabel(days: number): string {
  if (days < 1.5) return 'daily';
  if (days <= 10) return `every ${Math.round(days)} days`;
  if (days <= 24) return `every ${Math.round(days / 7)} weeks`;
  if (days <= 45) return 'about monthly';
  if (days <= 300) return `every ${Math.round(days / 30)} months`;
  return 'about yearly';
}

export function ShoppingAdd({ listId, open, canWrite, version, onAdd, onError }: {
  listId: string;
  /** What is on the list now: not suggested, not offered as a completion. */
  open: readonly Task[];
  canWrite: boolean;
  /** Changes whenever the list was read again, so the suggestions follow. */
  version: number;
  onAdd: (title: string) => void;
  onError: (message: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [read, setRead] = useState<ListSuggestions | null>(null);
  // Added here since the last read: gone from the chips at once.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  // Held back here: kept out of every read until the server has taken the hold, as one asked before
  // that still suggests it. A read asked afterwards speaks for itself again.
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const taken = useRef(new Set<string>());
  const release = (keys: readonly string[]) => setHeld(current => new Set([...current].filter(key => !keys.includes(key))));
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    const known = [...taken.current];
    listSuggestions(listId).then(next => {
      if (!live) return;
      for (const key of known) taken.current.delete(key);
      release(known);
      setRead(next);
      setHidden(new Set());
    }, () => { /* Suggestions are a nicety. */ });
    return () => { live = false; };
  }, [listId, version]);

  const onList = useMemo(() => new Set(open.map(task => itemKey(task.title))), [open]);
  const heldKey = (key: string) => `${listId}\n${key}`;
  const suggestions = (read?.suggestions ?? []).filter(s => !onList.has(s.key) && !hidden.has(s.key) && !held.has(heldKey(s.key)));
  const completions = (read?.known ?? []).filter(k => !onList.has(k.key));
  const hide = (key: string) => setHidden(current => new Set(current).add(key));

  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    // Written as it was bought before, so the list keeps one name for one thing.
    const known = completions.find(k => k.key === itemKey(trimmed));
    onAdd(known?.title ?? trimmed);
    hide(itemKey(trimmed));
    setTitle('');
    input.current?.focus();
  };

  return <div className="border-b">
    {canWrite ? <form onSubmit={e => { e.preventDefault(); submit(); }} className="flex items-center gap-2 px-4 py-3">
      <Input ref={input} value={title} onChange={e => setTitle(e.currentTarget.value)} placeholder="Add something to buy" aria-label="New item"
        maxLength={500} list={`bought-${listId}`} autoComplete="off" className="min-w-48 flex-1" />
      <datalist id={`bought-${listId}`}>
        {completions.map(k => <option key={k.key} value={k.title} />)}
      </datalist>
      <Button type="submit" size="sm" disabled={!title.trim()}><Icon name="plus" size={15} /> Add</Button>
    </form> : null}
    {suggestions.length > 0 ? <section aria-label="Time to buy again?" className="px-4 pb-3">
      <h3 className="pb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Time to buy again?</h3>
      <ul className="flex flex-wrap gap-2">
        {suggestions.map(s => <li key={s.key} className="inline-flex items-center rounded-full border bg-background text-sm">
          <button type="button" disabled={!canWrite} onClick={() => { hide(s.key); onAdd(s.title); }}
            title={`Bought ${s.times} times, ${rhythmLabel(s.everyDays)}. Last ${Math.round(s.sinceDays)} days ago.`}
            aria-label={`Add ${s.title}`} className="inline-flex items-center gap-1.5 rounded-l-full py-1 pl-2.5 pr-2 hover:bg-accent disabled:opacity-60">
            <Icon name="plus" size={13} />
            <span>{s.title}</span>
            <span className="text-xs text-muted-foreground">{rhythmLabel(s.everyDays)}</span>
          </button>
          {canWrite ? <button type="button" aria-label={`Not now: ${s.title}`} title="Not now"
            onClick={() => {
              const key = heldKey(s.key);
              setHeld(current => new Set(current).add(key));
              snoozeSuggestion(listId, s.key).then(() => { taken.current.add(key); }, () => {
                release([key]);
                onError(`Could not hold back “${s.title}”. It may be suggested again.`);
              });
            }}
            className="rounded-r-full border-l px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <Icon name="x" size={13} />
          </button> : null}
        </li>)}
      </ul>
    </section> : null}
  </div>;
}
