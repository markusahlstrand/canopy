import { useEffect, useMemo, useRef, useState } from 'react';
import '@substrat-run/elements/entity-table';
import type { Column, SubEntityTable } from '@substrat-run/elements/entity-table';
import { labelKey } from '@canopy/scope-drive/spec/model';
import type { Project } from '../../api';
import { formatDay } from '../../schedule-dates';
import { sortProjects, STATUS_NAMES, STATUS_ORDER } from '../../task-options';
import { reads, useReads } from '../data';
import { navigate } from '../route';
import { accent } from '../space-color';
import { Empty, Pending, ReadError } from '../ui';
import { NewProject } from './actions';
import { labelsUsed } from './labels';
import { sortRows, useCells, useLoadedRows, useNarrow } from './loaded-table';
import type { TaskSpace } from './model';

/** A project with the space it is in. Project IDs repeat across spaces, so `id` carries the space. */
type Row = Project & { s: TaskSpace; projectId: string };
type Sort = 'name' | 'status' | 'open' | 'buy' | 'target' | 'space';

/** Addresses of the list and of a project. The label chosen stays in both, so going back finds the same list. */
export function projectsLink(to: { space?: string | null; id?: string; label?: string | null }) {
  const query = new URLSearchParams(Object.entries(to).filter((e): e is [string, string] => !!e[1]));
  return '/v2/tasks/projects' + (query.size ? '?' + query : '');
}

/**
 * The projects of every space given, as one list. Each space answers on its own: what has come is
 * shown, a space still to answer is named below it, and one that failed is named above.
 * `filter` is the sidebar's choice, `one` says the address named a space and `label` is the label it
 * named; an empty list then says so.
 */
export function ProjectList({
  spaces,
  filter,
  one,
  label,
}: {
  spaces: TaskSpace[];
  filter?: string;
  one: boolean;
  label: string | null;
}) {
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
  const shown = label ? rows.filter((p) => carries(p, label)) : rows;
  const space = one ? spaces[0]!.site.slug : null;
  const pick = (picked: string | null) =>
    navigate(projectsLink({ space, label: picked && label && labelKey(picked) === labelKey(label) ? null : picked }));
  // A space that has not answered, or failed, may hold projects: nobody can say there are none.
  const none = !shown.length && answers.every((a) => !a.loading && !a.error);
  return (
    <div className="projects">
      <NewProject spaces={spaces} />
      {answers.map(({ space, error }) => (
        <ReadError key={space.site.slug} name="Projects" space={space} error={error} />
      ))}
      <LabelFilter rows={rows} label={label} onPick={pick} />
      {!!shown.length && <ProjectTable rows={shown} label={label} onPick={pick} />}
      <Pending of={answers} empty={!shown.length} as="table">
        Loading projects…
      </Pending>
      {none && (
        <Empty>
          {label && rows.length
            ? `No project here has the label “${label}”.`
            : one
            ? `No projects in ${spaces[0]!.site.name} yet.`
            : filter && filter !== 'All'
              ? `No projects in your ${filter} spaces. Choose All in the sidebar to see every space.`
              : 'No projects yet.'}
        </Empty>
      )}
    </div>
  );
}

const carries = (p: Pick<Project, 'labels'>, label: string) => (p.labels ?? []).some((l) => labelKey(l) === labelKey(label));
/** How many labels the filter shows before it asks. */
const FEW = 12;
/** The labels of the projects listed, most used first. One is chosen at a time, and it is always among them. */
function LabelFilter({ rows, label, onPick }: { rows: Row[]; label: string | null; onPick: (label: string | null) => void }) {
  const [all, setAll] = useState(false);
  const used = labelsUsed(rows);
  const chosen = label ? labelKey(label) : null;
  if (chosen && !used.some((l) => l.key === chosen)) used.unshift({ key: chosen, name: label!, count: 0 });
  if (!used.length) return null;
  const listed = used.filter((l, i) => all || i < FEW || l.key === chosen);
  return (
    <div className="labels label-filter" role="group" aria-label="Filter by label">
      {listed.map((l) => (
        <button key={l.key} type="button" className="label" aria-pressed={l.key === chosen} onClick={() => onPick(l.name)}>
          <span>{l.name}</span> <small>{l.count}</small>
        </button>
      ))}
      {listed.length < used.length && (
        <wa-button size="small" appearance="plain" onClick={() => setAll(true)}>
          All {used.length} labels
        </wa-button>
      )}
      {chosen && (
        <wa-button size="small" appearance="plain" onClick={() => onPick(null)}>
          Show all projects
        </wa-button>
      )}
    </div>
  );
}

/** A project's labels, each leading to the projects that carry it. */
export function Labels({ of, chosen, onPick }: { of: Pick<Project, 'labels'>; chosen?: string | null; onPick: (label: string) => void }) {
  // A copy read before projects had labels has none.
  if (!of.labels?.length) return null;
  return (
    <span className="labels">
      {of.labels.map((l) => (
        <button
          key={l}
          type="button"
          className="label"
          aria-label={'Projects labelled ' + l}
          aria-pressed={!!chosen && labelKey(l) === labelKey(chosen)}
          onClick={() => onPick(l)}
        >
          <span>{l}</span>
        </button>
      ))}
    </span>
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
function ProjectTable({ rows, label, onPick }: { rows: Row[]; label: string | null; onPick: (label: string) => void }) {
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
  const open = useRef((_: Row) => {});
  open.current = (p) => navigate(projectsLink({ space: p.s.site.slug, id: p.projectId, label }));
  useEffect(() => {
    const el = table.current!;
    const click = (e: Event) => open.current((e as CustomEvent<{ row: Row }>).detail.row);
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
        return column === 'space' ? (
          <SpaceTag s={p.s} />
        ) : (
          <div className="project-name">
            <Name p={p} narrow={narrow} onOpen={() => open.current(p)} />
            <Labels of={p} chosen={label} onPick={onPick} />
          </div>
        );
      })}
    </>
  );
}

function Name({ p, narrow, onOpen }: { p: Row; narrow: boolean; onOpen: () => void }) {
  const meta = [
    STATUS_NAMES[p.status],
    p.openTasks && p.openTasks + ' open',
    p.toBuy && p.toBuy + ' to buy',
    p.targetDate && formatDay(p.targetDate),
  ];
  return (
    <button type="button" className="open-task open-project" onClick={onOpen}>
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
