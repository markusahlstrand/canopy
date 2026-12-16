/**
 * What flows wait on a person for: every proposal across the spaces they own, in the same
 * `<sub-entity-table>` the drive lists files in, so it sorts, selects (one, a range, all) and
 * opens the way the file list does.
 *
 * Deciding happens in plain sight, on a phone as on a desktop: each row has its own Approve and
 * Dismiss buttons, and the list's header says what a decision covers, "Approve all (12)" or,
 * once rows are ticked, "Approve selected (3)". The table's own bulk bar and its hover-only row
 * actions stay out of it: the drive's styles hide that bar, and a button that shows only under
 * a pointer is no button on a phone.
 *
 * A decision over many asks first, saying how many and which flows and destinations, then sends
 * them to the decide route in batches rather than one request each; it lists what was refused
 * and why. "All" means all waiting: one look reads at most `APPROVALS_LIMIT`, so after deciding
 * those it reads again, until a look has nothing it hasn't tried.
 *
 * On a phone a tap opens the proposal in a bottom sheet, with the same decisions.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import '@substrat-run/elements/entity-table';
import type { TableQuery, TableSource } from '@substrat-run/elements/entity-table-model';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Icon,
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from '@canopy/ui';
import { ApiError, decideDelivery, decideDeliveries, flowDeliveries, type DeliveryView } from './api';
import { DECIDE_BATCH_LIMIT } from '../../src/flow-contract';
import { FileIcon } from './file-icon';
import { useNarrow } from './file-list';
import { kindOf } from './items';

/** How many decisions go in one request: under the route's limit, so a progress line moves often. */
export const APPROVAL_CHUNK = Math.min(20, DECIDE_BATCH_LIMIT);
/** How many proposals one look reads: the route's most. */
export const APPROVALS_LIMIT = 200;
/** How many flows the confirmation names before it says "and N more". */
const CONFIRM_FLOWS = 5;

type Decision = 'approve' | 'dismiss';
/** What a header decision covers: every waiting document the list shows, or the ticked rows. */
type Scope = 'all' | 'selected';
type Sort = 'name' | 'source' | 'flow' | 'arrived';
/** A proposal as a table row: the table keys rows by `id`. */
export type ApprovalRow = DeliveryView & { id: string };
type Column_ = 'name' | 'source' | 'flow' | 'destination' | 'arrived' | 'decide';

const keyOf = (d: DeliveryView) => `${d.space}:${d.flowId}:${d.fileId}:${d.versionId}`;
const rowOf = (d: DeliveryView): ApprovalRow => ({ ...d, id: keyOf(d) });
const decisionOf = (d: DeliveryView, decision: Decision) => ({ space: d.space, flowId: d.flowId, fileId: d.fileId, versionId: d.versionId, decision });
const VERB: Record<Decision, { verb: string; doing: string; done: string; failed: string }> = {
  approve: { verb: 'Approve', doing: 'Approving', done: 'Approved', failed: 'couldn’t be approved' },
  dismiss: { verb: 'Dismiss', doing: 'Dismissing', done: 'Dismissed', failed: 'couldn’t be dismissed' },
};
const documents = (n: number | string) => `${n} ${n === 1 ? 'document' : 'documents'}`;

/** What a decision did, or is doing, in words. */
function summary(p: Progress): string {
  const verb = VERB[p.decision];
  if (p.running) return `${verb.doing} ${p.done} of ${p.total}…`;
  const ok = p.total - p.refused.length;
  const runs = p.decision === 'approve' && ok > 0;
  if (p.total === 1 && ok === 1) return runs ? 'Approved. It runs in a moment.' : `${verb.done}.`;
  return `${verb.done} ${ok} of ${p.total}.${runs ? ' They run in a moment.' : ''}`;
}

const arrivedText = (at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};
const nameOf = (d: DeliveryView) => d.fileName ?? 'A file';

function sortRows(rows: ApprovalRow[], query: Pick<TableQuery<Sort>, 'sort' | 'order'>, source: (d: DeliveryView) => string): ApprovalRow[] {
  // No sort chosen: as the route answers, the latest first.
  if (!query.sort) return rows;
  const value: Record<Sort, (d: ApprovalRow) => string> = {
    name: nameOf, source, flow: (d) => d.flowName, arrived: (d) => d.createdAt,
  };
  const read = value[query.sort];
  const sign = query.order === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => sign * read(a).localeCompare(read(b), undefined, { numeric: true, sensitivity: 'base' }));
}

/** Which flows a decision reaches, how many of each, and where their documents would go. */
export function flowsOf(rows: readonly DeliveryView[]): { flow: string; count: number; goesTo: string[] }[] {
  const by = new Map<string, { flow: string; count: number; goesTo: Set<string> }>();
  for (const d of rows) {
    const known = by.get(d.flowId) ?? { flow: d.flowName, count: 0, goesTo: new Set<string>() };
    known.count++;
    for (const where of d.filedIn ?? []) known.goesTo.add(where);
    by.set(d.flowId, known);
  }
  return [...by.values()].sort((a, b) => b.count - a.count).map((f) => ({ ...f, goesTo: [...f.goesTo] }));
}

/** One refused decision, as the person reads it. */
export interface Refusal { id: string; name: string; why: string }
/** A decision in flight, or the last one's outcome. `stopped` says why "all" ended before the last look. */
interface Progress { decision: Decision; done: number; total: number; refused: Refusal[]; running: boolean; stopped?: string }
/**
 * What "all" covers, fixed when it is asked: the list's filter then, and the flows to read on
 * from (all of them, absent). A filter changed while it runs does not change what it decides.
 */
interface Covers { test: ((d: DeliveryView) => boolean) | null; flowIds: readonly string[] | null }
/** A header decision waiting for its yes. `covers` is set for "all": it reads on past `rows`. */
interface Asking { decision: Decision; scope: Scope; rows: ApprovalRow[]; more: boolean; covers: Covers | null }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)) || 'That did not work.';

export function FlowApprovals({ spaceName, include, flowIds, refresh, onDecided, onOpen, onRunning, chunk = APPROVAL_CHUNK, limit = APPROVALS_LIMIT }: {
  spaceName: (slug: string) => string;
  /** Which proposals to show (the dialog's space filter), or all. `include.key` changes when it does. */
  include: { key: string; test: (d: DeliveryView) => boolean } | null;
  /**
   * The flows whose proposals this list covers (with a filter, the flows it shows). "All" reads
   * on one flow at a time: the route filters a flow at its source, so a short answer there means
   * that flow has no more. Absent, it reads everything until a look has nothing new.
   */
  flowIds?: readonly string[];
  /** Changes when there may be news: the table reads the proposals again, unless a decision is running. */
  refresh: string;
  /** A decision was made: what flows did lately has changed. */
  onDecided: () => void;
  /** Open the document of a proposal, wherever it is. */
  onOpen: (d: DeliveryView) => void;
  /**
   * A bulk decision started (true) or finished (false). Its progress and refusals live here, so
   * the dialog keeps this table on screen until then.
   */
  onRunning?: (running: boolean) => void;
  /** Decisions per request, at most `DECIDE_BATCH_LIMIT`. */
  chunk?: number;
  /** Proposals per look, at most the route's `APPROVALS_LIMIT`. */
  limit?: number;
}) {
  const table = useRef<SubEntityTable<ApprovalRow, Sort>>(null);
  const [rows, setRows] = useState<ApprovalRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [mounted, setMounted] = useState<ReadonlyMap<string, { cell: HTMLElement; column: Column_; id: string }>>(new Map());
  const [progress, setProgress] = useState<Progress | null>(null);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [running, setRunning] = useState(false);
  const [busyRows, setBusyRows] = useState<ReadonlySet<string>>(new Set());
  const [sheet, setSheet] = useState<string | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const narrow = useNarrow();

  const sourceText = (d: DeliveryView) => d.folderPath === undefined ? spaceName(d.space) : `${spaceName(d.space)} › ${d.folderPath || 'Top level'}`;
  // What events and reads see: the latest props, not the ones of the render that set them up.
  const latest = useRef({ include, spaceName, onDecided, onOpen, onRunning, sourceText, rows, chunk, limit });
  useLayoutEffect(() => { latest.current = { include, spaceName, onDecided, onOpen, onRunning, sourceText, rows, chunk, limit }; });
  // The next read asks the server; a re-sort alone sorts what is here.
  const stale = useRef(true);
  /** A decision over many is running: one at a time, and no re-read under it. */
  const busy = useRef(false);
  /** Rows deciding on their own, so a second click on one does nothing. */
  const rowsBusy = useRef(new Set<string>());

  /** The waiting proposals (of one flow, or all), read afresh: as many as one look reads. */
  const look = async (flowId?: string) => {
    const answer = await flowDeliveries({ state: 'proposed', limit: latest.current.limit, ...(flowId ? { flowId } : {}) });
    return { rows: answer.filter((d) => d.state === 'proposed').map(rowOf), capped: answer.length >= latest.current.limit };
  };

  const source = useMemo<TableSource<ApprovalRow, Sort>>(() => ({
    read: async (query) => {
      let all = latest.current.rows;
      if (stale.current) {
        ({ rows: all } = await look());
        stale.current = false;
        latest.current.rows = all;
        setRows(all);
        setLoaded(true);
      }
      const test = latest.current.include?.test;
      const shown = test ? all.filter(test) : all;
      return { entries: sortRows(shown, query, latest.current.sourceText), next: null, total: null };
    },
    follow: () => Promise.resolve({ entries: [], next: null, total: null }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  /** After a decision: read again, drop the ticks, and say that flows did something. */
  const settle = async () => {
    stale.current = true;
    const el = table.current;
    if (el) el.selection = [];
    setSelected([]);
    await el?.reload();
    latest.current.onDecided();
  };

  /**
   * Decide `first` in batches, each row answered ok or refused with why. For "all" (`covers`),
   * the list may not have held every waiting document (one look reads at most `limit`, and the
   * route caps each space before it drops flows the caller can't see), so it reads on: one flow
   * at a time, deciding what each look has that this run hasn't tried, until that flow's look
   * comes back short or with nothing new.
   */
  const run = async (decision: Decision, first: ApprovalRow[], covers: Covers | null) => {
    // One decision at a time, a row's own included: a late answer would overwrite this one's.
    if (busy.current || rowsBusy.current.size) return;
    busy.current = true;
    setRunning(true);
    setAsking(null);
    latest.current.onRunning?.(true);
    const tried = new Set<string>();
    const refused: Refusal[] = [];
    let done = 0, total = first.length, stopped: string | undefined;
    setProgress({ decision, done, total, refused: [], running: true });
    const size = Math.max(1, Math.min(latest.current.chunk, DECIDE_BATCH_LIMIT));
    const decideAll = async (queue: ApprovalRow[]) => {
      for (let i = 0; i < queue.length; i += size) {
        const part = queue.slice(i, i + size);
        for (const row of part) tried.add(row.id);
        let results: Awaited<ReturnType<typeof decideDeliveries>> | null = null;
        let failure: unknown = null;
        try { results = await decideDeliveries(part.map((r) => decisionOf(r, decision))); } catch (error) { failure = error; }
        part.forEach((row, j) => {
          const result = results?.[j];
          if (result?.ok) return;
          refused.push({ id: row.id, name: nameOf(row), why: result ? result.error : messageOf(failure) });
        });
        done += part.length;
        setProgress({ decision, done, total, refused: [...refused], running: true });
      }
    };
    try {
      await decideAll(first);
      if (covers) {
        reading: for (const flowId of covers.flowIds ?? [undefined]) {
          for (;;) {
            let next: Awaited<ReturnType<typeof look>>;
            try { next = await look(flowId); } catch (error) { stopped = `Couldn’t look for more waiting documents: ${messageOf(error)}`; break reading; }
            const fresh = next.rows.filter((r) => !tried.has(r.id) && (!covers.test || covers.test(r)));
            if (!fresh.length) break;
            total += fresh.length;
            await decideAll(fresh);
            // A flow's own look is whole when short; a look over all flows may not be.
            if (flowId && !next.capped) break;
          }
        }
      }
    } finally {
      setProgress({ decision, done, total, refused, running: false, ...(stopped ? { stopped } : {}) });
      busy.current = false;
      setRunning(false);
      latest.current.onRunning?.(false);
      await settle().catch(() => {});
    }
  };

  /** One row's own decision, from its buttons or its sheet. Throws what the route said. */
  const decideOne = async (row: ApprovalRow, decision: Decision) => {
    await decideDelivery(decisionOf(row, decision), decision);
    setProgress({ decision, done: 1, total: 1, refused: [], running: false });
    await settle();
  };

  const decideRow = async (row: ApprovalRow, decision: Decision) => {
    if (busy.current || rowsBusy.current.has(row.id)) return;
    rowsBusy.current.add(row.id);
    setBusyRows(new Set(rowsBusy.current));
    setProgress(null);
    try {
      await decideOne(row, decision);
    } catch (error) {
      setProgress({ decision, done: 1, total: 1, refused: [{ id: row.id, name: nameOf(row), why: messageOf(error) }], running: false });
      if (error instanceof ApiError && error.status === 409) await settle().catch(() => {});
    } finally {
      rowsBusy.current.delete(row.id);
      setBusyRows(new Set(rowsBusy.current));
    }
  };

  const columns = useMemo<Column<ApprovalRow, Sort>[]>(() => {
    const mount = (column: Column_) => (cell: HTMLElement, row: ApprovalRow) => {
      const slot = `${column}\u0000${row.id}`;
      setMounted((m) => new Map(m).set(slot, { cell, column, id: row.id }));
      return {
        update: (next: ApprovalRow) => setMounted((m) => {
          const known = m.get(slot);
          return known && known.id === next.id ? m : new Map(m).set(slot, { cell, column, id: next.id });
        }),
        unmount: () => setMounted((m) => {
          if (!m.has(slot)) return m;
          const next = new Map(m);
          next.delete(slot);
          return next;
        }),
      };
    };
    return [
      { key: 'name', label: 'Name', value: nameOf, sort: 'name', priority: 1, mount: mount('name') },
      { key: 'source', label: 'From', value: (d) => d.space, sort: 'source', priority: 2, mount: mount('source') },
      { key: 'flow', label: 'Flow', value: (d) => d.flowName, sort: 'flow', priority: 2, mount: mount('flow') },
      { key: 'destination', label: 'Goes to', value: (d) => d.filedIn?.join(', ') ?? '', priority: 3, mount: mount('destination') },
      { key: 'arrived', label: 'Arrived', value: (d) => d.createdAt, sort: 'arrived', priority: 2, width: '150px', mount: mount('arrived') },
      // Our own buttons rather than the table's row actions: those show only under a hovering pointer.
      { key: 'decide', label: 'Decide', value: () => '', priority: 1, align: 'end', mount: mount('decide') },
    ];
  }, []);

  useEffect(() => {
    const el = table.current!;
    el.columns = columns;
    el.actions = [];
    // A selection kept across reads (a poll, a re-sort), rather than only the rows on screen.
    el.selection = [];
    el.source = source;
  }, [columns, source]);

  // The dialog looked again, or its space filter changed: read again, unless a decision is running.
  const first = useRef(true);
  const filterKey = include?.key ?? '';
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = table.current;
    if (!el || el.view?.busy || busy.current) return;
    stale.current = true;
    void el.reload();
  }, [refresh, filterKey]);

  useEffect(() => {
    const el = table.current!;
    const detail = <T,>(e: Event) => (e as CustomEvent<T>).detail;
    const on: Record<string, (e: Event) => void> = {
      'sub-row-open': (e) => latest.current.onOpen(detail<{ row: ApprovalRow }>(e).row),
      // On a phone a tap opens the proposal's sheet: there is no double-click there.
      'sub-row-click': (e) => { if (window.matchMedia?.('(max-width: 767px)').matches) { setSheetError(null); setSheet(detail<{ row: ApprovalRow }>(e).row.id); } },
      'sub-selection-change': (e) => setSelected([...detail<{ keys: Iterable<string> }>(e).keys]),
    };
    for (const [type, handler] of Object.entries(on)) el.addEventListener(type, handler);
    return () => { for (const [type, handler] of Object.entries(on)) el.removeEventListener(type, handler); };
  }, []);

  const byId = new Map(rows.map((r) => [r.id, r]));
  const shown = include ? rows.filter(include.test) : rows;
  const open = sheet ? byId.get(sheet) ?? null : null;
  // Ticked rows the list still shows: a decided or filtered-out one is not part of "selected".
  const shownIds = new Set(shown.map((r) => r.id));
  const picked = selected.filter((id) => shownIds.has(id)).flatMap((id) => byId.get(id) ?? []);
  // A full look may have left some unread: "all" then reads on, and says so.
  const more = rows.length >= limit;
  const allCount = `${shown.length}${more ? '+' : ''}`;

  const ask = (decision: Decision, scope: Scope) => {
    const covered = scope === 'all' ? shown : picked;
    if (!covered.length) return;
    const covers = scope === 'all' ? { test: include?.test ?? null, flowIds: flowIds ?? null } : null;
    setAsking({ decision, scope, rows: covered, more: scope === 'all' && more, covers });
  };
  // What a confirmation names is what it decides: a changed filter takes the question back.
  useEffect(() => { setAsking(null); }, [filterKey]);

  const decideInSheet = async (row: ApprovalRow, decision: Decision) => {
    if (busy.current) return;
    setSheetBusy(true); setSheetError(null);
    try {
      await decideOne(row, decision);
      setSheet(null);
    } catch (error) {
      setSheetError(messageOf(error));
    } finally { setSheetBusy(false); }
  };

  const verb = progress ? VERB[progress.decision] : null;
  const scopeWord = picked.length ? 'selected' : 'all';
  const scopeCount = picked.length ? String(picked.length) : allCount;
  const locked = running || !!asking || busyRows.size > 0;
  return (
    <section aria-label="Waiting for approval" className="space-y-2" hidden={loaded && !shown.length && !progress}>
      {shown.length ? <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-medium text-muted-foreground">Waiting for you · {allCount}</h3>
          {more ? <p className="text-xs text-muted-foreground">Showing the {limit} latest. “All” decides the rest too.</p> : null}
        </div>
        {/* What a decision covers, said on the button: every waiting document, or the ticked ones. */}
        <div role="group" aria-label="Decide waiting documents" className="flex items-center">
          <Button type="button" size="sm" className="rounded-r-none" disabled={locked} onClick={() => ask('approve', picked.length ? 'selected' : 'all')}>
            <Icon name="circle-check" size={14} /> Approve {scopeWord} ({scopeCount})
          </Button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild disabled={locked}>
              <Button type="button" size="icon-sm" className="rounded-l-none border-l border-primary-foreground/30" aria-label="More decisions">
                <Icon name="chevron-down" size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {picked.length ? <>
                <DropdownMenuItem variant="destructive" onSelect={() => ask('dismiss', 'selected')}>Dismiss selected ({picked.length})</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => ask('approve', 'all')}>Approve all ({allCount})</DropdownMenuItem>
              </> : null}
              <DropdownMenuItem variant="destructive" onSelect={() => ask('dismiss', 'all')}>Dismiss all ({allCount})</DropdownMenuItem>
              {picked.length ? <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => { const el = table.current; if (el) el.selection = []; setSelected([]); }}>Clear selection</DropdownMenuItem>
              </> : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div> : null}
      {asking ? <Confirm asking={asking} limit={limit} filtered={!!include} onCancel={() => setAsking(null)}
        waiting={busyRows.size > 0} onConfirm={() => void run(asking.decision, asking.rows, asking.covers)} /> : null}
      {progress && verb ? (
        <div className="space-y-1 text-sm">
          <p role="status">{summary(progress)}</p>
          {progress.running || progress.total > 1 ? (
            <progress aria-label={`${verb.doing} documents`} className="h-1.5 w-full accent-primary" max={progress.total} value={progress.done} />
          ) : null}
          {progress.refused.length || progress.stopped ? (
            <div role="alert" className="rounded-md border border-destructive/40 p-2">
              {progress.stopped ? <p className="text-destructive">{progress.stopped}</p> : null}
              {progress.refused.length ? <>
                <p className="text-destructive">{documents(progress.refused.length)} {verb.failed}:</p>
                <ul aria-label="Not decided" className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-xs">
                  {progress.refused.map((r) => <li key={r.id}><span className="font-medium">{r.name}</span> <span className="text-muted-foreground">— {r.why}</span></li>)}
                </ul>
              </> : null}
              {!progress.running ? <Button type="button" size="xs" variant="ghost" className="mt-1" onClick={() => setProgress(null)}>Dismiss</Button> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <sub-entity-table
        ref={table as never}
        className="canopy-files"
        label="Waiting for approval"
        empty="Nothing is waiting for you."
        selectable
        paging="more"
        row-select={narrow ? undefined : true}
        row-open={narrow ? undefined : true}
        row-click
      />
      {[...mounted.entries()].map(([slot, { cell, column, id }]) => {
        const d = byId.get(id);
        if (!d) return null;
        return createPortal(
          column === 'name' ? (
            <div className="flex min-w-0 items-center gap-3">
              {/* A phone keeps the room for the name and the decisions. */}
              {narrow ? null : <FileIcon kind={kindOf(null, nameOf(d))} />}
              <div className="min-w-0">
                <span className="block max-w-[calc(100vw-15rem)] truncate font-medium md:max-w-none">{nameOf(d)}</span>
                {/* Below `md` the other columns are gone: where it is from and which flow, under the name. */}
                <span className="block max-w-[calc(100vw-15rem)] truncate text-xs text-muted-foreground md:hidden">{spaceName(d.space)} · {d.flowName}</span>
              </div>
            </div>
          ) : column === 'source' ? (
            <span className="block truncate text-muted-foreground" title={sourceText(d)}>{sourceText(d)}</span>
          ) : column === 'flow' ? (
            <span className="block truncate">{d.flowName}</span>
          ) : column === 'destination' ? (
            d.filedIn?.length
              ? <span className="block text-xs text-muted-foreground">{d.filedIn.map((where) => <span key={where} className="block truncate" title={where}>{where}</span>)}</span>
              : <span className="text-xs text-muted-foreground">—</span>
          ) : column === 'decide' ? (
            <RowDecisions name={nameOf(d)} narrow={narrow} disabled={running || busyRows.has(id)}
              onDecide={(decision) => void decideRow(d, decision)} />
          ) : (
            <span className="font-mono text-[12.5px] text-muted-foreground" title={d.createdAt}>{arrivedText(d.createdAt)}</span>
          ),
          cell,
          slot,
        );
      })}
      <Sheet open={!!open} onOpenChange={(next) => { if (!next && !sheetBusy) setSheet(null); }}>
        <SheetContent side="bottom" className="max-h-[85vh] gap-0 overflow-y-auto rounded-t-xl p-0">
          {open ? <>
            <SheetHeader className="border-b">
              <SheetTitle className="flex items-center gap-2"><FileIcon kind={kindOf(null, nameOf(open))} /> <span className="min-w-0 truncate">{nameOf(open)}</span></SheetTitle>
              <SheetDescription>Waiting for you in “{open.flowName}”.</SheetDescription>
            </SheetHeader>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 p-4 text-sm">
              <dt className="text-muted-foreground">From</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{sourceText(open)}</dd>
              <dt className="text-muted-foreground">Goes to</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{open.filedIn?.length ? open.filedIn.map((w) => <span key={w} className="block">{w}</span>) : '—'}</dd>
              <dt className="text-muted-foreground">Arrived</dt><dd>{arrivedText(open.createdAt)}</dd>
            </dl>
            {sheetError ? <p role="alert" className="px-4 text-sm text-destructive">{sheetError}</p> : null}
            <div className="flex flex-col gap-2 p-4 pt-2">
              <Button type="button" disabled={sheetBusy} onClick={() => void decideInSheet(open, 'approve')}>Approve</Button>
              <Button type="button" variant="outline" disabled={sheetBusy} onClick={() => void decideInSheet(open, 'dismiss')}>Dismiss</Button>
              <Button type="button" variant="ghost" disabled={sheetBusy} onClick={() => { setSheet(null); onOpen(open); }}>Open document</Button>
            </div>
          </> : null}
        </SheetContent>
      </Sheet>
    </section>
  );
}

/** A row's own Approve and Dismiss: words on a desktop, icons on a phone. */
function RowDecisions({ name, narrow, disabled, onDecide }: { name: string; narrow: boolean; disabled: boolean; onDecide: (decision: Decision) => void }) {
  return (
    <div className="flex items-center justify-end gap-1">
      {narrow ? <>
        <Button type="button" size="icon-sm" variant="outline" disabled={disabled} aria-label={`Approve ${name}`} title="Approve" onClick={() => onDecide('approve')}>
          <Icon name="circle-check" size={16} className="text-primary" />
        </Button>
        <Button type="button" size="icon-sm" variant="ghost" disabled={disabled} aria-label={`Dismiss ${name}`} title="Dismiss" onClick={() => onDecide('dismiss')}>
          <Icon name="x" size={16} />
        </Button>
      </> : <>
        <Button type="button" size="xs" variant="outline" disabled={disabled} aria-label={`Approve ${name}`} onClick={() => onDecide('approve')}>Approve</Button>
        <Button type="button" size="xs" variant="ghost" disabled={disabled} aria-label={`Dismiss ${name}`} onClick={() => onDecide('dismiss')}>Dismiss</Button>
      </>}
    </div>
  );
}

/** "Approve 12 documents?", with which flows they are in and where they would go. */
function Confirm({ asking, limit, filtered, waiting, onConfirm, onCancel }: {
  asking: Asking; limit: number; filtered: boolean;
  /** A row's own decision is still out: the yes waits for it. */
  waiting: boolean;
  onConfirm: () => void; onCancel: () => void;
}) {
  const { decision, scope, rows, more } = asking;
  const verb = VERB[decision];
  const count = `${rows.length}${more ? '+' : ''}`;
  const flows = flowsOf(rows);
  const title = scope === 'all'
    ? `${verb.verb} all ${count} waiting ${rows.length === 1 && !more ? 'document' : 'documents'}?`
    : `${verb.verb} ${documents(rows.length)}?`;
  return (
    <div role="alertdialog" aria-label={title} className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
      <p className="font-medium">{title}</p>
      <p className="text-muted-foreground">{decision === 'approve'
        ? 'Each goes on through its flow right away:'
        : 'They won’t go on through their flows:'}</p>
      <ul aria-label="Flows it covers" className="space-y-1">
        {flows.slice(0, CONFIRM_FLOWS).map((f) => (
          <li key={f.flow} className="min-w-0">
            <span className="font-medium">{f.flow}</span> <span className="text-muted-foreground">· {documents(f.count)}</span>
            {decision === 'approve' && f.goesTo.length ? <span className="block truncate text-xs text-muted-foreground" title={f.goesTo.join(', ')}>Goes to {f.goesTo.join(', ')}</span> : null}
          </li>
        ))}
        {flows.length > CONFIRM_FLOWS ? <li className="text-muted-foreground">and {flows.length - CONFIRM_FLOWS} more flows</li> : null}
      </ul>
      {more ? <p className="text-xs text-muted-foreground">More than {limit} are waiting. After these, the rest are read {limit} at a time and {decision === 'approve' ? 'approved' : 'dismissed'} too, until none are left.</p> : null}
      {scope === 'all' && filtered ? <p className="text-xs text-muted-foreground">Only those the Space filter below shows.</p> : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button type="button" size="sm" variant={decision === 'approve' ? 'default' : 'destructive'} autoFocus disabled={waiting} onClick={onConfirm}>{verb.verb} {count}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
