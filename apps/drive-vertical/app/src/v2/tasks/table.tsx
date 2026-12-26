import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, ChevronRight, CircleCheck, PanelRight, Sunrise, Trash2 } from 'lucide-react';
import '@substrat-run/elements/entity-table';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import { addDays, dateAt, formatDay, today } from '../../schedule-dates';
import { assigneeName } from '../../task-options';
import { reads, useReads } from '../data';
import { useMenuAt, type MenuItem } from '../menu';
import { Confirm } from '../ui';
import { useLocation } from '../route';
import { Check } from './index';
import { openTask, readTask, taskKey } from './open';
import type { Task, TaskSpace } from './model';
import { run } from './actions';
import { sortRows, useCells, useLoadedRows, useNarrow } from './loaded-table';

/** One task as a row: which space it is in, its steps, and a word on when it shows or where to buy it. */
export type TaskTableRow = { s: TaskSpace; t: Task; steps: Task[]; show?: string | null };
/** The table keys rows by `id`; task IDs repeat across spaces, so the key carries the space. */
type Row = TaskTableRow & { id: string };
type Sort = 'title' | 'where' | 'assignee' | 'due' | 'space';
export type TaskColumn = Sort | 'done';
type Key = TaskColumn;
const icon = { size: 16, 'aria-hidden': true } as const;
/** The Monday after today: what a person means by next week. */
const nextWeek = (day: string) => addDays(day, 7 - ((dateAt(day).getDay() + 6) % 7));
function itemsFor({ s, t }: TaskTableRow): MenuItem[] {
  const off = !s.writable || s.pending.has(t.id);
  const done = t.status === 'completed';
  return [
    { value: 'open', label: 'Open', icon: <PanelRight {...icon} />, disabled: !!s.pending.get(t.id)?.create },
    { value: 'done', label: done ? 'Mark as not done' : 'Mark as done', icon: <CircleCheck {...icon} />, disabled: off },
    ...(done
      ? []
      : [
          { value: 'tomorrow', label: 'Due tomorrow', icon: <Sunrise {...icon} />, disabled: off, divided: true },
          { value: 'week', label: 'Due next week', icon: <CalendarClock {...icon} />, disabled: off },
        ]),
    { value: 'delete', label: 'Delete', icon: <Trash2 {...icon} />, disabled: off, danger: true, divided: true },
  ];
}
const keyOf = (r: TaskTableRow) => r.s.site.slug + ':' + r.t.id;

/**
 * Tasks as a dense `<sub-entity-table>`: done, title, list or project, who, due and space.
 * The rows are already loaded, so the source sorts them in memory. React draws the done box and
 * the title through the table's `mount` cells, so optimistic saves show at once. A task opens beside
 * the page (`panel.tsx`). Columns a narrow table drops come back as a short line under the title.
 */
export function TaskTable({
  rows: given,
  label,
  hide = [],
}: {
  rows: TaskTableRow[];
  label: string;
  hide?: Key[];
}) {
  const table = useRef<SubEntityTable<Row, Sort>>(null);
  const narrow = useNarrow();
  const rows: Row[] = given.map((r) => ({ ...r, id: keyOf(r) }));
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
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

  const { mount, draw } = useCells<Row, Key>();
  const columns = useMemo<Column<Row, Sort>[]>(() => {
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
  }, [columns]);

  // A changed set of rows (added, done, moved to another section) or changed text in a plain column.
  const signature = JSON.stringify(
    rows.map((r) => [keyOf(r), r.t.due, r.t.listId, r.t.projectId, r.t.assignee, names.current.where(r), names.current.who(r), r.s.site.name]),
  );
  useLoadedRows(
    table,
    (query) =>
      sortRows(rows, query, {
        title: (r) => r.t.title,
        where: (r) => names.current.where(r),
        assignee: (r) => names.current.who(r),
        due: (r) => r.t.due ?? '',
        space: (r) => r.s.site.name,
      }),
    signature,
  );

  const [removing, remove] = useState<Row>();
  const menu = useMenuAt<Row>((row) => ({
    items: itemsFor(row),
    label: 'Actions for ' + row.t.title,
    about: row.t.title,
    onSelect(value) {
      const { s, t } = row;
      if (value === 'open') {
        openTask(s.site.slug, t.id);
      } else if (value === 'done') s.edit(t, { status: t.status === 'completed' ? 'needs-action' : 'completed' });
      else if (value === 'delete') remove(row);
      else s.edit(t, { due: value === 'tomorrow' ? addDays(today(), 1) : nextWeek(today()) });
    },
  }));
  const asked = useRef(menu);
  asked.current = menu;
  useEffect(() => {
    const el = table.current!;
    const open = (event: Event) => {
      const { row, originalEvent } = (event as CustomEvent<{ row: Row; originalEvent: MouseEvent }>).detail;
      const title = originalEvent.composedPath().find((n) => n instanceof HTMLElement && n.classList.contains('open-task'));
      asked.current.open({ clientX: originalEvent.clientX, clientY: originalEvent.clientY, preventDefault: () => event.preventDefault() }, row, (title as HTMLElement) ?? null);
    };
    el.addEventListener('sub-row-contextmenu', open);
    return () => el.removeEventListener('sub-row-contextmenu', open);
  }, []);

  const shown = readTask(useLocation().query);
  const open = shown && taskKey(shown);

  return (
    <>
      <sub-entity-table
        ref={table as never}
        className={narrow ? 'task-table narrow' : 'task-table'}
        label={label}
        paging="more"
      />
      {draw((column, key) => {
        const row = byKey.get(key);
        if (!row) return null;
        return column === 'done' ? (
          <Check space={row.s} task={row.t} />
        ) : (
          <Title row={row} open={key === open} where={names.current.where(row)} who={names.current.who(row)} />
        );
      })}
      {menu.drawn}
      {removing && (
        <Confirm
          title="Delete task?"
          confirm="Delete"
          onClose={() => remove(undefined)}
          onConfirm={() => {
            run(removing.s, removing.t.title, { method: 'deleteTask', input: { taskId: removing.t.id } });
            remove(undefined);
          }}
        >
          {removing.t.title} · {removing.s.site.name}
        </Confirm>
      )}
    </>
  );
}

function Title({ row, open, where, who }: { row: TaskTableRow; open: boolean; where: string; who: string }) {
  const { s: space, t: task, steps, show } = row;
  const done = steps.filter((t) => t.status === 'completed').length;
  const extra = [show, steps.length ? done + '/' + steps.length + (steps.length === 1 ? ' subtask' : ' subtasks') : ''].filter(Boolean).join(' · ');
  // What a phone's table leaves out, said under the title instead.
  const meta = [space.site.name, task.due && formatDay(task.due), where, who].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      className="open-task"
      aria-current={open || undefined}
      data-task-link={taskKey({ space: space.site.slug, taskId: task.id })}
      // One that is not made yet has no id to open it by.
      disabled={!!space.pending.get(task.id)?.create}
      onClick={() => openTask(space.site.slug, task.id)}
    >
      <span className="title">
        {task.title}
        {extra && <small className="extra"> · {extra}</small>}
        <small className="task-meta">{meta}</small>
      </span>
      <ChevronRight size={15} aria-hidden />
    </button>
  );
}
