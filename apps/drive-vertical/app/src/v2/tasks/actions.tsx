import { useContext, useState, type ReactNode } from 'react';
import {
  distinctLabels,
  labelKey,
  MAX_LABELS,
  MAX_LABEL_LENGTH,
  MAX_SHOW_DAYS_BEFORE,
  projectDatesProblem,
  STORE_TYPES,
  STORE_TYPE_NAMES,
  type StoreType,
} from '@canopy/scope-drive/spec/model';
import type { DriveClient } from '../api.generated';
import { AllSpaces, Queue, reads, useReads, type Change, type Space } from '../data';
import { Confirm, PageActions, SidePanel, WriteStatus } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { STATUS_NAMES } from '../../task-options';
import { labelsUsed } from './labels';
import type { TaskSpace } from './model';
import type { Project, Store, TaskList } from '../../api';

type Operation =
  | 'createEvent'
  | 'createTaskList'
  | 'updateTaskList'
  | 'deleteTaskList'
  | 'createProject'
  | 'updateProject'
  | 'deleteProject'
  | 'createStore'
  | 'updateStore'
  | 'deleteStore'
  | 'addTaskNote'
  | 'deleteTaskNote'
  | 'linkTask'
  | 'unlinkTask'
  | 'deleteTask'
  | 'reorderSteps'
  | 'snoozeSuggestion'
  | 'updateTaskSettings';
type Action = { [K in Operation]: { method: K; input: Parameters<DriveClient[K]>[0] } }[Operation];
type Pending = Change & Action & { form?: Form };
export function actions(space: Space) {
  return space.queue(
    'tasks.actions',
    () =>
      new Queue<Pending>(space, async (api, c) => {
        // The discriminated union checks each method/input pair before queuing.
        const call = api[c.method] as (input: Action['input']) => Promise<unknown>;
        await call(c.input);
      }),
  );
}
export function run(s: TaskSpace, title: string, action: Action, form?: Form) {
  if (!s.writable) return;
  const key = crypto.randomUUID();
  void actions(s.space).send({ ...action, key, id: key, title, form });
  return key;
}
export const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
export function Select({
  label,
  selected,
  onPick,
  children,
  none = 'None',
  disabled,
  size,
}: {
  label: string;
  size?: 'small';
  selected?: string | null;
  onPick: (v: string) => void;
  children: ReactNode;
  none?: string;
  disabled?: boolean;
}) {
  return (
    <wa-select
      size={size}
      label={label}
      disabled={disabled}
      value={selected || '__none'}
      onChange={(e) => onPick(value(e) === '__none' ? '' : value(e))}
    >
      {none && <wa-option value="__none">{none}</wa-option>}
      {children}
    </wa-select>
  );
}
export const typeOptions = () =>
  STORE_TYPES.map((type) => (
    <wa-option key={type} value={type}>
      {STORE_TYPE_NAMES[type].en}
    </wa-option>
  ));

type Source =
  | { kind: 'list'; row?: TaskList; shopping?: boolean }
  | { kind: 'project'; row?: Project }
  | { kind: 'store'; row?: Store };
type Form = {
  source: Source;
  name: string;
  shopping: boolean;
  types: StoreType[];
  description: string;
  status: Project['status'];
  start: string;
  target: string;
  emoji: string;
  notes: string;
  color: string;
  labels: string[];
  /** Written but not added yet. Saving adds it. */
  label: string;
};
function initial(source: Source): Form {
  const p = source.kind === 'project' ? source.row : undefined;
  return {
    source,
    name: source.row?.name ?? '',
    shopping: source.kind === 'list' && (source.shopping || source.row?.kind === 'shopping'),
    types: source.kind === 'store' ? (source.row?.types ?? []) : [],
    description: p?.description ?? '',
    status: p?.status ?? 'planned',
    start: p?.startDate ?? '',
    target: p?.targetDate ?? '',
    emoji: p?.emoji ?? '',
    notes: p?.notes ?? '',
    color: p?.color ?? '',
    labels: p?.labels ?? [],
    label: '',
  };
}
/** The labels the form would save: those added and what is still in the field, where a comma separates. */
const labelsIn = (f: Form) => distinctLabels([...f.labels, ...f.label.split(',')]);
function operation(f: Form, remove: boolean): Action {
  const { source, types, shopping, status, description, notes } = f;
  const name = f.name.trim();
  const row = source.row;
  if (source.kind === 'list') {
    const kind = shopping ? 'shopping' : 'tasks';
    if (!row) return { method: 'createTaskList', input: { name, kind } };
    return remove
      ? { method: 'deleteTaskList', input: { listId: row.id } }
      : { method: 'updateTaskList', input: { listId: row.id, revision: row.revision, name, kind } };
  }
  if (source.kind === 'store') {
    if (!row) return { method: 'createStore', input: { name, types } };
    return remove
      ? { method: 'deleteStore', input: { storeId: row.id } }
      : { method: 'updateStore', input: { storeId: row.id, revision: row.revision, name, types } };
  }
  const project = {
    name,
    status,
    description,
    startDate: f.start || null,
    targetDate: f.target || null,
    emoji: f.emoji || null,
    color: f.color || null,
    labels: labelsIn(f),
  };
  if (!row) return { method: 'createProject', input: project };
  return remove
    ? { method: 'deleteProject', input: { projectId: row.id } }
    : { method: 'updateProject', input: { projectId: row.id, revision: row.revision, ...project, notes } };
}
export function Manage({ s, source }: { s: TaskSpace; source: Source }) {
  const [form, setForm] = useState<Form>();
  if (!s.writable) return null;
  return (
    <>
      <wa-button size="small" appearance="outlined" onClick={() => setForm(initial(source))}>
        {source.row ? 'Edit' : 'New'} {source.kind}
      </wa-button>
      {form && <RecordForm s={s} initialForm={form} close={() => setForm(undefined)} />}
    </>
  );
}
/** Where this person last started a project. Another person signed in here does not inherit it. */
const LAST = 'canopy.v2.new-project';
function lastUsed(spaces: TaskSpace[]) {
  try {
    const last = JSON.parse(localStorage.getItem(LAST) ?? 'null') as { slug?: string; viewer?: string } | null;
    return spaces.find((s) => s.site.slug === last?.slug && s.space.viewer === last.viewer);
  } catch {
    return undefined;
  }
}
/** One button for every space shown: the form asks which of them the project goes in. */
export function NewProject({ spaces }: { spaces: TaskSpace[] }) {
  const [form, setForm] = useState<Form>();
  const writable = spaces.filter((s) => s.writable);
  return (
    <>
      {!!writable.length && (
        <PageActions>
          <wa-button variant="brand" onClick={() => setForm(initial({ kind: 'project' }))}>
            New project
          </wa-button>
        </PageActions>
      )}
      {form && <RecordForm spaces={spaces} initialForm={form} close={() => setForm(undefined)} />}
    </>
  );
}
export function ActionStatus({ s }: { s: TaskSpace }) {
  const [editing, setEditing] = useState<Pending>();
  const queue = actions(s.space);
  return (
    <>
      <WriteStatus
        queue={queue}
        disabled={!s.writable}
        edit={(c) =>
          c.form || c.method === 'createEvent' || c.method === 'addTaskNote' ? (
            <wa-button disabled={!s.writable} onClick={() => setEditing(c)}>
              Edit
            </wa-button>
          ) : null
        }
      />
      {editing?.form && (
        <RecordForm s={s} initialForm={editing.form} close={() => setEditing(undefined)} rejected={editing} />
      )}
      {editing?.method === 'createEvent' && <CorrectEvent s={s} item={editing} close={() => setEditing(undefined)} />}
      {editing?.method === 'addTaskNote' && <CorrectNote s={s} item={editing} close={() => setEditing(undefined)} />}
    </>
  );
}
function CorrectNote({
  s,
  item,
  close,
}: {
  s: TaskSpace;
  item: Pending & { method: 'addTaskNote' };
  close: () => void;
}) {
  const [body, setBody] = useState(item.input.body);
  return (
    <SidePanel title="Correct note" onClose={close}>
      <p>{item.error}</p>
      <wa-textarea label="Note" value={body} onInput={(e) => setBody(value(e))} />
      <wa-button
        disabled={!s.writable || !body.trim() || body === item.input.body}
        onClick={() => {
          actions(s.space).discard(item.id);
          run(s, body, { method: 'addTaskNote', input: { ...item.input, body } });
          close();
        }}
      >
        Save correction
      </wa-button>
    </SidePanel>
  );
}
function RecordForm({
  s: given,
  spaces = [],
  initialForm,
  close,
  rejected,
}: {
  /** The space it is saved in. Without one the form asks, among the `spaces` this person may write in. */
  s?: TaskSpace;
  spaces?: TaskSpace[];
  initialForm: Form;
  close: () => void;
  rejected?: Pending;
}) {
  const [f, set] = useState(initialForm);
  const [confirm, ask] = useState<'delete' | 'discard'>();
  const [slug, choose] = useState<string>();
  const writable = spaces.filter((s) => s.writable);
  // With one space there is nothing to ask, once every space has said whether it can be written to.
  const only = writable.length === 1 && !spaces.some((s) => s.loading) ? writable[0] : undefined;
  const s = given ?? (slug ? writable.find((s) => s.site.slug === slug) : (lastUsed(writable) ?? only));
  const dirty = JSON.stringify(f) !== JSON.stringify(initialForm);
  useLeaveWarning(dirty);
  const { kind, row } = f.source;
  const save = (remove = false) => {
    if (!s?.writable) return;
    if (!given)
      try {
        localStorage.setItem(LAST, JSON.stringify({ slug: s.site.slug, viewer: s.space.viewer }));
      } catch {}
    if (rejected) actions(s.space).discard(rejected.id);
    run(s, f.name, operation(f, remove), remove ? undefined : f);
    close();
  };
  const labels = labelsIn(f);
  const tooMany = labels.length > MAX_LABELS || labels.some((l) => l.length > MAX_LABEL_LENGTH);
  const dates = projectDatesProblem(f.start || null, f.target || null);
  return (
    <SidePanel title={(row ? 'Edit ' : 'New ') + kind} onClose={() => (dirty ? ask('discard') : close())}>
      {given || only ? (
        <strong>{s?.site.name}</strong>
      ) : (
        <wa-select
          label="Space"
          placeholder="Choose space"
          value={s?.site.slug ?? ''}
          onChange={(e) => choose(value(e))}
        >
          {writable.map(({ site }) => (
            <wa-option key={site.slug} value={site.slug}>
              {site.name}
            </wa-option>
          ))}
        </wa-select>
      )}
      {rejected && <p role="alert">{rejected.error}</p>}
      <wa-input label="Name" value={f.name} onInput={(e) => set({ ...f, name: value(e) })} />
      {kind === 'list' && (
        <wa-checkbox checked={f.shopping} onChange={() => set({ ...f, shopping: !f.shopping })}>
          Shopping list
        </wa-checkbox>
      )}
      {kind === 'project' && (
        <>
          <wa-input label="Emoji" value={f.emoji} onInput={(e) => set({ ...f, emoji: value(e) })} />
          <wa-input label="Project colour (#RRGGBB)" value={f.color} onInput={(e) => set({ ...f, color: value(e) })} />
          <wa-textarea
            label="Description"
            value={f.description}
            onInput={(e) => set({ ...f, description: value(e) })}
          />
          <LabelField f={f} set={set} />
          {tooMany && (
            <p role="alert">
              Use at most {MAX_LABELS} labels, each at most {MAX_LABEL_LENGTH} characters.
            </p>
          )}
          <Select
            label="Project status"
            none=""
            selected={f.status}
            onPick={(status) => set({ ...f, status: status as Project['status'] })}
          >
            {Object.entries(STATUS_NAMES).map(([v, n]) => (
              <wa-option key={v} value={v}>
                {n}
              </wa-option>
            ))}
          </Select>
          <wa-input label="Start date" type="date" value={f.start} onInput={(e) => set({ ...f, start: value(e) })} />
          <wa-input label="Target date" type="date" value={f.target} onInput={(e) => set({ ...f, target: value(e) })} />
          {dates && <p role="alert">{dates}</p>}
          {row && (
            <wa-textarea label="Research notes" value={f.notes} onInput={(e) => set({ ...f, notes: value(e) })} />
          )}
        </>
      )}
      {kind === 'store' && (
        <>
          <strong>What does this store sell?</strong>
          {STORE_TYPES.map((t) => (
            <wa-checkbox
              key={t}
              checked={f.types.includes(t)}
              onChange={() =>
                set({ ...f, types: f.types.includes(t) ? f.types.filter((x) => x !== t) : [...f.types, t] })
              }
            >
              {STORE_TYPE_NAMES[t].en}
            </wa-checkbox>
          ))}
        </>
      )}
      <div className="tools">
        <wa-button
          variant="brand"
          disabled={!dirty || !s?.writable || !!dates || tooMany || !f.name.trim() || (kind === 'store' && !f.types.length)}
          onClick={() => save()}
        >
          Save {kind}
        </wa-button>
        {row && (
          <wa-button variant="danger" appearance="plain" onClick={() => ask('delete')}>
            Delete {kind}
          </wa-button>
        )}
      </div>
      {confirm && (
        <Confirm
          title={confirm === 'delete' ? 'Delete ' + kind + '?' : 'Discard changes?'}
          confirm={confirm === 'delete' ? 'Delete' : 'Discard'}
          onClose={() => ask(undefined)}
          onConfirm={() => (confirm === 'delete' ? save(true) : close())}
        >
          {s && s.site.name + ' · '}
          {f.name}
        </Confirm>
      )}
    </SidePanel>
  );
}

/** A project's labels, with the ones projects in any space already carry to pick from. */
function LabelField({ f, set }: { f: Form; set: (f: Form) => void }) {
  // Looked up while the form is open. A space that cannot answer only leaves its suggestions out.
  const used = labelsUsed(
    useReads(useContext(AllSpaces), reads.listProjects({})).flatMap((r) => r.data?.projects ?? []),
  );
  const typed = labelKey(f.label);
  const on = new Set(f.labels.map(labelKey));
  const offered = used.filter((l) => !on.has(l.key) && l.key !== typed && l.key.includes(typed)).slice(0, 8);
  const add = () => f.label.trim() && set({ ...f, labels: labelsIn(f), label: '' });
  return (
    <div className="label-field">
      <wa-input
        label="Labels"
        hint="Free words that gather projects, in every space. Press Enter after each."
        value={f.label}
        onInput={(e) => set({ ...f, label: value(e) })}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          add();
        }}
      />
      {!!f.labels.length && (
        <div className="labels" role="group" aria-label="Labels on this project">
          {f.labels.map((l) => (
            <button
              key={l}
              type="button"
              className="label on"
              aria-label={'Remove label ' + l}
              onClick={() => set({ ...f, labels: f.labels.filter((x) => x !== l) })}
            >
              <span>{l}</span> <span aria-hidden>×</span>
            </button>
          ))}
        </div>
      )}
      {!!offered.length && (
        <div className="labels" role="group" aria-label="Labels in use">
          {offered.map((l) => (
            <button
              key={l.key}
              type="button"
              className="label"
              aria-label={'Add label ' + l.name}
              onClick={() => set({ ...f, labels: distinctLabels([...f.labels, l.name]), label: '' })}
            >
              <span aria-hidden>+</span> <span>{l.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Defaults({ s }: { s: TaskSpace }) {
  const initial = String(s.settings!.showDaysBefore);
  const [days, setDays] = useState(initial);
  const invalid = !days || !Number.isInteger(Number(days)) || Number(days) < 0 || Number(days) > MAX_SHOW_DAYS_BEFORE;
  return (
    <details>
      <summary>When tasks appear</summary>
      <p>Default for everyone in {s.site.name}. Tasks with their own show date keep it.</p>
      <div className="tools">
        <wa-input
          label="Days before due"
          type="number"
          min="0"
          value={days}
          disabled={!s.writable}
          onInput={(e) => setDays(value(e))}
        />
        <wa-button
          disabled={days === initial || invalid || !s.writable}
          onClick={() =>
            run(s, 'Show before', { method: 'updateTaskSettings', input: { showDaysBefore: Number(days) } })
          }
        >
          Save default
        </wa-button>
      </div>
      {invalid && <p role="alert">Use a whole number between 0 and {MAX_SHOW_DAYS_BEFORE}.</p>}
    </details>
  );
}

function CorrectEvent({
  s,
  item,
  close,
}: {
  s: TaskSpace;
  item: Pending & { method: 'createEvent' };
  close: () => void;
}) {
  const [title, setTitle] = useState(item.input.title);
  return (
    <SidePanel title="Correct calendar event" onClose={close}>
      <strong>{s.site.name}</strong>
      <p>{item.error}</p>
      <wa-input label="Event title" value={title} onInput={(e) => setTitle(value(e))} />
      <wa-button
        disabled={!s.writable || !title.trim() || title.trim() === item.input.title}
        onClick={() => {
          actions(s.space).discard(item.id);
          run(s, title, { method: 'createEvent', input: { ...item.input, title: title.trim() } });
          close();
        }}
      >
        Save correction
      </wa-button>
    </SidePanel>
  );
}
