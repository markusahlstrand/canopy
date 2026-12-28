import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { ArrowUp, FileText, GripVertical, MoreHorizontal, Plus, Trash2, X } from 'lucide-react';
import { foldActivity, inStepOrder, type TaskActivity, type TaskLink } from '@canopy/scope-drive/spec/model';
import { PreviewResizeHandle, PREVIEW_WIDTH_VAR, clampPreviewWidth, usePreviewWidth } from '../../preview-resize';
import { activityText, whoOf } from '../../task-options';
import { taskDateError } from '../../task-dates';
import { useRead, reads, type Space } from '../data';
import { DocLink } from '../document-panel/context';
import { Loading } from '../loading';
import { useMenuAt } from '../menu';
import { useLeaveWarning } from '../unsaved';
import { Confirm, ReadError } from '../ui';
import { actions, run, value } from './actions';
import { tasks, type Patch, type Task, type TaskSpace } from './model';
import { closeTask, openTask, taskKey, type TaskTarget } from './open';
import { Options } from './work';
import '../documents/sections.css';
import '../document-panel/panel.css';
import './panel.css';

const focusFirst = (element: HTMLElement | null) => element?.focus({ preventScroll: true });
const KEEPS_THE_KEY = 'dialog, wa-dialog, wa-select, wa-dropdown, wa-popup, [role=listbox], [role=menu]';

/** Closes on Escape, and gives focus back to the row it was opened from. */
function usePanelKeys(target: TaskTarget) {
  const key = taskKey(target);
  const last = useRef(key);
  last.current = key;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // A menu, a dialog or a picker that is open takes the key first.
      if ((e.target as Element | null)?.closest?.(KEEPS_THE_KEY) || document.querySelector('dialog[open], wa-dialog[open]')) return;
      e.preventDefault();
      // What is being written is saved as it loses focus.
      (document.activeElement as HTMLElement | null)?.blur();
      closeTask();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-task-link]')).find((e) => e.dataset.taskLink === last.current);
      requestAnimationFrame(() => row?.focus({ preventScroll: true }));
    };
  }, []);
}

/** Text that is saved when it is left, and, where it is long, also a moment after the last key. */
function useText(text: string, save: (text: string) => void, { after, valid = () => true }: { after?: number; valid?: (text: string) => boolean } = {}) {
  const [draft, setDraft] = useState<string>();
  const kept = useRef<{ draft?: string; text: string; save: (text: string) => void }>({ text, save });
  kept.current = { draft, text, save };
  const commit = () => {
    const now = kept.current;
    if (now.draft === undefined) return;
    if (now.draft !== now.text && valid(now.draft)) now.save(now.draft);
    setDraft(undefined);
  };
  useEffect(() => {
    if (!after || draft === undefined || draft === text) return;
    const timer = setTimeout(() => kept.current.save(kept.current.draft!), after);
    return () => clearTimeout(timer);
  }, [draft]);
  // The panel closed, or another task took its place, before the field was left.
  useEffect(() => () => commit(), []);
  useLeaveWarning(draft !== undefined && draft !== text);
  return { shown: draft ?? text, write: setDraft, commit, forget: () => setDraft(undefined) };
}

function Title({ task, disabled, save }: { task: Task; disabled: boolean; save: (patch: Patch) => void }) {
  const { shown, write, commit, forget } = useText(task.title, (title) => save({ title: title.trim() }), { valid: (t) => !!t.trim() });
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current!;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [shown]);
  return (
    <textarea
      ref={field}
      className="task-title"
      aria-label="Title"
      rows={1}
      maxLength={500}
      disabled={disabled}
      value={shown}
      // A title is one line, however many it takes on screen.
      onChange={(e) => write(e.target.value.replace(/\s*\n\s*/g, ' '))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === 'Escape' && shown !== task.title) {
          // The first Escape takes back what was typed; the next closes.
          e.preventDefault();
          forget();
        }
      }}
    />
  );
}
function Notes({ task, disabled, save }: { task: Task; disabled: boolean; save: (patch: Patch) => void }) {
  const { shown, write, commit } = useText(task.notes, (notes) => save({ notes }), { after: 1200 });
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current!;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [shown]);
  return (
    <textarea
      ref={field}
      className="task-notes"
      aria-label="Notes"
      placeholder={disabled ? 'No notes' : 'Add notes…'}
      disabled={disabled}
      value={shown}
      onChange={(e) => write(e.target.value)}
      onBlur={commit}
    />
  );
}
function Due({ task, disabled, save }: { task: Task; disabled: boolean; save: (patch: Patch) => void }) {
  const [refused, refuse] = useState<string | null>(null);
  return (
    <>
      <wa-input
        size="small"
        label="Due"
        type="date"
        disabled={disabled}
        value={task.due ?? ''}
        onChange={(e) => {
          const due = value(e);
          const why = taskDateError(due, !!task.recurrence, task.showFrom);
          refuse(why || null);
          if (!why && due !== (task.due ?? '')) save({ due: due || null });
        }}
      />
      {refused && (
        <p role="alert" className="overdue">
          {refused}
        </p>
      )}
    </>
  );
}

/** One part of the panel, with its name and, to the right, how much of it there is or what adds to it. */
function Part({ name, aside, children }: { name: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="task-part" aria-label={name}>
      <div className="task-part-head">
        <h3>{name}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** A task's steps: ticked off, put in order by the handle, and added one after another with Enter. */
function Steps({ s, task, steps, disabled }: { s: TaskSpace; task: Task; steps: Task[]; disabled: boolean }) {
  const [text, setText] = useState('');
  const [drag, setDrag] = useState<{ id: string; to: number }>();
  const list = useRef<HTMLUListElement>(null);
  useLeaveWarning(!!text.trim());
  const [removing, remove] = useState<Task>();
  // Ordering names every step, so it waits for one that is being added to get its id.
  const settling = steps.some((t) => s.pending.has(t.id) && !!s.pending.get(t.id)!.create);
  const place = (id: string, to: number) => {
    const order = steps.map((t) => t.id);
    const from = order.indexOf(id);
    const at = Math.max(0, Math.min(order.length - 1, to));
    if (from < 0 || from === at) return;
    order.splice(at, 0, ...order.splice(from, 1));
    run(s, task.title, { method: 'reorderSteps', input: { taskId: task.id, order } });
  };
  const add = () => {
    if (!text.trim()) return;
    s.add({ parentId: task.id, title: text.trim() });
    setText('');
  };
  /** Which place in the list the pointer is at. */
  const placeAt = (e: PointerEvent) => {
    const rows = Array.from(list.current!.children);
    const at = rows.findIndex((row) => {
      const { top, height } = row.getBoundingClientRect();
      return e.clientY < top + height / 2;
    });
    return at < 0 ? rows.length : at;
  };
  const menu = useMenuAt<Task>((step) => {
    const at = steps.findIndex((t) => t.id === step.id);
    const off = disabled || settling;
    return {
      label: 'Actions for ' + step.title,
      about: step.title,
      items: [
        { value: 'open', label: 'Open', disabled: !!s.pending.get(step.id)?.create },
        { value: 'up', label: 'Move up', disabled: off || at <= 0 },
        { value: 'down', label: 'Move down', disabled: off || at === steps.length - 1 },
        { value: 'remove', label: 'Remove', icon: <Trash2 size={16} aria-hidden />, disabled: off || s.pending.has(step.id), danger: true, divided: true },
      ],
      onSelect(value) {
        if (value === 'open') openTask(s.site.slug, step.id);
        else if (value === 'remove') remove(step);
        else place(step.id, at + (value === 'up' ? -1 : 1));
      },
    };
  });
  const done = steps.filter((t) => t.status === 'completed').length;
  return (
    <Part name="Subtasks" aside={!!steps.length && <small>{done} of {steps.length}</small>}>
      {!!steps.length && (
        <ul ref={list} className="task-steps">
          {steps.map((t, i) => (
            <li
              key={t.id}
              data-dragged={drag?.id === t.id || undefined}
              data-before={(drag && drag.id !== t.id && drag.to === i) || undefined}
              data-after={(drag && drag.id !== t.id && drag.to === steps.length && i === steps.length - 1) || undefined}
              onContextMenu={(e) => menu.open(e, t, null)}
            >
              {!disabled && (
                <button
                  type="button"
                  className="task-grip"
                  aria-label={'Move ' + t.title}
                  title="Drag to put it elsewhere, or use the arrow keys"
                  disabled={settling || steps.length < 2}
                  onKeyDown={(e) => {
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                    e.preventDefault();
                    place(t.id, i + (e.key === 'ArrowUp' ? -1 : 1));
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDrag({ id: t.id, to: i });
                  }}
                  onPointerMove={(e) => drag && setDrag({ ...drag, to: placeAt(e) })}
                  onPointerUp={(e) => {
                    if (!drag) return;
                    const to = placeAt(e);
                    setDrag(undefined);
                    // Taken out of its old place first, so what is after it has moved up by one.
                    place(t.id, to > i ? to - 1 : to);
                  }}
                  onPointerCancel={() => setDrag(undefined)}
                >
                  <GripVertical size={15} aria-hidden />
                </button>
              )}
              <wa-checkbox
                checked={t.status === 'completed'}
                disabled={disabled || s.pending.has(t.id)}
                onChange={() => s.edit(t, { status: t.status === 'completed' ? 'needs-action' : 'completed' })}
              >
                <span className="wa-visually-hidden">Complete {t.title}</span>
              </wa-checkbox>
              <button type="button" className="task-step-title" data-done={t.status === 'completed' || undefined} disabled={!!s.pending.get(t.id)?.create} onClick={() => openTask(s.site.slug, t.id)}>
                {t.title}
              </button>
              <button type="button" className="icon-button" aria-label={'Actions for ' + t.title} onClick={(e) => menu.open(e, t, e.currentTarget)}>
                <MoreHorizontal size={16} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      {!disabled && (
        <div className="task-new">
          <Plus size={16} aria-hidden />
          <input
            aria-label="New subtask"
            placeholder="Add a subtask"
            value={text}
            maxLength={500}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') add();
            }}
          />
          {text.trim() && (
            <wa-button size="small" onClick={add}>
              Add
            </wa-button>
          )}
        </div>
      )}
      {menu.drawn}
      {removing && (
        <Confirm
          title="Remove subtask?"
          confirm="Remove"
          onClose={() => remove(undefined)}
          onConfirm={() => {
            run(s, removing.title, { method: 'deleteTask', input: { taskId: removing.id } });
            remove(undefined);
          }}
        >
          {removing.title}
        </Confirm>
      )}
    </Part>
  );
}

/** The documents a task is about. One opens in front of the task, and closing it is back here. */
function Documents({ s, task, links, disabled }: { s: TaskSpace; task: Task; links: TaskLink[]; disabled: boolean }) {
  const [term, setTerm] = useState<string>();
  const wanted = (term ?? '').trim();
  return (
    <Part
      name="Documents"
      aside={
        !disabled &&
        term === undefined && (
          <button type="button" className="icon-button" aria-label="Link a document" title="Link a document" onClick={() => setTerm('')}>
            <Plus size={17} aria-hidden />
          </button>
        )
      }
    >
      {!!links.length && (
        <ul className="task-docs">
          {links.map((link) => (
            <li key={link.id}>
              <FileText size={16} aria-hidden />
              <span className="grow">
                {/* Unreadable for a reason other than a folder only the space's owners see: such a link is never sent. */}
                {!link.readable ? (
                  <span className="muted">Document unavailable</span>
                ) : link.kind === 'file' ? (
                  <DocLink space={s.space} source={{ fileId: link.ref, name: link.title }}>
                    {link.title}
                  </DocLink>
                ) : (
                  link.title
                )}
              </span>
              {!disabled && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={'Unlink ' + (link.readable ? link.title : 'document')}
                  title="Unlink"
                  onClick={() => run(s, 'Unlink document', { method: 'unlinkTask', input: { taskId: task.id, linkId: link.id } })}
                >
                  <X size={16} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!links.length && term === undefined && <p className="muted">None linked.</p>}
      {term !== undefined && (
        <div
          className="task-find"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            setTerm(undefined);
          }}
        >
          <wa-input ref={(e) => void customElements.whenDefined('wa-input').then(() => term === '' && e?.focus())} size="small" type="search" label="Find a document" placeholder={'Find a document in ' + s.site.name} className="wa-visually-hidden-label" value={term} onInput={(e) => setTerm(value(e))} />
          {wanted.length >= 2 && (
            <Hits
              space={s.space}
              term={wanted}
              linked={links.map((l) => l.ref)}
              onPick={(id, name) => {
                run(s, name, { method: 'linkTask', input: { taskId: task.id, ref: id } });
                setTerm(undefined);
              }}
            />
          )}
        </div>
      )}
    </Part>
  );
}
function Hits({ space, term, linked, onPick }: { space: Space; term: string; linked: string[]; onPick: (id: string, name: string) => void }) {
  const { data, error, loading } = useRead(space, reads.search({ term, limit: 10 }));
  const hits = (data?.hits ?? []).filter((hit) => !linked.includes(hit.id));
  return (
    <>
      <ReadError name="Documents" space={space} error={error} />
      {loading && !data && <Loading as="rows" rows={2}>Searching…</Loading>}
      {data && !hits.length && <p className="muted">No documents found.</p>}
      {hits.map((hit) => (
        <button type="button" className="task-hit" key={hit.id} onClick={() => onPick(hit.id, hit.name)}>
          <FileText size={16} aria-hidden />
          <span className="wa-visually-hidden">Link </span>
          {hit.name}
        </button>
      ))}
    </>
  );
}

const DAY = 24 * 60 * 60_000;
/** When it was, short: "14:05" today, "Tue 14:05" this week, and the date before that. */
function when(at: string) {
  const date = new Date(at),
    now = new Date();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return time;
  if (now.getTime() - date.getTime() < 6 * DAY) return date.toLocaleDateString([], { weekday: 'short' }) + ' ' + time;
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** What happened to a task and what was said about it, oldest first, and where the next comment is written. */
function Timeline({ s, task, entries, created, disabled }: { s: TaskSpace; task: Task; entries: TaskActivity[]; created: { at: string; by: string }; disabled: boolean }) {
  const people = useRead(s.space, reads.listPeople({ limit: 200 })).data?.people ?? [];
  const [body, setBody] = useState('');
  useLeaveWarning(!!body.trim());
  const log = [...foldActivity(entries).values()].flatMap((r) => r.log).sort((a, b) => a.at.localeCompare(b.at));
  // Shown at once, and until the log has it: between the answer and the next read it is in neither.
  const [posted, setPosted] = useState<{ id: string; body: string; at: number }[]>([]);
  const failed = (id: string) => !!actions(s.space).pending.get(id)?.error;
  const here = (note: (typeof posted)[number]) => log.some((e) => e.kind === 'note' && e.actor === s.me && e.body === note.body && Date.parse(e.at) > note.at - 2 * 60_000);
  const arrived = posted.filter(here).map((note) => note.id).join();
  // Forgotten once it is there, or removing it would bring it back as one on its way.
  useEffect(() => {
    if (arrived) setPosted((all) => all.filter((note) => !arrived.split(',').includes(note.id)));
  }, [arrived]);
  const sending = posted.filter((note) => !failed(note.id) && !here(note));
  const post = () => {
    const said = body.trim();
    const id = said && run(s, said, { method: 'addTaskNote', input: { taskId: task.id, body: said } });
    if (!id) return;
    setPosted([...posted, { id, body: said, at: Date.now() }]);
    setBody('');
  };
  return (
    <Part name="Activity">
      <ol className="task-timeline">
        <li className="event">
          <span>
            <b>{whoOf(created.by, people, s.me)}</b> added the task
          </span>
          <time dateTime={created.at} title={new Date(created.at).toLocaleString()}>
            {when(created.at)}
          </time>
        </li>
        {log.map((e) =>
          e.kind === 'note' && e.body ? (
            <li key={e.id} className="comment">
              <div className="task-comment-head">
                <b>{whoOf(e.actor, people, s.me)}</b>
                <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>
                  {when(e.at)}
                </time>
                {e.actor === s.me && !disabled && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Remove comment"
                    title="Remove comment"
                    onClick={() => run(s, 'Remove comment', { method: 'deleteTaskNote', input: { taskId: e.taskId, noteId: e.id } })}
                  >
                    <X size={15} aria-hidden />
                  </button>
                )}
              </div>
              <p>{e.body}</p>
            </li>
          ) : (
            <li key={e.id} className="event">
              <span>
                <b>{whoOf(e.actor, people, s.me)}</b> {activityText(e, people, s.me, s.lists)}
              </span>
              <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>
                {when(e.at)}
              </time>
            </li>
          ),
        )}
        {sending.map((note) => (
          <li key={note.id} className="comment" aria-busy="true">
            <div className="task-comment-head">
              <b>You</b>
              <small>Saving…</small>
            </div>
            <p>{note.body}</p>
          </li>
        ))}
      </ol>
      {!disabled && (
        <div className="task-composer">
          <wa-textarea
            className="wa-visually-hidden-label"
            size="small"
            rows={1}
            resize="auto"
            label="Comment"
            placeholder="Write a comment"
            value={body}
            onInput={(e) => setBody(value(e))}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
              e.preventDefault();
              post();
            }}
          />
          <button type="button" className="task-send" aria-label="Post comment" title="Post comment (Ctrl or ⌘ + Enter)" disabled={!body.trim()} onClick={post}>
            <ArrowUp size={17} aria-hidden />
          </button>
        </div>
      )}
    </Part>
  );
}

type Read = NonNullable<ReturnType<typeof useTask>['data']>;
const useTask = (space: Space, taskId: string, after?: string) => useRead(space, reads.getTask({ taskId, activityAfter: after }));
/** The log comes a page at a time; the rest of it is read on, and what came before is shown meanwhile. */
function Log({ s, task, after, previous, first, disabled }: { s: TaskSpace; task: Task; after?: string; previous: TaskActivity[]; first: Read; disabled: boolean }) {
  const next = useTask(s.space, task.id, after);
  const entries = [...previous, ...(next.data?.activity ?? [])];
  if (next.data?.hasMoreActivity && next.data.activityCursor)
    return <Log key={next.data.activityCursor} s={s} task={task} after={next.data.activityCursor} previous={entries} first={first} disabled={disabled} />;
  return (
    <>
      <ReadError space={s.space} name="Activity" error={next.error} />
      <Timeline s={s} task={task} entries={entries} created={{ at: first.task.createdAt, by: first.task.createdBy }} disabled={disabled} />
    </>
  );
}

/** What was asked for about this task and not done: a subtask, a comment, a document. The task's own changes say so by the title. */
function Trouble({ s, task }: { s: TaskSpace; task: Task }) {
  const queue = actions(s.space);
  const own = [...s.pending.values()].filter((c) => c.error && c.id !== task.id && (c.create?.parentId ?? c.original?.parentId) === task.id);
  const others = [...queue.pending.values()].filter((c) => c.error && 'taskId' in c.input && c.input.taskId === task.id);
  const row = (c: { id: string; title: string; error?: string; refusal?: number }, again: () => void, discard: () => void) => (
    <div role="alert" className="task-refused" key={c.id}>
      <span className="grow">
        {c.title}: {c.error}
      </span>
      {!c.refusal && (
        <wa-button size="small" onClick={again}>
          Try again
        </wa-button>
      )}
      <wa-button size="small" appearance="plain" onClick={discard}>
        Discard
      </wa-button>
    </div>
  );
  return (
    <>
      {own.map((c) => row(c, () => s.send(c), () => s.discard(c.id)))}
      {others.map((c) => row(c, () => queue.send(c), () => queue.discard(c.id)))}
    </>
  );
}

function Loaded({ s, data }: { s: TaskSpace; data: Read }) {
  // The list has a change the moment it is made, and the newest revision; a finished task is only in its own read.
  const listed = s.rows.find((t) => t.id === data.task.id);
  const read = s.confirmed([data.task], s.space.saveVersion)[0]!;
  const base: Task = listed && listed.revision >= read.revision ? listed : read;
  const task: Task = { ...base, ...s.asked(base.id) };
  const change = s.pending.get(base.id);
  const disabled = !s.writable;
  const save = (patch: Patch) => s.amend(base, patch);
  // One that is on its way has no place of its own yet: it is the last one, where it was added.
  const making = (t: Task) => Number(!!s.pending.get(t.id)?.create);
  const steps = inStepOrder(listed ? s.rows.filter((t) => t.parentId === task.id) : data.steps.map((t) => ({ ...t, ...s.asked(t.id) }))).sort((a, b) => making(a) - making(b));
  const parent = task.parentId ? s.rows.find((t) => t.id === task.parentId) : undefined;
  const shopping = s.lists.some((l) => l.id === task.listId && l.kind === 'shopping');
  const [more, setMore] = useState(false);
  const [confirm, ask] = useState(false);
  const done = task.status === 'completed';
  return (
    <>
      <div className="doc-body task-body">
        {task.parentId && (
          <button type="button" className="task-parent" onClick={() => openTask(s.site.slug, task.parentId!)}>
            ← {parent?.title ?? 'The task it belongs to'}
          </button>
        )}
        <div className="task-head">
          <wa-checkbox checked={done} disabled={disabled} onChange={() => save({ status: done ? 'needs-action' : 'completed' })}>
            <span className="wa-visually-hidden">Complete {task.title}</span>
          </wa-checkbox>
          <Title key={task.id} task={task} disabled={disabled} save={save} />
        </div>
        {change?.error && (
          <div role="alert" className="task-refused">
            <span className="grow">Not saved. {change.error}</span>
            {!change.refusal && (
              <wa-button size="small" onClick={() => s.send(change)}>
                Try again
              </wa-button>
            )}
            <wa-button size="small" appearance="plain" onClick={() => s.discard(change.id)}>
              Discard
            </wa-button>
          </div>
        )}
        <Trouble s={s} task={task} />
        <div className="task-fields">
          <Due key={task.id} task={task} disabled={disabled} save={save} />
          <Options s={s} task={task} disabled={disabled} onChange={save} more={more} />
        </div>
        <button type="button" className="quiet task-more" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? 'Fewer options' : 'More options'}
        </button>
        <Notes key={'notes ' + task.id} task={task} disabled={disabled} save={save} />
        {!task.parentId && !shopping && <Steps key={'steps ' + task.id} s={s} task={task} steps={steps} disabled={disabled} />}
        <Documents key={'docs ' + task.id} s={s} task={task} links={data.links} disabled={disabled} />
        <Log key={'log ' + task.id} s={s} task={task} previous={[]} first={data} disabled={disabled} />
        {!disabled && (
          <div>
            <wa-button size="small" variant="danger" appearance="plain" onClick={() => ask(true)}>
              Delete task
            </wa-button>
          </div>
        )}
      </div>
      {confirm && (
        <Confirm
          title="Delete task?"
          confirm="Delete"
          onClose={() => ask(false)}
          onConfirm={() => {
            run(s, task.title, { method: 'deleteTask', input: { taskId: task.id } });
            closeTask();
          }}
        >
          {task.title} · {s.site.name}
        </Confirm>
      )}
    </>
  );
}

function Shell({ s, target, children }: { s?: TaskSpace; target: TaskTarget; children: ReactNode }) {
  const [width, saveWidth] = usePreviewWidth();
  usePanelKeys(target);
  return (
    <aside className="doc-panel task-panel" aria-label="Task" style={{ [PREVIEW_WIDTH_VAR]: clampPreviewWidth(width) + 'px' } as CSSProperties}>
      <PreviewResizeHandle width={width} onChange={saveWidth} />
      <header className="task-top">
        <h2 ref={focusFirst} tabIndex={-1}>
          Task{s && <small>{s.site.name}</small>}
        </h2>
        <button type="button" className="icon-button" aria-label="Close" title="Close" onClick={closeTask}>
          <X size={20} aria-hidden />
        </button>
      </header>
      {children}
    </aside>
  );
}
function Open({ space, target }: { space: Space; target: TaskTarget }) {
  const s = tasks(space);
  // Beside any page: the task list may not be on screen to keep this one up to date.
  useEffect(() => s.start(), [s]);
  const { data, error, denied, loading } = useTask(space, target.taskId);
  return (
    <Shell s={s} target={target}>
      {data && s.settings ? (
        <Loaded s={s} data={data} />
      ) : (
        <div className="doc-body">
          {loading || (data && s.loading) ? (
            <Loading as="detail">Loading task…</Loading>
          ) : error && !denied && !/not found/i.test(error) ? (
            <ReadError space={space} name="Task" error={error} />
          ) : (
            <p className="doc-message" role="status">
              This task can’t be opened. It may have been deleted, or you may not have access to it.
            </p>
          )}
        </div>
      )}
    </Shell>
  );
}
/** The task beside the page. Mounted only while one is open. */
export default function TaskPanel({ spaces, target }: { spaces: Space[]; target: TaskTarget }) {
  const space = spaces.find((s) => s.site.slug === target.space);
  return space ? (
    <Open key={target.space} space={space} target={target} />
  ) : (
    <Shell target={target}>
      <div className="doc-body">
        <p className="doc-message" role="status">
          This task can’t be opened. It may have been deleted, or you may not have access to it.
        </p>
      </div>
    </Shell>
  );
}
