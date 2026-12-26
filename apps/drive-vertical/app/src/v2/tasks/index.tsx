import { navigate, useRoute } from '../route';
import { Additions, Workspace, Tabs } from './workspace';
import { ActionStatus, run } from './actions';
import { openTask } from './open';
import { TaskTable } from './table';
import { listedOnItsOwn, taskSection, TASK_SECTIONS } from '@canopy/scope-drive/spec/model';
import { SECTION_NAMES } from '../../section-names';
import { ChevronRight, ChevronDown } from 'lucide-react';
import { matches, showsFromLabel } from '../../task-labels';
import { useLeaveWarning } from '../unsaved';
import { useState, useEffect, useRef } from 'react';
import { quickTaskDates } from '../../task-dates';
import { hasQuickReference, parseQuickAdd } from '../../quick-add';
import { formatDay, timedSpan, viewerTimeZone } from '../../schedule-dates';
import { tasks, type Change, type TaskSpace as Space, type Task } from './model';
import { useReads, reads, useActive, type SectionProps } from '../data';
import { ReadError, WriteStatus, Empty, Loading, Pending } from '../ui';
import './style.css';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
function useQuickTask(space: Space | undefined, text: string, day: string) {
  const [people] = useReads(
    space && hasQuickReference(text, '+') ? [space.space] : [],
    reads.listPeople({ limit: 200 }),
  );
  const [projects] = useReads(space && hasQuickReference(text, '/') ? [space.space] : [], reads.listProjects({}));
  const blocked = !!(people?.loading || projects?.loading || people?.error || projects?.error);
  const errors = (
    <>
      {people && <ReadError name="People" space={people.space} error={people.error} />}
      {projects && <ReadError name="Projects" space={projects.space} error={projects.error} />}
    </>
  );
  const { tokens, time, showFrom, ...task } = parseQuickAdd(text, {
    today: day,
    lists: space?.lists,
    me: space?.me,
    people: people?.data?.people?.map((p) => ({ ...p, name: p.name ?? p.email ?? p.principal })),
    projects: projects?.data?.projects,
    kinds: new Set(['date', 'show', 'repeat', 'person', 'list', 'project', 'time']),
  });
  const draft = { ...task, ...quickTaskDates(day, task.due, !!task.recurrence, showFrom) };
  return { tokens, time, draft, blocked, errors };
}
export function QuickAdd({ spaces, day }: { spaces: Space[]; day: string }) {
  const field = useRef<HTMLElement>(null);
  // New, in the frame, leads here: what is typed may name a day, a list or a person.
  const asked = useRoute().query.has('new');
  const active = useActive();
  const ready = !!spaces.length;
  useEffect(() => {
    if (!asked || !active || !ready) return;
    navigate('/tasks', true);
    void customElements.whenDefined('wa-input').then(() => field.current?.focus());
  }, [asked, active, ready]);
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  useLeaveWarning(!!text.trim());
  const space = spaces.find((s) => s.site.slug === target) ?? (!target ? spaces[0] : undefined);
  const { tokens, time, draft, blocked, errors } = useQuickTask(space, text, day);
  const [eventAdded, setEvent] = useState('');

  const add = () => {
    if (!space || !draft.title.trim() || blocked) return;
    if (time) {
      const date = draft.due ?? day;
      run(space, draft.title, {
        method: 'createEvent',
        input: {
          title: draft.title,
          allDay: false,
          ...timedSpan(date, time.at, time.until),
          timeZone: viewerTimeZone(),
        },
      });
      setEvent(draft.title + ' · ' + formatDay(date) + ' ' + time.at + ' · ' + space.site.name);
    } else {
      space.add(draft, text);
      setEvent('');
    }

    setText('');
  };
  if (!spaces.length) return null;
  return (
    <div className="add tools">
      <wa-input
        ref={(e) => void (field.current = e)}
        className="grow wa-visually-hidden-label"
        label="New task"
        placeholder="Add a task, e.g. Call Sam tomorrow"
        value={text}
        onInput={(e) => {
          setText(value(e));
          if (!target && space) setTarget(space.site.slug);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') add();
        }}
      />
      <wa-select
        className="wa-visually-hidden-label"
        label="Save to space"
        value={space?.site.slug ?? ''}
        placeholder="Choose space"
        onChange={(e) => setTarget(value(e))}
      >
        {spaces.map((s) => (
          <wa-option key={s.site.slug} value={s.site.slug}>
            {s.site.name}
          </wa-option>
        ))}
      </wa-select>
      <wa-button variant="brand" disabled={!draft.title.trim() || !space || blocked} onClick={add}>
        {time ? 'Add to calendar' : 'Add'}
      </wa-button>
      {errors}
      {time && (draft.assignee || draft.listId || draft.projectId) && (
        <small>Calendar events do not use task assignees, lists or projects.</small>
      )}
      {eventAdded && !text && <small>Calendar request · {eventAdded}</small>}
      {!!tokens.length && <small>{tokens.map((t) => t.text).join(' · ')}</small>}
    </div>
  );
}
export function Check({ space, task }: { space: Space; task: Task }) {
  const done = task.status === 'completed';
  return (
    <wa-checkbox
      checked={done}
      disabled={!space.writable || space.pending.has(task.id)}
      onChange={() => space.edit(task, { status: done ? 'needs-action' : 'completed' })}
    >
      <span className="wa-visually-hidden">Complete {task.title}</span>
    </wa-checkbox>
  );
}
export function validation(change: Change) {
  return change.refusal === 400 || change.refusal === 422;
}

export function SaveAction({
  space,
  change,
  day,
}: {
  space: Space;
  change: Change;
  day: string;
}) {
  const structured = change.quickInput === undefined;
  const initial = change.quickInput ?? change.create?.title ?? '';
  const [text, setText] = useState(initial);
  const quick = useQuickTask(structured ? undefined : space, text, day);
  if (!validation(change)) return null;
  // What was refused stays drawn in the task, where it is put right.
  if (change.update)
    return (
      <wa-button size="small" disabled={!space.writable} onClick={() => openTask(space.site.slug, change.id)}>
        Edit
      </wa-button>
    );
  if (!change.create) return null;
  const parentId = change.create.parentId;
  const draft = structured ? { ...change.create, title: text.trim() } : quick.draft;
  return (
    <>
      <wa-input
        size="small"
        label={parentId ? 'Correct step' : 'Correct task'}
        value={text}
        onInput={(e) => setText(value(e))}
      />
      {quick.errors}
      {!structured && quick.time && <small>Remove the time to save as a task.</small>}
      <wa-button
        size="small"
        disabled={
          !space.writable || !draft.title.trim() || text === initial || quick.blocked || (!structured && !!quick.time)
        }
        onClick={() => {
          if (quick.blocked) return;
          space.discard(change.id);
          space.add(draft, structured ? undefined : text);
        }}
      >
        Save correction
      </wa-button>
    </>
  );
}

export function Tasks({
  visible,
  day,
  myDay,
}: {
  visible: Space[];
  day: string;
  myDay: boolean;
}) {
  const [later, setLater] = useState(false);
  const [query, setQuery] = useState('');
  const search = myDay ? '' : query.trim();
  const [foldedSearch, setFoldedSearch] = useState('');
  const expanded = search ? foldedSearch !== search : later;
  const ready = visible.filter((s) => s.settings);
  const tasks = ready
    .flatMap((s) => {
      const rows = s.rows;
      const steps = new Map<string, Task[]>();
      for (const step of rows)
        if (step.parentId) {
          const siblings = steps.get(step.parentId) ?? [];
          siblings.push(step);
          steps.set(step.parentId, siblings);
        }
      return rows
        .filter(
          (t) =>
            listedOnItsOwn(t) &&
            (!search || matches(t, search)) &&
            t.status !== 'completed' &&
            t.status !== 'cancelled',
        )
        .map((t) => ({ t, s, steps: steps.get(t.id) ?? [], section: taskSection(t, day, s.settings) }));
    })
    .sort((a, b) => (a.t.due ?? '').localeCompare(b.t.due ?? ''));
  const shown = tasks.some((r) => !myDay || ['today', 'overdue'].includes(r.section));
  // Columns no task here fills stay out, the same for every section so they line up.
  const quiet = [
    ...(tasks.some(({ t }) => t.listId || t.projectId) ? [] : (['where'] as const)),
    ...(tasks.some(({ t }) => t.assignee) ? [] : (['assignee'] as const)),
  ];

  return (
    <>
      {!myDay && (
        <wa-input
          className="search wa-visually-hidden-label"
          type="search"
          size="small"
          label="Find tasks"
          placeholder="Find tasks, including Later"
          value={query}
          onInput={(e) => {
            setQuery(value(e));
            setFoldedSearch('');
          }}
        />
      )}
      {TASK_SECTIONS.map((section) => {
        if (myDay && section !== 'today' && section !== 'overdue') return null;
        const rows = tasks.filter((r) => r.section === section);
        return rows.length ? (
          <section key={section}>
            <h2 className={section}>
              {section === 'later' ? (
                <button
                  className="fold"
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => {
                    if (search) setFoldedSearch(expanded ? search : '');
                    else setLater(!expanded);
                  }}
                >
                  {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}Later <small>{rows.length}</small>
                </button>
              ) : (
                <>
                  {SECTION_NAMES[section]} <small>{rows.length}</small>
                </>
              )}
            </h2>
            {(section !== 'later' || expanded) && (
              <TaskTable
                hide={quiet}
                label={SECTION_NAMES[section]}
                rows={rows.map(({ s, t, steps }) => ({
                  s,
                  t,
                  steps,
                  show: section === 'later' ? showsFromLabel(t, day, s.settings!) : null,
                }))}
              />
            )}
          </section>
        ) : null;
      })}
      <Pending of={visible} empty={!shown} as="section" rows={myDay ? 3 : 5}>
        Loading tasks…
      </Pending>
      {!shown && !visible.some((s) => s.loading) && (!!ready.length || !visible.length) && (
        <Empty>
          {search ? 'No matching tasks.' : visible.length ? 'No tasks to show.' : 'No spaces in this view.'}
        </Empty>
      )}
    </>
  );
}

/** A link names a task as `?space=…&task=…`: it is shown beside the page, and the link leaves the address. */
function useLinkedTask() {
  const { query, href } = useRoute();
  const active = useActive();
  const id = query.get('task'),
    space = query.get('space');
  useEffect(() => {
    if (!active || !id || !space) return;
    navigate('/tasks', true);
    openTask(space, id);
  }, [href, active]);
}

// Decisions and today's tasks beside the agenda. One column below 690px, decisions first.
function MyDayColumns({
  parts,
  children,
}: {
  parts: { main: React.ReactNode; after?: React.ReactNode; side: React.ReactNode };
  children: React.ReactNode;
}) {
  return (
    <div className="day-grid">
      <div className="day-main">
        {parts.main}
        {children}
        {parts.after}
      </div>
      <div className="day-side">{parts.side}</div>
    </div>
  );
}

export default function TaskSection({
  visible: spaces,
  filter,
  day,
  agenda,
}: { agenda?: (spaces: Space[]) => { main: React.ReactNode; after?: React.ReactNode; side: React.ReactNode } } & SectionProps) {
  const active = useActive();
  const visible = spaces.map(tasks);
  const { path } = useRoute();
  const subview = !agenda && ['lists', 'projects', 'stores', 'shopping', 'log', 'board'].includes(path[0] ?? '');
  const key = JSON.stringify(spaces.map((s) => s.site.slug));
  useEffect(() => {
    if (!active) return;
    const stop = visible.map((s) => s.start());
    return () => stop.forEach((f) => f());
  }, [key, active]);
  useLinkedTask();
  const writable = visible.filter((s) => s.writable);
  return (
    <div className="task-section">
      {visible.map((s) => (
        <div key={s.site.slug}>
          {s.settings && <ActionStatus s={s} />}
          <ReadError name="Tasks" space={s.space} error={s.error} />
          {s.settings && (
            <WriteStatus
              queue={s}
              disabled={!s.writable}
              edit={(c) => <SaveAction space={s} change={c} day={day} />}
            />
          )}
        </div>
      ))}
      {!agenda && <Tabs />}
      <Additions>
        {subview && <Workspace visible={visible} filter={filter} day={day} />}
      </Additions>
      {agenda ? (
        <MyDayColumns parts={agenda(visible.filter((s) => s.settings || s.loading))}>
          <Tasks visible={visible} day={day} myDay />
        </MyDayColumns>
      ) : (
        <div hidden={subview}>
          {!writable.length && visible.some((s) => s.loading) && (
            <div className="add tools">
              <div className="grow">
                <Loading as="bar">Loading tasks…</Loading>
              </div>
              <div className="pick">
                <Loading quiet as="bar" />
              </div>
            </div>
          )}
          <QuickAdd spaces={writable} day={day} />
          {!subview && (
            <Tasks visible={visible} day={day} myDay={false} />
          )}
        </div>
      )}
    </div>
  );
}
