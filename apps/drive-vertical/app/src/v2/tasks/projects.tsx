import { useEffect, useMemo, useRef } from 'react';
import '@substrat-run/elements/entity-table';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import type { Project } from '../../api';
import { formatDay } from '../../schedule-dates';
import { sortProjects, STATUS_NAMES, STATUS_ORDER } from '../../task-options';
import { reads, useReads } from '../data';
import { navigate } from '../route';
import { accent } from '../space-color';
import { Empty, Pending, ReadError } from '../ui';
import { NewProject } from './actions';
import { sortRows, useCells, useLoadedRows, useNarrow } from './loaded-table';
import type { TaskSpace } from './model';

/** A project with the space it is in. Project IDs repeat across spaces, so `id` carries the space. */
type Row = Project & { s: TaskSpace; projectId: string };
type Sort = 'name' | 'status' | 'open' | 'buy' | 'target' | 'space';

const projectLink = (slug: string, id: string) =>
  '/v2/tasks/projects?' + new URLSearchParams({ space: slug, id });
const openRow = (p: Row) => navigate(projectLink(p.s.site.slug, p.projectId));

/**
 * The projects of every space given, as one list. Each space answers on its own: what has come is
 * shown, a space still to answer is named below it, and one that failed is named above.
 * `filter` is the sidebar's choice and `one` says the address named a space; an empty list then says so.
 */
export function ProjectList({ spaces, filter, one }: { spaces: TaskSpace[]; filter?: string; one: boolean }) {
  const answers = useReads(
    spaces.map((s) => s.space),
    reads.listProjects({}),
  );
  const rows = sortProjects(
    answers.flatMap(({ space, data }) =>
      (data?.projects ?? []).map((p): Row => ({
        ...p,
        id: space.site.slug + ':' + p.id,
        projectId: p.id,
        s: spaces.find((s) => s.space === space)!,
      })),
    ),
  );
  // A space that has not answered, or failed, may hold projects: nobody can say there are none.
  const none = !rows.length && answers.every((a) => !a.loading && !a.error);
  return (
    <div className="projects">
      <NewProject spaces={spaces} />
      {answers.map(({ space, error }) => (
        <ReadError key={space.site.slug} name="Projects" space={space} error={error} />
      ))}
      {!!rows.length && <ProjectTable rows={rows} />}
      <Pending of={answers} empty={!rows.length} as="table">
        Loading projects…
      </Pending>
      {none && (
        <Empty>
          {one
            ? `No projects in ${spaces[0]!.site.name} yet.`
            : filter && filter !== 'All'
              ? `No projects in your ${filter} spaces. Choose All in the sidebar to see every space.`
              : 'No projects yet.'}
        </Empty>
      )}
    </div>
  );
}

function SpaceTag({ s }: { s: TaskSpace }) {
  return (
    <span className="space-tag" style={accent(s.site.slug) as React.CSSProperties}>
      {s.site.name}
    </span>
  );
}

const count = (n: number) => (n ? String(n) : '');
function ProjectTable({ rows }: { rows: Row[] }) {
  const table = useRef<SubEntityTable<Row, Sort>>(null);
  const narrow = useNarrow();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const { mount, draw } = useCells<Row, Sort>();
  const columns = useMemo<Column<Row, Sort>[]>(() => {
    const name: Column<Row, Sort> = {
      key: 'name',
      label: 'Project',
      value: (p) => p.name,
      sort: 'name',
      priority: 1,
      mount: mount('name'),
    };
    // A phone keeps the name; the rest is the line under it.
    if (narrow) return [name];
    return [
      name,
      { key: 'status', label: 'Status', value: (p) => STATUS_NAMES[p.status], sort: 'status', priority: 2, width: '7.5rem' },
      { key: 'open', label: 'Open tasks', value: (p) => count(p.openTasks), sort: 'open', priority: 3, width: '7rem' },
      { key: 'buy', label: 'To buy', value: (p) => count(p.toBuy), sort: 'buy', priority: 3, width: '6rem' },
      { key: 'target', label: 'Target', value: (p) => (p.targetDate ? formatDay(p.targetDate) : ''), sort: 'target', priority: 2, width: '6.5rem' },
      { key: 'space', label: 'Space', value: (p) => p.s.site.name, sort: 'space', priority: 1, width: '9rem', mount: mount('space') },
    ];
  }, [narrow]);
  useEffect(() => {
    const el = table.current!;
    el.density = 'compact';
    el.pageSize = 1000;
    el.columns = columns;
    el.actions = [];
  }, [columns]);
  useLoadedRows(
    table,
    (query) =>
      sortRows(rows, query, {
        name: (p) => p.name,
        status: (p) => String(STATUS_ORDER[p.status]),
        open: (p) => count(p.openTasks),
        buy: (p) => count(p.toBuy),
        target: (p) => p.targetDate ?? '',
        space: (p) => p.s.site.name,
      }),
    JSON.stringify(rows.map((p) => [p.id, p.name, p.status, p.openTasks, p.toBuy, p.targetDate])),
  );
  useEffect(() => {
    const el = table.current!;
    const click = (e: Event) => openRow((e as CustomEvent<{ row: Row }>).detail.row);
    el.addEventListener('sub-row-click', click);
    return () => el.removeEventListener('sub-row-click', click);
  }, []);

  return (
    <>
      <sub-entity-table
        ref={table as never}
        className={narrow ? 'task-table narrow' : 'task-table'}
        label="Projects"
        paging="more"
        row-click
      />
      {draw((column, id) => {
        const p = byId.get(id);
        if (!p) return null;
        return column === 'space' ? <SpaceTag s={p.s} /> : <Name p={p} narrow={narrow} />;
      })}
    </>
  );
}

function Name({ p, narrow }: { p: Row; narrow: boolean }) {
  const meta = [
    STATUS_NAMES[p.status],
    p.openTasks && p.openTasks + ' open',
    p.toBuy && p.toBuy + ' to buy',
    p.targetDate && formatDay(p.targetDate),
  ];
  return (
    <button type="button" className="open-task open-project" onClick={() => openRow(p)}>
      <span className="title">
        <span className="name">
          {p.emoji && p.emoji + ' '}
          {p.name}
        </span>
        {narrow && (
          <small className="task-meta">
            <SpaceTag s={p.s} /> {meta.filter(Boolean).join(' · ')}
          </small>
        )}
      </span>
    </button>
  );
}
