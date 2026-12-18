import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import '@substrat-run/elements/entity-table';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import type { TableQuery, TableSource } from '@substrat-run/elements/entity-table-model';
import { inStepOrder } from '@canopy/scope-drive/spec/model';
import { formatDay } from '../../schedule-dates';
import { assigneeName } from '../../task-options';
import { reads, useReads } from '../data';
import { Check, Editor, editOf, validation, type TaskEditor } from './index';
import type { Task, TaskSpace } from './model';

/** One task as a row: which space it is in, its steps, and a word on when it shows or where to buy it. */
export type TaskTableRow = { s: TaskSpace; t: Task; steps: Task[]; show?: string | null };
/** The table keys rows by `id`; task IDs repeat across spaces, so the key carries the space. */
type Row = TaskTableRow & { id: string };
type Sort = 'title' | 'where' | 'assignee' | 'due' | 'space';
export type TaskColumn = Sort | 'done';
type Key = TaskColumn;
const keyOf = (r: TaskTableRow) => r.s.site.slug + ':' + r.t.id;

/**
 * Tasks as a dense `<sub-entity-table>`: done, title, list or project, who, due and space.
 * The rows are already loaded, so the source sorts them in memory. React draws the done box and
 * the title through the table's `mount` cells and the open task's editor through `detail`, so
 * optimistic saves and the inline editor work as they did. Columns a narrow table drops come back
 * as a short line under the title.
 */
export function TaskTable({
  rows: given,
  editor,
  label,
  hide = [],
}: {
  rows: TaskTableRow[];
  editor: TaskEditor;
  label: string;
  hide?: Key[];
}) {
  const table = useRef<SubEntityTable<Row, Sort>>(null);
  const narrow = useNarrow();
  const rows: Row[] = given.map((r) => ({ ...r, id: keyOf(r) }));
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  const latest = useRef(rows);
  latest.current = rows;
  const spaces = [...new Set(rows.map((r) => r.s))];
  // Names for people and projects come from reads the editor uses too; only the spaces that need them ask.
  const people = useReads(
    spaces.filter((s) => rows.some((r) => r.s === s && r.t.assignee && r.t.assignee !== s.me)).map((s) => s.space),
    reads.listPeople({ limit: 200 }),
  );
  const projects = useReads(
    spaces.filter((s) => rows.some((r) => r.s === s && r.t.projectId && !r.t.listId)).map((s) => s.space),
    reads.listProjects({}),
  );
  type Names = { where(r: TaskTableRow): string; who(r: TaskTableRow): string };
  const names = useRef<Names>({ where: () => '', who: () => '' });
  names.current = {
    where: ({ s, t }) =>
      (t.listId && s.lists.find((l) => l.id === t.listId)?.name) ||
      (t.projectId &&
        projects.find((p) => p.space === s.space)?.data?.projects.find((p) => p.id === t.projectId)?.name) ||
      '',
    who: ({ s, t }) =>
      !t.assignee
        ? ''
        : t.assignee === s.me
          ? 'You'
          : assigneeName(t.assignee, people.find((p) => p.space === s.space)?.data?.people ?? [], s.me),
  };

  const [cells, setCells] = useState(new Map<string, { cell: HTMLElement; column: Key; key: string }>());
  const [detail, setDetail] = useState<{ cell: HTMLElement; key: string } | null>(null);
  const source = useMemo<TableSource<Row, Sort>>(
    () => ({
      read: async (query) => {
        const entries = sorted(latest.current, query, names.current);
        // No total: the table would print "N in all" under every section.
        return { entries, next: null, total: null };
      },
      follow: async () => ({ entries: [], next: null, total: 0 }),
    }),
    [],
  );
  const columns = useMemo<Column<Row, Sort>[]>(() => {
    const mount = (column: Key) => (cell: HTMLElement, row: TaskTableRow) => {
      const slot = cell.slot;
      setCells((m) => new Map(m).set(slot, { cell, column, key: keyOf(row) }));
      return {
        update: (next: TaskTableRow) => setCells((m) => new Map(m).set(slot, { cell, column, key: keyOf(next) })),
        unmount: () =>
          setCells((m) => {
            const next = new Map(m);
            next.delete(slot);
            return next;
          }),
      };
    };
    const all: Column<Row, Sort>[] = [
      { key: 'done', label: 'Done', value: (r) => r.t.status, width: '2.75rem', mount: mount('done') },
      { key: 'title', label: 'Task', value: (r) => r.t.title, sort: 'title', priority: 1, mount: mount('title') },
      // Set widths, so the tables of one page line up section after section.
      { key: 'where', label: 'List', value: (r) => names.current.where(r), sort: 'where', priority: 3, width: '10rem' },
      { key: 'assignee', label: 'Who', value: (r) => names.current.who(r), sort: 'assignee', priority: 3, width: '8rem' },
      { key: 'due', label: 'Due', value: (r) => (r.t.due ? formatDay(r.t.due) : ''), sort: 'due', priority: 2, width: '6.5rem' },
      { key: 'space', label: 'Space', value: (r) => r.s.site.name, sort: 'space', priority: 2, width: '8rem' },
    ];
    // A phone keeps done and title; the rest is the line under the title.
    return all.filter((c) => !hide.includes(c.key as Key) && (!narrow || c.key === 'done' || c.key === 'title'));
  }, [hide.join(), narrow]);

  useEffect(() => {
    const el = table.current!;
    el.density = 'compact';
    el.pageSize = 1000;
    el.columns = columns;
    el.actions = [];
    el.detail = (cell, row) => {
      setDetail({ cell, key: keyOf(row) });
      return { update: (next) => setDetail({ cell, key: keyOf(next) }), unmount: () => setDetail(null) };
    };
    el.source ??= source;
  }, [columns, source]);

  // A changed set of rows (added, done, moved to another section) or changed text in a plain column
  // reads again. Cells React draws follow the rows on their own.
  const signature = JSON.stringify(
    rows.map((r) => [keyOf(r), r.t.due, r.t.listId, r.t.projectId, r.t.assignee, names.current.where(r), names.current.who(r)]),
  );
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void table.current?.reload();
  }, [signature]);

  const active = editor.active;
  const open = rows.find((r) => active && !active.refusal && active.space === r.s && active.original.id === r.t.id);
  const expanded = open ? keyOf(open) : null;
  useEffect(() => {
    if (table.current) table.current.expanded = expanded;
  }, [expanded]);

  return (
    <>
      <sub-entity-table
        ref={table as never}
        className={narrow ? 'task-table narrow' : 'task-table'}
        label={label}
        paging="more"
      />
      {[...cells.entries()].map(([slot, { cell, column, key }]) => {
        const row = byKey.get(key);
        if (!row) return null;
        return createPortal(
          column === 'done' ? (
            <Check space={row.s} task={row.t} />
          ) : (
            <Title row={row} editor={editor} open={key === expanded} where={names.current.where(row)} who={names.current.who(row)} />
          ),
          cell,
          slot,
        );
      })}
      {detail &&
        open &&
        detail.key === expanded &&
        createPortal(<Editor edit={active!} steps={inStepOrder(open.steps)} editor={editor} />, detail.cell)}
    </>
  );
}

function Title(props: { row: TaskTableRow; editor: TaskEditor; open: boolean; where: string; who: string }) {
  const { row, editor, open, where, who } = props;
  const { s: space, t: task, steps, show } = row;
  const pending = space.pending.get(task.id);
  const recoverable = pending && validation(pending) && pending.update?.title !== undefined;
  const done = steps.filter((t) => t.status === 'completed').length;
  const extra = [show, steps.length ? done + '/' + steps.length + ' steps' : ''].filter(Boolean).join(' · ');
  // What a phone's table leaves out, said under the title instead.
  const meta = [space.site.name, task.due && formatDay(task.due), where, who].filter(Boolean).join(' · ');
  const button = useRef<HTMLButtonElement>(null);
  const reveal = open && !!editor.active?.reveal;
  useEffect(() => {
    if (!reveal) return;
    button.current!.focus({ preventScroll: true });
    button.current!.scrollIntoView({ block: 'center' });
    // Done once, so the next link to this task does it again, and a row that is redrawn does not.
    editor.setEdit((edit) => edit && { ...edit, reveal: false });
  }, [reveal]);
  return (
    <button
      ref={button}
      type="button"
      className="open-task"
      aria-expanded={open}
      disabled={!!pending && !recoverable}
      onClick={() => {
        if (recoverable) {
          editor.recover(space, pending);
          return;
        }
        if (editor.close() && !open)
          editor.setEdit(editOf(space, task));
      }}
    >
      <span className="title">
        {task.title}
        {extra && <small className="extra"> · {extra}</small>}
        <small className="task-meta">{meta}</small>
      </span>
      {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
    </button>
  );
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
function sorted(
  rows: Row[],
  query: TableQuery<Sort>,
  names: { where(r: TaskTableRow): string; who(r: TaskTableRow): string },
) {
  if (!query.sort) return [...rows];
  const text: Record<Sort, (r: TaskTableRow) => string> = {
    title: (r) => r.t.title,
    where: names.where,
    assignee: names.who,
    due: (r) => r.t.due ?? '',
    space: (r) => r.s.site.name,
  };
  const of = text[query.sort];
  const sign = query.order === 'desc' ? -1 : 1;
  // Empty values last in either direction, so "no due date" never leads the list.
  return [...rows].sort((a, b) => {
    const x = of(a);
    const y = of(b);
    if (!x || !y) return x ? -1 : y ? 1 : 0;
    return sign * collator.compare(x, y);
  });
}

const phone = '(max-width: 690px)';
function useNarrow() {
  const [narrow, setNarrow] = useState(() => matchMedia(phone).matches);
  useEffect(() => {
    const query = matchMedia(phone);
    const change = () => setNarrow(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}
