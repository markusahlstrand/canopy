import { listedOnItsOwn, taskSection, TASK_SECTIONS } from '@canopy/scope-drive/spec/model';
import { SECTION_NAMES } from '../section-names';
import { ListTodo } from 'lucide-react';
import { useState } from 'react';
import { inStepOrder } from '@canopy/scope-drive/spec/model';
import { parseQuickAdd } from '../quick-add';
import { formatDay } from '../schedule-dates';
import type { Space, Task } from './data';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
export function QuickAdd({ spaces, day }: { spaces: Space[]; day: string }) {
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const space = spaces.find((s) => s.site.slug === target) ?? (!target ? spaces[0] : undefined);
  const { tokens, ...draft } = parseQuickAdd(text, { today: day, kinds: new Set(['date', 'show', 'repeat']) });
  const add = () => {
    if (!space || !draft.title.trim()) return;
    space.add(draft);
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
function TaskRow({ space, task, steps }: { space: Space; task: Task; steps: Task[] }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="entry">
      <div className="row">
        <Check task={task} space={space} />
        <div className="grow">
          {task.title}
          <br />
          <small>
            {space.site.name}
            {task.due && ' · ' + formatDay(task.due)}
            {steps.length
              ? ' · ' + steps.filter((t) => t.status === 'completed').length + '/' + steps.length + ' steps'
              : ''}
          </small>
        </div>
        <wa-button
          disabled={space.pending.has(task.id)}
          size="small"
          appearance="plain"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Close' : space.writable ? 'Edit' : 'View'}
        </wa-button>
      </div>
      {open && <Editor task={task} steps={inStepOrder(steps)} space={space} close={() => setOpen(false)} />}
    </div>
  );
}

function Editor({ space, task, steps, close }: { space: Space; task: Task; steps: Task[]; close: () => void }) {
  const [original] = useState(task);
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState(task.due ?? '');
  const [notes, setNotes] = useState(task.notes);
  const [step, setStep] = useState('');
  const disabled = !space.writable || space.pending.has(task.id);
  const add = () => {
    if (step.trim()) {
      space.add({ parentId: task.id, title: step.trim() });
      setStep('');
    }
  };
  return (
    <div
      className="editor"
      onKeyDown={(e) => {
        if (e.key === 'Escape') close();
      }}
    >
      <wa-input label="Title" disabled={disabled} value={title} onInput={(e) => setTitle(value(e))} />
      <wa-input label="Due" type="date" disabled={disabled} value={due} onInput={(e) => setDue(value(e))} />
      <wa-textarea label="Notes" rows={2} disabled={disabled} value={notes} onInput={(e) => setNotes(value(e))} />
      <wa-button
        variant="brand"
        disabled={disabled || !title.trim()}
        onClick={() => {
          space.edit(original, { title: title.trim(), due: due || null, notes });
          close();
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
              onInput={(e) => setStep(value(e))}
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
  visible,
  day,
  myDay,
  loading,
}: {
  visible: Space[];
  day: string;
  myDay: boolean;
  loading: boolean;
}) {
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
        .filter((t) => listedOnItsOwn(t) && t.status !== 'completed' && t.status !== 'cancelled')
        .map((t) => ({ t, s, steps: steps.get(t.id) ?? [], section: taskSection(t, day, s.settings) }));
    })
    .sort((a, b) => (a.t.due ?? '').localeCompare(b.t.due ?? ''));

  return (
    <>
      {TASK_SECTIONS.map((section) => {
        if (myDay && section !== 'today' && section !== 'overdue') return null;
        const rows = tasks.filter((r) => r.section === section);
        return rows.length ? (
          <section key={section}>
            <h2 className={section}>
              <ListTodo size={18} />
              {SECTION_NAMES[section]} <small>{rows.length}</small>
            </h2>
            <div className="panel">
              {rows.map(({ s, t, steps }) => (
                <TaskRow steps={steps} key={s.site.slug + ':' + t.id} space={s} task={t} />
              ))}
            </div>
          </section>
        ) : null;
      })}
      {loading ? (
        <p role="status">Loading tasks…</p>
      ) : (
        !tasks.some((r) => !myDay || ['today', 'overdue'].includes(r.section)) && (
          <p className="row muted">{visible.length ? 'No tasks to show.' : 'No spaces in this view.'}</p>
        )
      )}
    </>
  );
}
