import { Board } from './board';
import { folderIdLink } from '../../folder-links';
import { fileLink } from '../../file-links';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { storeCovers, itemKey, suggestStoreType, listedOnItsOwn, type StoreType } from '@canopy/scope-drive/spec/model';
import type { Task, Project, Store, TaskList } from '../../api';
import {
  boardColumn,
  STATUS_NAMES,
  linksIn,
  sortProjects,
  storesInOrder,
  whereToBuy,
  rhythmLabel,
  storeTypeName,
} from '../../task-options';
import { timelineOf } from '../../project-timeline';
import { formatDay } from '../../schedule-dates';
import { hasQuickReference, parseQuickAdd } from '../../quick-add';
import { useRead, useReads, reads } from '../data';
import { useRoute, navigate } from '../route';
import { useLeaveWarning } from '../unsaved';
import { ReadError, Loading, Pending, Empty } from '../ui';
import { Defaults, Manage, Select, typeOptions, run, value } from './actions';
import { type TaskEditor } from './index';
import { TaskTable, type TaskColumn } from './table';
import type { TaskSpace } from './model';
import { Log } from './work';

const modes = ['Overview', 'Board', 'Lists', 'Shopping', 'Projects', 'Stores', 'Log'];
export function Tabs() {
  const { path } = useRoute();
  const current = modes.find((m) => m.toLowerCase() === path[0]) ?? 'Overview';
  return (
    <nav className="task-nav tabs" aria-label="Task views">
      {modes.map((m) => (
        <wa-button
          size="small"
          key={m}
          aria-pressed={current === m ? 'true' : 'false'}
          variant={current === m ? 'brand' : 'neutral'}
          appearance={current === m ? 'filled' : 'plain'}
          onClick={() => navigate('/v2/tasks' + (m === 'Overview' ? '' : '/' + m.toLowerCase()))}
        >
          {m}
        </wa-button>
      ))}
    </nav>
  );
}
type Context = { s: TaskSpace; editor: TaskEditor; day: string };
function link(mode: string, s: TaskSpace, id: string) {
  return '/v2/tasks/' + mode + '?' + new URLSearchParams({ space: s.site.slug, id });
}
export function Workspace({ visible, editor, day }: { visible: TaskSpace[]; editor: TaskEditor; day: string }) {
  const { path, query } = useRoute();
  const id = query.get('id'),
    slug = query.get('space'),
    mode = path[0]!;
  const all = visible.filter((s) => !slug || s.site.slug === slug);
  const spaces = all.filter((s) => s.settings);
  return (
    <>
      {slug && (
        <wa-button appearance="plain" size="small" onClick={() => navigate('/v2/tasks/' + mode)}>
          ← All {mode}
        </wa-button>
      )}
      {!all.length && <Empty>No spaces in this view.</Empty>}
      {spaces.map((s) => {
        const context = { s, editor, day };
        const list = s.lists.find((l) => l.id === id);
        return (
          <section key={s.site.slug + mode + (id ?? '')}>
            <h2>{s.site.name}</h2>
            {mode === 'lists' ? (
              id ? (
                list ? (
                  <>
                    <div className="tools">
                      <strong>{list.name}</strong>
                      <Manage s={s} source={{ kind: 'list', row: list }} />
                    </div>
                    <Collection {...context} list={list} />
                  </>
                ) : (
                  <Empty>List unavailable.</Empty>
                )
              ) : (
                <>
                  <Manage s={s} source={{ kind: 'list' }} />
                  <div className="panel">
                    {s.lists.map((l) => (
                      <button className="record row" key={l.id} onClick={() => navigate(link('lists', s, l.id))}>
                        <span className="grow">{l.name}</span>
                        <small>
                          {l.kind === 'shopping' ? 'Shopping · ' : ''}
                          {l.openCount} open
                        </small>
                      </button>
                    ))}
                  </div>
                  {!s.lists.length && <Empty>No lists yet.</Empty>}
                  <Defaults s={s} key={s.settings?.showDaysBefore} />
                </>
              )
            ) : mode === 'board' ? (
              <Collection {...context} board />
            ) : mode === 'projects' ? (
              <Projects {...context} id={id} />
            ) : mode === 'stores' ? (
              <Stores {...context} id={id} />
            ) : mode === 'shopping' ? (
              <Shopping {...context} />
            ) : (
              <Log s={s} />
            )}
          </section>
        );
      })}
      <Pending of={all} empty={!spaces.length} as="section" rows={3}>
        Loading tasks…
      </Pending>
    </>
  );
}
function Rows({
  s,
  editor,
  rows,
  label,
  steps = [],
  stores = [],
}: Context & { rows: Task[]; label: string; steps?: Task[]; stores?: Store[] }) {
  // An empty table would say "Nothing here." above Canopy's own empty message.
  if (!rows.length) return null;
  // One space and one list or project here: those columns say nothing, nor do empty ones.
  const hide: TaskColumn[] = [
    'space',
    'where',
    ...(rows.some((t) => t.assignee) ? [] : (['assignee'] as const)),
    ...(rows.some((t) => t.due) ? [] : (['due'] as const)),
  ];
  return (
    <TaskTable
      editor={editor}
      label={label}
      hide={hide}
      rows={rows.map((t) => {
        const change = s.pending.get(t.id);
        return {
          s,
          t: change?.update && !change.error ? { ...t, ...change.update } : t,
          steps: steps.filter((step) => step.parentId === t.id),
          show: whereToBuy(t, stores) ?? (t.milestone ? 'Milestone' : undefined),
        };
      })}
    />
  );
}
// Keep additions across route and tab changes without keeping their reads alive.
type Addition = { text?: string; due?: string; milestone?: boolean; type?: string; store?: string };
const Drafts = createContext<{ drafts: Map<string, Addition>; write: (key: string, patch?: Addition) => void } | null>(
  null,
);
export function Additions({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState(new Map<string, Addition>());
  useLeaveWarning(drafts.size > 0);
  function write(key: string, patch?: Addition) {
    setDrafts((previous) => {
      const next = new Map(previous);
      const value = { ...previous.get(key), ...patch };
      if (patch && Object.values(value).some(Boolean)) next.set(key, value);
      else next.delete(key);
      return next;
    });
  }
  return <Drafts.Provider value={{ drafts, write }}>{children}</Drafts.Provider>;
}
function useAddition(...parts: (string | undefined)[]) {
  const { drafts, write } = useContext(Drafts)!;
  const key = JSON.stringify(parts);
  return [drafts.get(key) ?? {}, (patch?: Addition) => write(key, patch)] as const;
}

function Collection(props: Context & { list?: TaskList; project?: Project; board?: boolean }) {
  const { s, list, project, board, day } = props;
  const { data, error, loading, asOf } = useRead(
    s.space,
    reads.listTasks({ show: 'all', listId: list?.id, projectId: project?.id }),
  );
  const [{ text = '', due = '', milestone = false }, change] = useAddition(s.site.slug, 'task', list?.id, project?.id);
  const [view, setView] = useState('Tasks');
  const buying = list?.kind === 'shopping' || view === 'Buy';
  const listId = list?.id ?? (buying ? project?.listId : undefined);
  const [showDone, setDone] = useState(false);
  const items = s.confirmed(data?.tasks ?? [], asOf).filter(listedOnItsOwn);
  const steps = s.confirmed(data?.steps ?? [], asOf);
  const add = () => {
    if (!s.writable || !text.trim()) return;
    s.add({ title: text.trim(), due: due || null, milestone, listId: list?.id, projectId: project?.id });
    change();
  };
  const filtered = project
    ? items.filter((t) => s.lists.some((l) => l.kind === 'shopping' && t.listId === l.id) === buying)
    : items;
  const open = filtered.filter((t) => boardColumn(t) !== 'completed');
  return (
    <>
      <ReadError name="Tasks" space={s.space} error={error} />
      {loading && <Loading as={board ? 'rows' : 'table'} />}
      {data && (
        <>
          {project && (
            <div className="task-nav tabs" role="group" aria-label="Project view">
              {['Tasks', 'Buy', 'Timeline', 'Research'].map((v) => (
                <wa-button
                  key={v}
                  size="small"
                  aria-pressed={view === v ? 'true' : 'false'}
                  appearance={view === v ? 'filled' : 'plain'}
                  variant={view === v ? 'brand' : 'neutral'}
                  onClick={() => setView(v)}
                >
                  {v}
                </wa-button>
              ))}
            </div>
          )}
          {view === 'Timeline' && project ? (
            <Timeline project={project} items={items} day={day} />
          ) : view === 'Research' && project ? (
            <Research project={project} s={s} />
          ) : (
            <>
              {buying ? (
                listId ? (
                  <ShoppingAdd {...props} listId={listId} open={open} />
                ) : (
                  <Empty>This project has no shopping list.</Empty>
                )
              ) : (
                s.writable && (
                  <div className="tools task-add">
                    <wa-input
                      className="grow"
                      label="Task title"
                      value={text}
                      onInput={(e) => change({ text: value(e) })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') add();
                      }}
                    />
                    <wa-input label="Due" type="date" value={due} onInput={(e) => change({ due: value(e) })} />
                    {project && (
                      <wa-checkbox checked={milestone} onChange={() => change({ milestone: !milestone })}>
                        Milestone
                      </wa-checkbox>
                    )}
                    <wa-button variant="brand" disabled={!text.trim()} onClick={add}>
                      Add task
                    </wa-button>
                  </div>
                )
              )}
              {board ? (
                <Board {...props} items={items} steps={steps} />
              ) : (
                <>
                  <Rows {...props} label={list?.name ?? project?.name ?? 'Tasks'} rows={showDone ? filtered : open} steps={steps} />
                  {!open.length && !showDone && <Empty>Nothing left to do.</Empty>}
                  {filtered.length > open.length && (
                    <wa-button appearance="plain" onClick={() => setDone(!showDone)}>
                      {showDone ? 'Hide completed' : 'Show completed (' + (filtered.length - open.length) + ')'}
                    </wa-button>
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
function ShoppingAdd({ s, listId, day, open, project }: Context & { listId: string; open: Task[]; project?: Project }) {
  const { data, error } = useRead(s.space, reads.listSuggestions({ listId }));
  const stores = useRead(s.space, reads.listStores({}));
  const projects = useRead(s.space, reads.listProjects({}));
  const [{ text = '', type, store = '' }, change] = useAddition(s.site.slug, 'shopping', listId, project?.id);
  const set = (text: string) => change({ text });
  const needsStores = hasQuickReference(text, '$');
  const needsProjects = hasQuickReference(text, '/');
  const waiting = (needsStores && stores.loading) || (needsProjects && projects.loading);
  const blocked = waiting || (needsStores && !!stores.error) || (needsProjects && !!projects.error);
  const said = parseQuickAdd(text, {
    today: day,
    stores: stores.data?.stores,
    projects: projects.data?.projects,
    kinds: new Set(['store', 'project']),
  });
  const guess = type ?? said.storeType ?? suggestStoreType(said.title);
  const onList = new Set(open.map((t) => itemKey(t.title)));
  const suggestions = data?.suggestions.filter((t) => !onList.has(t.key)) ?? [];
  const add = (name?: string) => {
    const title = name ?? said.title.trim();
    if (!title || !s.writable || (name === undefined && blocked)) return;
    const known = data?.known.find((t) => t.key === itemKey(title));
    s.add({
      title: known?.title ?? title,
      listId,
      storeType: name ? suggestStoreType(title) : ((guess || null) as StoreType | null),
      storeId: name ? null : store || said.storeId || null,
      projectId: project?.id ?? (name ? undefined : said.projectId),
    });
    if (!name) change();
  };
  return s.writable ? (
    <>
      <ReadError name="Suggestions" space={s.space} error={error} />
      {needsStores && <ReadError name="Stores" space={s.space} error={stores.error} />}
      {needsProjects && <ReadError name="Projects" space={s.space} error={projects.error} />}
      {waiting && <Loading as="line">Looking up shopping references…</Loading>}
      <div className="tools task-add">
        <wa-input
          className="grow"
          label="Shopping item"
          value={text}
          onInput={(e) => set(value(e))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <Select label="Store type" selected={guess} onPick={(type) => change({ type })}>
          {typeOptions()}
        </Select>
        <Select label="Only at" selected={store || said.storeId} onPick={(store) => change({ store })}>
          {stores.data?.stores.map((t) => (
            <wa-option key={t.id} value={t.id}>
              {t.name}
            </wa-option>
          ))}
        </Select>
        <wa-button variant="brand" disabled={blocked || !said.title.trim()} onClick={() => add()}>
          Add item
        </wa-button>
      </div>
      {text
        ? data?.known
            .filter((t) => !onList.has(t.key) && t.key.startsWith(itemKey(text)))
            .slice(0, 6)
            .map((t) => (
              <wa-button key={t.key} size="small" onClick={() => set(t.title)}>
                {t.title}
              </wa-button>
            ))
        : suggestions.map((t) => (
            <div key={t.key} className="tools">
              <wa-button size="small" appearance="outlined" onClick={() => add(t.title)}>
                + {t.title}
              </wa-button>
              <small>{rhythmLabel(t.everyDays)}</small>
              <wa-button
                size="small"
                appearance="plain"
                onClick={() => run(s, t.title, { method: 'snoozeSuggestion', input: { listId, key: t.key } })}
              >
                Not now
              </wa-button>
            </div>
          ))}
    </>
  ) : null;
}
function Shopping(props: Context & { after?: string }) {
  const { s, after } = props;
  const { data, error, loading, asOf } = useRead(s.space, reads.shopping({ after }));
  const [more, setMore] = useState(false);
  return (
    <>
      <ReadError space={s.space} name="Shopping" error={error} />
      {loading && <Loading as="section" />}
      {data && (
        <>
          {!after && <Manage s={s} source={{ kind: 'list', shopping: true }} />}
          {data.lists
            .filter((l) => l.kind === 'shopping')
            .map((l) => {
              const rows = data.items.filter((t) => t.listId === l.id);
              return rows.length || !after ? (
                <section key={l.id}>
                  <h2>
                    <wa-button appearance="plain" onClick={() => navigate(link('lists', s, l.id))}>
                      {l.name}
                    </wa-button>
                  </h2>
                  <Rows {...props} label={l.name} rows={s.confirmed(rows, asOf)} stores={data.stores} />
                </section>
              ) : null;
            })}
          {!data.items.length && <Empty>No items to buy.</Empty>}
          {data.next &&
            (more ? (
              <Shopping {...props} after={data.next} />
            ) : (
              <wa-button onClick={() => setMore(true)}>More items</wa-button>
            ))}
        </>
      )}
    </>
  );
}
function Projects(props: Context & { id: string | null }) {
  const { s, id } = props;
  const { data, error, loading } = useRead(s.space, reads.listProjects({}));
  const project = data?.projects.find((p) => p.id === id);
  return (
    <>
      <ReadError name="Projects" space={s.space} error={error} />
      {loading && <Loading as={id ? 'detail' : 'rows'} />}
      {data &&
        (id ? (
          project ? (
            <>
              <div className="tools">
                <strong>
                  {project.emoji} {project.name}
                </strong>
                <Manage s={s} source={{ kind: 'project', row: project }} />
              </div>
              <p>{project.description}</p>
              <Collection {...props} project={project} />
            </>
          ) : (
            <Empty>Project unavailable.</Empty>
          )
        ) : (
          <>
            <Manage s={s} source={{ kind: 'project' }} />
            <div className="panel">
              {sortProjects(data.projects).map((p) => (
                <button key={p.id} className="record row" onClick={() => navigate(link('projects', s, p.id))}>
                  <span className="grow">
                    {p.emoji} {p.name}
                    <br />
                    <small>
                      {STATUS_NAMES[p.status]} · {p.openTasks} open · {p.toBuy} to buy
                    </small>
                  </span>
                  {p.targetDate && <small>{formatDay(p.targetDate)}</small>}
                </button>
              ))}
            </div>
            {!data.projects.length && <Empty>No projects yet.</Empty>}
          </>
        ))}
    </>
  );
}
function Research({ project, s }: { project: Project; s: TaskSpace }) {
  const [rows] = useReads(project.folderId ? [s.space] : [], reads.listFolder({ folderId: project.folderId ?? '' }));
  return (
    <>
      <p className="research">{project.notes || 'No notes yet. Add research in Edit project.'}</p>
      {linksIn(project.notes).map((h) => (
        <p key={h}>
          <a href={h} target="_blank" rel="noreferrer">
            {h}
          </a>
        </p>
      ))}
      {project.folderId && (
        <>
          <a href={folderIdLink(project.folderId, s.site.slug)} target="_blank" rel="noreferrer">
            Open project folder in v1
          </a>
          <ReadError name="Project documents" space={s.space} error={rows?.error} />
          {rows?.loading && <Loading as="line">Loading project documents…</Loading>}
          {rows?.data?.map((f) => (
            <p key={f.id}>
              <a href={fileLink(f.id, s.site.slug)} target="_blank" rel="noreferrer">
                {f.name}
              </a>
            </p>
          ))}
        </>
      )}
    </>
  );
}
function Timeline({ project, items, day }: { project: Project; items: Task[]; day: string }) {
  const time = timelineOf(project, items, day);
  return (
    <div className="panel">
      <div className="row">
        <strong className="grow">{formatDay(time.from)}</strong>
        <strong>{formatDay(time.to)}</strong>
      </div>
      {time.marks.map((m) => (
        <div className="row timeline" key={m.task.id}>
          <span>
            {m.milestone ? '◆ ' : ''}
            {m.task.title}
            {m.done ? ' ✓' : ''}
          </span>
          <div>
            {time.today !== null && <i style={{ left: time.today * 100 + '%' }} />}
            <b style={{ left: m.at * 100 + '%' }}>{m.milestone ? '◆' : '●'}</b>
          </div>
          <small>{formatDay(m.date)}</small>
        </div>
      ))}
      {!time.marks.length && <Empty>No dated tasks yet.</Empty>}
      {time.undated.map((t) => (
        <p className="row" key={t.id}>
          ◆ {t.title} · No date
        </p>
      ))}
    </div>
  );
}
function Stores(props: Context & { id: string | null }) {
  const { s, id } = props;
  const { data, error, loading } = useRead(s.space, reads.listStores({}));
  const key = 'canopy.v2.stores.' + s.site.slug + '.' + s.space.viewer;
  let recent: string[] = [];
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(parsed)) recent = parsed;
  } catch {}
  return (
    <>
      <ReadError name="Stores" space={s.space} error={error} />
      {loading && <Loading as={id ? 'detail' : 'rows'} />}
      {data &&
        (id ? (
          <AtStore {...props} id={id} />
        ) : (
          <>
            <Manage s={s} source={{ kind: 'store' }} />
            <div className="panel">
              {storesInOrder(data.stores, recent).map((store) => (
                <button
                  className="record row"
                  key={store.id}
                  onClick={() => {
                    try {
                      localStorage.setItem(
                        key,
                        JSON.stringify([store.id, ...recent.filter((x) => x !== store.id)].slice(0, 20)),
                      );
                    } catch {}
                    navigate(link('stores', s, store.id));
                  }}
                >
                  <span className="grow">
                    {store.name}
                    <br />
                    <small>{store.types.map(storeTypeName).join(', ')}</small>
                  </span>
                  At the store →
                </button>
              ))}
            </div>
            {!data.stores.length && <Empty>No stores yet.</Empty>}
          </>
        ))}
    </>
  );
}
function AtStore(props: Context & { id: string }) {
  const { s, id } = props;
  const { data, error, loading, asOf } = useRead(s.space, reads.storeView({ storeId: id }));
  return (
    <>
      <ReadError name="At the store" space={s.space} error={error} />
      {loading && <Loading as="section" />}
      {data && (
        <>
          <div className="tools">
            <strong>At the store · {data.store.name}</strong>
            <Manage s={s} source={{ kind: 'store', row: data.store }} />
          </div>
          {data.groups.map((g) => (
            <section key={g.key}>
              <h2>
                {g.emoji} {g.name}
              </h2>
              <Rows {...props} label={g.name} rows={s.confirmed(g.items, asOf)} stores={[data.store]} />
            </section>
          ))}
          {!data.groups.length && <Empty>Nothing to buy here.</Empty>}
          {[...s.bought.values()]
            .filter((t) => storeCovers(data.store, t) && !data.groups.some((g) => g.items.some((i) => i.id === t.id)))
            .map((t) => (
              <div className="row" key={t.id}>
                <small className="grow">Bought · {t.title}</small>
                <wa-button
                  size="small"
                  appearance="outlined"
                  disabled={!s.writable || s.pending.has(t.id)}
                  onClick={() => s.edit(t, { status: 'needs-action' })}
                >
                  Undo
                </wa-button>
              </div>
            ))}
          {!!data.unsorted.length && (
            <>
              <h2>Unsorted</h2>
              {s.confirmed(data.unsorted, asOf).map((t) => (
                <div className="tools" key={t.id}>
                  {t.title}
                  <Select
                    label={'Where to buy ' + t.title}
                    onPick={(v) => {
                      if (v) s.edit(t, { storeType: v as StoreType });
                    }}
                    disabled={!s.writable}
                  >
                    {typeOptions()}
                  </Select>
                </div>
              ))}
            </>
          )}
        </>
      )}
    </>
  );
}
