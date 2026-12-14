/**
 * The top of a shopping list: add something to buy, and see what it is about time to buy again.
 *
 * What was bought is what was ticked off: the scope reads each item's rhythm from those ticks
 * (`spec/shopping.ts`) and suggests the ones that are about due and not on the list. A suggestion
 * is only ever offered — adding it is a tap, "not now" holds it back for about one of its rhythms.
 * Typing completes from everything bought on the list before.
 *
 * What kind of shop sells it is guessed from its name as it is typed (`suggestStoreType`) and shown
 * beside the field, to change before adding; `$bygg` or `$IKEA` in the name says it instead, and
 * `/Altan` puts it in a project.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Icon, Input, cn } from '@canopy/ui';
import { itemKey, STORE_TYPE_NAMES, STORE_TYPES, suggestStoreType } from '@canopy/scope-drive/spec/model';
import { listSuggestions, snoozeSuggestion, type ListSuggestions, type Project, type Store, type StoreType, type Task } from './api';
import { parseQuickAdd, tokenKey, type QuickKind } from './quick-add';
import { today } from './schedule-dates';

/** A thing to buy as added: its name, and where it is bought and for which project when said. */
export interface NewItem { title: string; storeType: StoreType | null; storeId?: string; projectId?: string }

const SHOPPING_KINDS: ReadonlySet<QuickKind> = new Set(['store', 'project']);

/** "about monthly", in words someone would say about buying something. */
export function rhythmLabel(days: number): string {
  if (days < 1.5) return 'daily';
  if (days <= 10) return `every ${Math.round(days)} days`;
  if (days <= 24) return `every ${Math.round(days / 7)} weeks`;
  if (days <= 45) return 'about monthly';
  if (days <= 300) return `every ${Math.round(days / 30)} months`;
  return 'about yearly';
}

export function ShoppingAdd({ listId, open, canWrite, version, projects = [], stores = [], onAdd, onError }: {
  listId: string;
  /** The space's projects, for `/name`; none on a project's own page. */
  projects?: readonly Project[];
  /** The space's stores, for `$name`. */
  stores?: readonly Store[];
  /** What is on the list now: not suggested, not offered as a completion. */
  open: readonly Task[];
  canWrite: boolean;
  /** Changes whenever the list was read again, so the suggestions follow. */
  version: number;
  onAdd: (item: NewItem) => void;
  onError: (message: string) => void;
}) {
  const [title, setTitle] = useState('');
  // Picked beside the field: outranks the guess until the item is added. '' is "not said".
  const [picked, setPicked] = useState<StoreType | '' | null>(null);
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(new Set());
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

  const said = useMemo(() => parseQuickAdd(title, {
    today: today(), projects: projects.filter(p => p.status !== 'done'), stores, ignored, kinds: SHOPPING_KINDS,
  }), [title, projects, stores, ignored]);
  const guess = said.storeType ?? (said.storeId ? null : suggestStoreType(said.title));
  const where: StoreType | '' = picked ?? guess ?? '';

  /** An item named by a suggestion or a completion: where it is bought is guessed from its name alone. */
  const item = (name: string): NewItem => ({ title: name, storeType: suggestStoreType(name) });
  const submit = () => {
    const trimmed = said.title.trim();
    if (!trimmed) return;
    // Written as it was bought before, so the list keeps one name for one thing.
    const known = completions.find(k => k.key === itemKey(trimmed));
    onAdd({
      title: known?.title ?? trimmed, storeType: where || null,
      // A store said in the name pins it, whatever kind was picked beside the field: its chip says so.
      ...(said.storeId ? { storeId: said.storeId } : {}),
      ...(said.projectId ? { projectId: said.projectId } : {}),
    });
    hide(itemKey(trimmed));
    setTitle(''); setPicked(null); setIgnored(new Set());
    input.current?.focus();
  };

  return <div className="border-b">
    {canWrite ? <form onSubmit={e => { e.preventDefault(); submit(); }} className="flex flex-wrap items-center gap-2 px-4 py-3">
      <Input ref={input} value={title} onChange={e => {
        const value = e.currentTarget.value, lower = value.toLowerCase();
        setTitle(value);
        if (!value) setPicked(null);
        // Words turned back into text are read again once they have left the name and come back, as in the task field.
        setIgnored(current => {
          const kept = [...current].filter(key => lower.includes(key.slice(key.indexOf(':') + 1)));
          return kept.length === current.size ? current : new Set(kept);
        });
      }}
        placeholder="Add something to buy, e.g. “Trall 28x120 $bygg”" aria-label="New item"
        maxLength={500} list={`bought-${listId}`} autoComplete="off" className="min-w-48 flex-1" />
      <datalist id={`bought-${listId}`}>
        {completions.map(k => <option key={k.key} value={k.title} />)}
      </datalist>
      {said.storeId ? null : <select aria-label="Where to buy" value={where} onChange={e => setPicked(e.currentTarget.value as StoreType | '')}
        className={cn('h-9 max-w-40 rounded-md border border-input bg-transparent px-2 text-sm shadow-xs', picked === null && guess && 'text-primary')}
        title={picked === null && guess ? 'Guessed from the name: change it if it is wrong' : undefined}>
        <option value="">Where to buy?</option>
        {STORE_TYPES.map(type => <option key={type} value={type}>{STORE_TYPE_NAMES[type].en}</option>)}
      </select>}
      <Button type="submit" size="sm" disabled={!said.title.trim()}><Icon name="plus" size={15} /> Add</Button>
      {said.tokens.length > 0 ? <ul aria-label="Read from the name" className="flex basis-full flex-wrap gap-1.5">
        {said.tokens.map(token => <li key={`${token.kind}:${token.start}`}>
          <button type="button" onClick={() => setIgnored(current => new Set(current).add(tokenKey(token)))} title={`Keep “${token.text}” as text`}
            className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary hover:bg-primary/15">
            <Icon name={token.kind === 'project' ? 'folder' : 'shopping-cart'} size={12} />
            {token.kind === 'store' ? (token.storeId ? `Only at ${token.name}` : token.name) : token.kind === 'project' ? token.name : token.text}
            <Icon name="x" size={12} className="opacity-60" />
          </button>
        </li>)}
      </ul> : null}
    </form> : null}
    {suggestions.length > 0 ? <section aria-label="Time to buy again?" className="px-4 pb-3">
      <h3 className="pb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Time to buy again?</h3>
      <ul className="flex flex-wrap gap-2">
        {suggestions.map(s => <li key={s.key} className="inline-flex items-center rounded-full border bg-background text-sm">
          <button type="button" disabled={!canWrite} onClick={() => { hide(s.key); onAdd(item(s.title)); }}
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
