import { listedOnItsOwn, taskSection, TASK_SECTIONS } from '@canopy/scope-drive/spec/model';
import { SECTION_NAMES } from '../section-names';
import { ChevronRight, ChevronDown } from 'lucide-react';
import { matches, showsFromLabel } from '../task-labels';
import { useLeaveWarning } from './unsaved';
import { useState, useEffect } from 'react';
import { inStepOrder } from '@canopy/scope-drive/spec/model';
import { parseQuickAdd } from '../quick-add';
import { formatDay } from '../schedule-dates';
import type { Space, Task } from './data';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
export function QuickAdd({ spaces, day }: { spaces: Space[]; day: string }) {
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  useLeaveWarning(!!text.trim());
  const space = spaces.find((s) => s.site.slug === target) ?? (!target ? spaces[0] : undefined);
  const { tokens, ...draft } = parseQuickAdd(text, { today: day, kinds: new Set(['date', 'show', 'repeat']) });
  const add = () => {
    if (!space || !draft.title.trim()) return;
    const { showFrom, ...task } = draft;
    const due = task.due ?? (task.recurrence ? day : undefined);
    space.add({ ...task, due, ...(showFrom && (!due || showFrom <= due) ? { showFrom } : {}) });
    setText('');
  };
  if (!spaces.length) return null;
  return (
    <div className="add tools">
      <wa-input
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
      <wa-button variant="brand" disabled={!draft.title.trim() || !space} onClick={add}>
        Add
      </wa-button>
      {!!tokens.length && <small>{tokens.map((t) => t.text).join(' · ')}</small>}
    </div>
  );
}
function Check({ space, task }: { space: Space; task: Task }) {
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
type Edit = { space: Space; original: Task; title: string; notes: string; due: string; step: string };
function dirty(edit: Edit) {
  const { original, title, notes, due, step } = edit;
  return title !== original.title || notes !== original.notes || due !== (original.due ?? '') || !!step.trim();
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
  return { active, setEdit, close };
}
type TaskEditor = ReturnType<typeof useTaskEditor>;
function TaskRow({
  space,
  task,
  steps,
  show,
  editor,
}: {
  space: Space;
  task: Task;
  steps: Task[];
  show?: string | null;
  editor: TaskEditor;
}) {
  const { active, setEdit, close } = editor;
  const open = active?.space === space && active.original.id === task.id;
  return (
    <div className="entry">
      <div className="row">
        <Check task={task} space={space} />
        <button
          type="button"
          className="open-task grow"
          aria-expanded={open}
          disabled={space.pending.has(task.id)}
          onClick={() => {
            if (close() && !open)
              setEdit({ space, original: task, title: task.title, notes: task.notes, due: task.due ?? '', step: '' });
          }}
        >
          <span className="grow">
            {task.title}
            <br />
            <small>
              {space.site.name}
              {task.due && ' · ' + formatDay(task.due)}
              {show && ' · ' + show}
              {steps.length
                ? ' · ' + steps.filter((t) => t.status === 'completed').length + '/' + steps.length + ' steps'
                : ''}
            </small>
          </span>
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
      </div>
      {open && <Editor edit={active} steps={inStepOrder(steps)} editor={editor} />}
    </div>
  );
}

function Editor({ edit, steps, editor }: { edit: Edit; steps: Task[]; editor: TaskEditor }) {
  const { original: task, title, due, notes, step, space } = edit;
  const { setEdit, close } = editor;
  const disabled = !space.writable || space.pending.has(task.id);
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
      <wa-textarea
        label="Notes"
        rows={2}
        disabled={disabled}
        value={notes}
        onInput={(e) => setEdit({ ...edit, notes: value(e) })}
      />
      <wa-button
        variant="brand"
        disabled={disabled || !title.trim() || !!step.trim()}
        onClick={() => {
          space.edit(task, { title: title.trim(), due: due || null, notes });
          setEdit(undefined);
        }}
      >
        Save changes
      </wa-button>
      {!task.parentId && (
        <>
          <strong>Steps</strong>
          {steps.map((t) => (
            <div key={t.id} className="tools">
              <Check space={space} task={t} />
              <span className="grow">{t.title}</span>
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
    </div>
  );
}

export function Tasks({
  editor,
  visible,
  day,
  myDay,
  loading,
}: {
  editor: TaskEditor;
  visible: Space[];
  day: string;
  myDay: boolean;
  loading: boolean;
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
              <div className="panel">
                {rows.map(({ s, t, steps }) => (
                  <TaskRow
                    editor={editor}
                    show={section === 'later' ? showsFromLabel(t, day, s.settings!) : null}
                    steps={steps}
                    key={s.site.slug + ':' + t.id}
                    space={s}
                    task={t}
                  />
                ))}
              </div>
            )}
          </section>
        ) : null;
      })}
      {loading ? (
        <p role="status">Loading tasks…</p>
      ) : (
        !tasks.some((r) => !myDay || ['today', 'overdue'].includes(r.section)) && (
          <p className="row muted">
            {search ? 'No matching tasks.' : visible.length ? 'No tasks to show.' : 'No spaces in this view.'}
          </p>
        )
      )}
    </>
  );
}
