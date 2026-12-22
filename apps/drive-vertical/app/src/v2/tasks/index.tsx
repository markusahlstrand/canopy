import { navigate, useRoute } from '../route';
import { Additions, Workspace, Tabs } from './workspace';
import { Options, Work } from './work';
import { ActionStatus, run } from './actions';
import { TaskTable } from './table';
import type { Patch } from './model';
import { listedOnItsOwn, taskSection, TASK_SECTIONS } from '@canopy/scope-drive/spec/model';
import { SECTION_NAMES } from '../../section-names';
import { ChevronRight, ChevronDown } from 'lucide-react';
import { matches, showsFromLabel } from '../../task-labels';
import { useLeaveWarning } from '../unsaved';
import { useState, useEffect, useRef } from 'react';
import { inStepOrder } from '@canopy/scope-drive/spec/model';
import { quickTaskDates, taskDateError } from '../../task-dates';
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
    navigate('/v2/tasks', true);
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
type Edit = {
  /** Opened from outside the list, so its row comes into view and takes focus, once. */
  reveal?: boolean;
  note?: string;
  extra?: Patch;
  refusal?: Change;
  space: Space;
  original: Task;
  title: string;
  notes: string;
  due: string;
  step: string;
};
export const editOf = (space: Space, task: Task): Edit => ({
  space,
  original: task,
  title: task.title,
  notes: task.notes,
  due: task.due ?? '',
  step: '',
});
function dirty(edit: Edit) {
  const { original, title, notes, due, step } = edit;
  return (
    title !== original.title ||
    notes !== original.notes ||
    due !== (original.due ?? '') ||
    !!step.trim() ||
    !!edit.note?.trim() ||
    !!edit.extra
  );
}

// Filtering or navigating within v2 can unmount a row. Its draft belongs
// to the page and retains the revision that was actually opened.
export function useTaskEditor() {
  const [edit, setEdit] = useState<Edit>();
  const active = edit?.space.settings ? edit : undefined;
  useEffect(() => {
    if (edit && !active) setEdit(undefined);
  }, [edit, active]);
  useLeaveWarning(!!active && dirty(active));
  const close = () => {
    if (!active || !dirty(active) || window.confirm('Discard unsaved task changes?')) {
      setEdit(undefined);
      return true;
    }
    return false;
  };
  function recover(space: Space, change: Change) {
    const { original, update } = change;
    if (!original || !update || !close()) return;
    const { taskId, revision, title, notes, due, ...extra } = update;
    setEdit({
      space,
      extra,
      original,
      title: update.title ?? original.title,
      notes: update.notes ?? original.notes,
      due: (update.due === undefined ? original.due : update.due) ?? '',
      step: '',
      refusal: change,
    });
    space.discard(change.id);
  }
  return { active, setEdit, close, recover };
}
export type TaskEditor = ReturnType<typeof useTaskEditor>;
export function validation(change: Change) {
  return change.refusal === 400 || change.refusal === 422;
}

// A refused update may no longer be in the current section or search.
// Keep its editor reachable independently of the visible task rows.
export function RecoveredEditor({ editor }: { editor: TaskEditor }) {
  const edit = editor.active;
  if (!edit?.refusal) return null;
  return (
    <section className="panel">
      <div className="row">
        <strong className="grow">
          {edit.space.site.name} · {edit.original.title}
        </strong>
        <wa-button size="small" onClick={editor.close}>
          Close
        </wa-button>
      </div>
      <p className="row" role="alert">
        {edit.refusal.error}
      </p>
      <Editor edit={edit} editor={editor} steps={[]} />
    </section>
  );
}

export function SaveAction({
  space,
  change,
  editor,
  day,
}: {
  space: Space;
  change: Change;
  editor: TaskEditor;
  day: string;
}) {
  const structured = change.quickInput === undefined;
  const initial = change.quickInput ?? change.create?.title ?? '';
  const [text, setText] = useState(initial);
  const quick = useQuickTask(structured ? undefined : space, text, day);
  if (!validation(change)) return null;
  if (change.update?.title !== undefined)
    return (
      <wa-button size="small" disabled={!space.writable} onClick={() => editor.recover(space, change)}>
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

export function Editor({ edit, steps, editor }: { edit: Edit; steps: Task[]; editor: TaskEditor }) {
  const { original: task, title, due, notes, step, space } = edit;
  const { setEdit, close } = editor;
  const disabled = !space.writable || space.pending.has(task.id);
  // Reordering submits every step ID, including any optimistic siblings.
  const addingStep = [...space.pending.values()].some((change) => change.create?.parentId === task.id);
  const rejected = edit.refusal?.update;
  const [more, setMore] = useState(false);
  const [work, setWork] = useState(false);
  const current = { ...task, ...edit.extra, due: due || null };
  const unchanged =
    rejected &&
    Object.entries(edit.extra ?? {}).every(
      ([k, v]) => JSON.stringify(rejected[k as keyof Patch]) === JSON.stringify(v),
    ) &&
    rejected.title?.trim() === title.trim() &&
    rejected.notes === notes &&
    rejected.due === (due || null);
  const dateError = taskDateError(due, !!current.recurrence, current.showFrom);
  const add = () => {
    if (step.trim()) {
      space.add({ parentId: task.id, title: step.trim() });
      setEdit({ ...edit, step: '' });
    }
  };
  return (
    <div
      className="editor"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      <wa-input
        label="Title"
        disabled={disabled}
        value={title}
        onInput={(e) => setEdit({ ...edit, title: value(e) })}
      />
      <wa-input
        label="Due"
        type="date"
        disabled={disabled}
        value={due}
        onInput={(e) => setEdit({ ...edit, due: value(e) })}
      />
      <wa-button size="small" appearance="plain" aria-expanded={more ? 'true' : 'false'} onClick={() => setMore(!more)}>
        Task details
      </wa-button>
      {more && (
        <Options
          s={space}
          task={current}
          disabled={disabled}
          onChange={(patch) => setEdit({ ...edit, extra: { ...edit.extra, ...patch } })}
        />
      )}
      {dateError && (
        <p role="alert" className="overdue">
          {dateError}
        </p>
      )}
      <wa-textarea
        label="Notes"
        rows={2}
        disabled={disabled}
        value={notes}
        onInput={(e) => setEdit({ ...edit, notes: value(e) })}
      />
      <wa-button
        variant="brand"
        disabled={disabled || !!unchanged || !!dateError || !title.trim() || !!step.trim() || !!edit.note?.trim()}
        onClick={() => {
          if (dateError || unchanged) return;
          space.edit(task, { ...edit.extra, title, due: due || null, notes });
          setEdit(undefined);
        }}
      >
        Save changes
      </wa-button>
      {!task.parentId && !space.lists.some((l) => l.id === task.listId && l.kind === 'shopping') && !edit.refusal && (
        <>
          <strong>Steps</strong>
          {steps.map((t, i) => (
            <div key={t.id} className="tools">
              <Check space={space} task={t} />
              <span className="grow">{t.title}</span>
              {i > 0 && (
                <wa-button
                  size="small"
                  disabled={disabled || addingStep}
                  onClick={() => {
                    const order = steps.map((t) => t.id);
                    order.splice(i, 1);
                    order.splice(i - 1, 0, t.id);
                    run(space, task.title, { method: 'reorderSteps', input: { taskId: task.id, order } });
                  }}
                >
                  Move up
                </wa-button>
              )}
              <wa-button
                size="small"
                disabled={disabled || space.pending.has(t.id)}
                appearance="plain"
                onClick={() => {
                  if (window.confirm('Remove step ' + t.title + '?'))
                    run(space, t.title, { method: 'deleteTask', input: { taskId: t.id } });
                }}
              >
                Remove
              </wa-button>
            </div>
          ))}
          <div className="tools">
            <wa-input
              className="grow wa-visually-hidden-label"
              label="New step"
              placeholder="New step"
              value={step}
              disabled={disabled}
              onInput={(e) => setEdit({ ...edit, step: value(e) })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') add();
              }}
            />
            <wa-button disabled={disabled || !step.trim()} onClick={add}>
              Add step
            </wa-button>
          </div>
        </>
      )}
      {!edit.refusal && (
        <>
          <wa-button size="small" appearance="plain" onClick={() => setWork(!work)}>
            Task log and documents{edit.note?.trim() && !work ? ' (draft)' : ''}
          </wa-button>
          {work && (
            <Work
              body={edit.note ?? ''}
              setBody={(note) => setEdit({ ...edit, note })}
              s={space}
              task={task}
              close={() => setEdit(undefined)}
            />
          )}
        </>
      )}
    </div>
  );
}

export function Tasks({
  editor,
  visible,
  day,
  myDay,
}: {
  editor: TaskEditor;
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
  const missing = useLinkedTask(myDay ? [] : visible, editor, () => {
    setQuery('');
    setLater(true);
  });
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
      {missing && <Empty>That task is no longer open.</Empty>}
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
                editor={editor}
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

/**
 * Opens the task a link names (`?space=…&task=…`) in its row, then takes the link out of the
 * address, so following it again opens it again. True when the task is not in the list any more.
 */
function useLinkedTask(visible: Space[], editor: TaskEditor, show: () => void) {
  const { query, href } = useRoute();
  const id = query.get('task');
  const space = id ? visible.find((s) => s.site.slug === query.get('space')) : undefined;
  const task = space?.rows.find((t) => t.id === id);
  useEffect(() => {
    if (!space || !task) return;
    const { active } = editor;
    // Already open: what is being written there stays.
    const same = active && !active.refusal && active.space === space && active.original.id === task.id;
    if (same || editor.close()) {
      show();
      editor.setEdit({ ...(same ? active : editOf(space, task)), reveal: true });
    }
    navigate('/v2/tasks', true);
  }, [href, !!task]);
  return !!space?.settings && !task;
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
  const editor = useTaskEditor();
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
              edit={(c) => <SaveAction space={s} change={c} editor={editor} day={day} />}
            />
          )}
        </div>
      ))}
      {editor.active && visible.includes(editor.active.space) && <RecoveredEditor editor={editor} />}
      {!agenda && <Tabs />}
      <Additions>
        {subview && <Workspace visible={visible} filter={filter} editor={editor} day={day} />}
      </Additions>
      {agenda ? (
        <MyDayColumns parts={agenda(visible.filter((s) => s.settings || s.loading))}>
          <Tasks editor={editor} visible={visible} day={day} myDay />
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
            <Tasks editor={editor} visible={visible} day={day} myDay={false} />
          )}
        </div>
      )}
    </div>
  );
}
