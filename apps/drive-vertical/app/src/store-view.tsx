/**
 * "I'm at the store": pick where you are, and see every unbought thing that store sells — from
 * every shopping list and every project of the space — under the project or list it is for.
 *
 * Made for a phone in a shop with no signal: it is drawn from this device's copy alone (`toBuy`,
 * the lists, projects and stores `refreshShopping` saves), sorted here with the scope's own rule
 * (`gatherStore`). Ticking one off ticks the item itself, on its own list: there is no copy of it
 * here to keep in step.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Icon, Input, cn,
} from '@canopy/ui';
import { gatherStore, STORE_TYPES, storeCovers } from '@canopy/scope-drive/spec/model';
import { ApiError, createStore, currentSite, deleteStore, updateStore, type Store, type StoreType, type Task } from './api';
import { FIELD, storeTypeName } from './tasks-view';
import { buying, READ_AGAIN_MS, refreshShopping, spaceKey, stillShown, storeRemoved, storesChanged, unreachable, useRevalidation, useSchedule, writeOrigin } from './schedule-store';
import { patchTasks, savingScheduleIds, scheduleWrites, type SchedulePatch } from './schedule-writes';
import { usePatches, useSettled } from './pending-writes';
import { SavedCopyNote } from './saved-copy-note';
import { SavingMark } from './save-status';

const RECENT_KEY = 'canopy.store.recent';
const recentKey = () => `${RECENT_KEY}:${currentSite() ?? ''}`;

/** The stores picked here lately, newest first. */
export function recentStores(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey()) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
function rememberStore(id: string): void {
  try { localStorage.setItem(recentKey(), JSON.stringify([id, ...recentStores().filter(other => other !== id)].slice(0, 20))); }
  catch { /* Remembered for this visit only. */ }
}

/** The stores, the ones picked lately first (newest first), then the rest by name. */
export function storesInOrder(stores: readonly Store[], recent: readonly string[]): Store[] {
  const rank = new Map(recent.map((id, i) => [id, i]));
  return [...stores].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity)
    || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
}

const finished = (task: Task) => task.status === 'completed' || task.status === 'cancelled';
const typesOf = (store: Store) => store.types.map(type => storeTypeName(type)).join(', ');

export function StoreView() {
  const saved = useSchedule();
  const here = saved.spaces.get(spaceKey());
  const patches = usePatches<SchedulePatch>('schedule');
  const saving = useMemo(() => savingScheduleIds(patches), [patches]);
  const [storeId, setStoreId] = useState<string | null>(() => recentStores()[0] ?? null);
  const [picking, setPicking] = useState(storeId === null);
  const [managing, setManaging] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  // Ticked off here since the last read: they stay, struck through, so a slip of the thumb can be undone.
  const [lingering, setLingering] = useState<ReadonlyMap<string, Task>>(new Map());
  const reads = useRef(0);
  const again = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(again.current), []);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    clearTimeout(again.current);
    try {
      const outcome = await refreshShopping();
      if (read !== reads.current) return;
      // Saves kept landing while it was read, so nothing was kept: what is shown, ticked rows too, stays, and it is asked again.
      if (outcome === 'stale') { again.current = setTimeout(() => void reload(), READ_AGAIN_MS); return; }
      setFailed(false); setOffline(false); setLingering(new Map());
    } catch (e) {
      if (read !== reads.current) return;
      setFailed(true); setOffline(unreachable(e));
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useRevalidation(reload, offline);
  // A failed save is read again, so what is shown is what is there; a saved tick is not, or the row would leave from under the thumb.
  useSettled<SchedulePatch>('schedule', (patch, outcome) => {
    const ticked = patch.kind === 'task-change' && patch.change.status !== undefined;
    if (!outcome.ok || !ticked) void reload();
  });

  const stores = useMemo(() => (here?.stores ? storesInOrder(here.stores, recentStores()) : null), [here?.stores, storeId]);
  const store = stores?.find(s => s.id === storeId) ?? null;
  const lists = here?.lists ?? [];
  // Without the server nothing can be saved: the store is still picked and read, but nothing is ticked.
  const canWrite = (here?.canWrite ?? false) && !here?.unread && !offline;
  // The open things to buy, with this device's unsaved changes over them, and those ticked off just now.
  const items = useMemo(() => {
    if (!here?.toBuy) return null;
    const live = patchTasks(here.toBuy, patches).filter(t => buying(t, here.lists));
    const ids = new Set(live.map(t => t.id));
    const gone = [...lingering.values()].filter(t => !ids.has(t.id)).map(t => ({ ...t, status: 'completed' as const }));
    return [...live.filter(t => !finished(t) || lingering.has(t.id)), ...gone];
  }, [here, patches, lingering]);

  const pick = (id: string) => { rememberStore(id); setStoreId(id); setPicking(false); setLingering(new Map()); };

  const toggle = (task: Task) => {
    if (!canWrite) return;
    const done = finished(task);
    if (!done) setLingering(current => new Map(current).set(task.id, task));
    else setLingering(current => { const next = new Map(current); next.delete(task.id); return next; });
    void scheduleWrites.changeTask(task, { status: done ? 'needs-action' : 'completed' }, `Mark “${task.title}” as ${done ? 'not bought' : 'bought'}`);
  };

  const note = offline ? <SavedCopyNote onRetry={() => void reload()}>
    {items ? 'Showing what’s saved on this device. Ticks can’t be saved until the server answers.' : 'Nothing to buy is saved on this device yet.'}
  </SavedCopyNote> : failed ? <p role="alert" className="mx-4 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">What to buy couldn’t be read.</p> : null;

  const open = (items ?? []).filter(t => !finished(t));
  const count = (s: Store) => open.filter(t => storeCovers(s, t)).length;
  const gathered = store && items ? gatherStore(store, items, lists, here?.projects ?? []) : null;
  const left = gathered ? gathered.groups.reduce((n, g) => n + g.items.filter(t => !finished(t)).length, 0) : 0;

  const row = (task: Task) => {
    const done = finished(task);
    return <li key={task.id} className="flex items-center gap-3 px-3 py-1">
      <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3">
        <Checkbox checked={done} disabled={!canWrite} onCheckedChange={() => toggle(task)} aria-label={`${task.title}${done ? ', bought' : ''}`} className="size-5" />
        <span className={cn('min-w-0 flex-1', done && 'text-muted-foreground line-through')}>{task.title}
          {task.storeId && store && task.storeId === store.id ? <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">Only here</span> : null}
        </span>
      </label>
      {saving.has(task.id) ? <SavingMark /> : null}
    </li>;
  };

  if (picking || !store) {
    return <section aria-label="At the store" className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <Icon name="store" size={18} />
        <h2 className="min-w-0 flex-1 truncate font-medium">Where are you?</h2>
        {store ? <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>Back to {store.name}</Button> : null}
        {canWrite && !offline ? <Button size="sm" variant="outline" onClick={() => setManaging(true)}>Stores</Button> : null}
      </div>
      {note}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {stores === null ? (offline || failed ? null : <p className="p-2 text-sm text-muted-foreground">Loading stores…</p>)
          : stores.length === 0 ? <p className="p-4 text-sm text-muted-foreground">This space has no stores yet. Add the ones you shop at, and what each sells.</p>
          : <ul className="divide-y">{stores.map(s => {
            const n = count(s);
            return <li key={s.id}><button type="button" onClick={() => pick(s.id)}
              className="flex min-h-14 w-full items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
              <Icon name="store" size={18} className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1"><span className="block truncate font-medium">{s.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{typesOf(s)}</span></span>
              <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs', n ? 'bg-primary/15 text-primary' : 'text-muted-foreground')}>{n ? `${n} to buy` : 'Nothing'}</span>
            </button></li>;
          })}</ul>}
      </div>
      {managing && stores ? <StoresDialog stores={stores} onClose={() => setManaging(false)} /> : null}
    </section>;
  }

  return <section aria-label={`At ${store.name}`} className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border bg-card">
    <div className="sticky top-0 z-10 flex items-center gap-2 border-b bg-card px-4 py-3">
      <Icon name="store" size={18} />
      <div className="min-w-0 flex-1">
        <h2 className="truncate font-medium">At {store.name}</h2>
        <p className="truncate text-xs text-muted-foreground">{left ? `${left} left to buy` : 'All done here'} · {typesOf(store)}</p>
      </div>
      <Button size="sm" variant="outline" onClick={() => setPicking(true)}>Change store</Button>
    </div>
    {note}
    <div className="min-h-0 flex-1 overflow-y-auto py-2">
      {!gathered ? (offline || failed ? null : <p className="p-4 text-sm text-muted-foreground">Loading…</p>)
        : gathered.groups.length === 0 ? <div className="grid place-items-center gap-2 px-4 py-12 text-center">
          <Icon name="shopping-cart" size={28} className="text-muted-foreground" />
          <p className="font-medium">Nothing to buy at {store.name}</p>
          <p className="max-w-sm text-sm text-muted-foreground">Things on any shopping list or project show up here when {store.name} sells their kind of thing, or they’re marked to buy only here.</p>
        </div>
        : gathered.groups.map(group => <section key={group.key} aria-label={group.name} className="pb-2">
          <h3 className="flex items-center gap-2 px-4 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {group.kind === 'project' ? (group.emoji ? <span aria-hidden className="text-sm normal-case">{group.emoji}</span> : <Icon name="projects" size={13} />) : <Icon name="shopping-cart" size={13} />}
            <span className="truncate">{group.name}</span>
            <span className="font-normal normal-case">· {group.items.filter(t => !finished(t)).length}</span>
          </h3>
          <ul>{group.items.map(row)}</ul>
        </section>)}
      {gathered && gathered.unsorted.length ? <section aria-label="Not sorted yet" className="mx-3 mt-4 rounded-md border border-dashed p-2">
        <h3 className="px-1 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Not sorted yet</h3>
        <p className="px-1 pb-2 text-xs text-muted-foreground">Nobody has said where to buy these. Pick a kind of store and they show up in every store that sells it.</p>
        <ul>{gathered.unsorted.filter(t => !finished(t)).map(task => <li key={task.id} className="flex items-center gap-2 px-1 py-1 text-sm">
          <span className="min-w-0 flex-1 truncate">{task.title}</span>
          <select aria-label={`Where to buy ${task.title}`} value="" disabled={!canWrite}
            onChange={e => { const type = e.currentTarget.value as StoreType; if (type && canWrite) void scheduleWrites.changeTask(task, { storeType: type }, `Buy “${task.title}” at ${storeTypeName(type)}`); }}
            className={cn(FIELD, 'h-8 w-36')}>
            <option value="">Where to buy…</option>
            {STORE_TYPES.map(type => <option key={type} value={type}>{storeTypeName(type)}</option>)}
          </select>
        </li>)}</ul>
      </section> : null}
    </div>
  </section>;
}

/** The space's stores: rename one, change what it sells, add or remove one. */
function StoresDialog({ stores, onClose }: { stores: readonly Store[]; onClose: () => void }) {
  const [editing, setEditing] = useState<Store | 'new' | null>(null);
  const [name, setName] = useState('');
  const [types, setTypes] = useState<StoreType[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sorted = useMemo(() => [...stores].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })), [stores]);

  const start = (store: Store | 'new') => {
    setEditing(store); setError(null);
    setName(store === 'new' ? '' : store.name);
    setTypes(store === 'new' ? [] : [...store.types]);
  };
  const failure = (e: unknown) => (unreachable(e) ? 'Couldn’t reach the server. Try again when you’re back online.'
    : e instanceof ApiError && e.status === 409 ? 'Someone else changed this store meanwhile. Reopen it and try again.'
    : e instanceof Error && e.message ? e.message : 'The store wasn’t saved.');

  const save = async () => {
    if (!name.trim()) { setError('Give the store a name.'); return; }
    if (!types.length) { setError('Pick at least one kind of thing it sells.'); return; }
    setBusy(true); setError(null);
    // The space the store is saved in: its copy keeps the answer, whatever is on screen by then.
    const origin = writeOrigin(), site = currentSite();
    try {
      const saved = editing === 'new' ? await createStore(name.trim(), types, site) : await updateStore(editing!.id, editing!.revision, { name: name.trim(), types }, site);
      storesChanged(origin, [...stores.filter(s => s.id !== saved.id), saved]);
      setEditing(null);
    } catch (e) {
      setError(failure(e));
      if (e instanceof ApiError && e.status === 409 && stillShown(origin)) void refreshShopping().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  const remove = async (store: Store) => {
    setBusy(true); setError(null);
    const origin = writeOrigin(), site = currentSite();
    try {
      await deleteStore(store.id, site);
      // Items only to be bought there are back to their kind of store, here at once and as read again.
      storeRemoved(origin, store.id);
      if (stillShown(origin)) void refreshShopping().catch(() => {});
      setEditing(null);
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{editing === 'new' ? 'New store' : editing ? editing.name : 'Stores'}</DialogTitle>
        <DialogDescription>{editing ? 'What it sells decides what shows up when you’re there.' : 'The stores this space shops at, and the kinds of thing each sells.'}</DialogDescription>
      </DialogHeader>
      {editing ? <form id="store-form" noValidate onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-3">
        <label className="block space-y-1 text-sm"><span className="font-medium">Name</span>
          <Input autoFocus value={name} onChange={e => setName(e.currentTarget.value)} maxLength={100} placeholder="Leroy Merlin" /></label>
        <fieldset className="space-y-1 text-sm"><legend className="pb-1 font-medium">Sells</legend>
          <div className="grid grid-cols-2 gap-1">{STORE_TYPES.map(type => <label key={type} className="flex items-center gap-2 py-1">
            <Checkbox checked={types.includes(type)} onCheckedChange={on => setTypes(current => (on ? [...current, type] : current.filter(t => t !== type)))} />
            {storeTypeName(type)}</label>)}</div>
        </fieldset>
      </form>
      : <ul className="max-h-80 divide-y overflow-y-auto rounded-md border text-sm">{sorted.map(store => <li key={store.id}>
        <button type="button" onClick={() => start(store)} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/50">
          <span className="min-w-0 flex-1"><span className="block truncate font-medium">{store.name}</span>
            <span className="block truncate text-xs text-muted-foreground">{typesOf(store)}</span></span>
          <Icon name="chevron-right" size={15} className="text-muted-foreground" />
        </button></li>)}</ul>}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <DialogFooter className="gap-2 sm:justify-between">
        {editing ? <>
          {editing !== 'new' ? <Button variant="ghost" className="text-destructive" disabled={busy} onClick={() => void remove(editing)}>Remove store</Button> : <span />}
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setEditing(null)}>Back</Button>
            <Button type="submit" form="store-form" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        </> : <>
          <Button variant="outline" onClick={() => start('new')}><Icon name="plus" size={15} /> Add a store</Button>
          <Button onClick={onClose}>Done</Button>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
