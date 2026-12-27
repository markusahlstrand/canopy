import {
  foldActivity,
  leadDays,
  leadOf,
  SHOW_ALWAYS,
  TASK_FREQUENCIES,
  MAX_SHOW_DAYS_BEFORE,
  type TaskActivity,
  type StoreType,
} from '@canopy/scope-drive/spec/model';
import { activityText, whoOf, assignable, assigneeName, BOARD_COLUMNS } from '../../task-options';
import { REPEATS } from '../../schedule-dates';
import { useRead, reads } from '../data';
import { ReadError, Loading, Empty } from '../ui';

import { run, Select, value, typeOptions } from './actions';
import type { TaskSpace, Task, Patch } from './model';

export function Options({
  s,
  task,
  onChange,
  disabled,
  more,
}: {
  s: TaskSpace;
  task: Task;
  onChange: (patch: Patch) => void;
  disabled: boolean;
  /** Also what few tasks use. What this task does use is shown either way. */
  more: boolean;
}) {
  const people = useRead(s.space, reads.listPeople({ limit: 200 }));
  const projects = useRead(s.space, reads.listProjects({}));
  const stores = useRead(s.space, reads.listStores({}));
  const peopleOptions = assignable(people.data?.people ?? [], s.me);
  const repeat = task.recurrence;
  const show = task.showFrom ? 'from' : task.showBefore === SHOW_ALWAYS ? 'always' : task.showBefore ? 'lead' : '';
  return (
    <>
      {[people, projects, stores].map((r, i) => (
        <ReadError key={i} name={['People', 'Projects', 'Stores'][i]!} space={s.space} error={r.error} />
      ))}
      <Select
        size="small"
        disabled={disabled}
        label="Status"
        selected={task.status}
        none=""
        onPick={(v) => onChange({ status: v as Task['status'] })}
      >
        {[...BOARD_COLUMNS, { status: 'cancelled', name: 'Cancelled' }].map((t) => (
          <wa-option key={t.status} value={t.status}>
            {t.name}
          </wa-option>
        ))}
      </Select>
      <Select
        size="small"
        disabled={disabled}
        label="Assigned to"
        selected={task.assignee}
        onPick={(v) => onChange({ assignee: v || null })}
      >
        {peopleOptions.map((p) => (
          <wa-option key={p.principal} value={p.principal}>
            {assigneeName(p.principal, peopleOptions, s.me)}
          </wa-option>
        ))}
      </Select>
      {!task.parentId && (
        <>
          <Select
        size="small"
            disabled={disabled}
            label="List"
            selected={task.listId}
            onPick={(v) => onChange({ listId: v || null })}
          >
            {s.lists.map((l) => (
              <wa-option value={l.id} key={l.id}>
                {l.name}
              </wa-option>
            ))}
          </Select>
          <Select
        size="small"
            disabled={disabled}
            label="Project"
            selected={task.projectId}
            onPick={(v) => onChange({ projectId: v || null, milestone: !!v && task.milestone })}
          >
            {projects.data?.projects.map((p) => (
              <wa-option key={p.id} value={p.id}>
                {p.name}
              </wa-option>
            ))}
          </Select>
          {task.projectId && (more || task.milestone) && (
            <wa-checkbox
              disabled={disabled}
              checked={task.milestone}
              onChange={() => onChange({ milestone: !task.milestone })}
            >
              Milestone
            </wa-checkbox>
          )}
          {(more || repeat) && <Select
        size="small"
            disabled={disabled}
            label="Repeat"
            selected={repeat?.frequency}
            onPick={(v) =>
              onChange({
                recurrence: v ? { frequency: v as (typeof TASK_FREQUENCIES)[number], interval: 1 } : null,
                ...(v ? { showFrom: null } : {}),
              })
            }
          >
            {TASK_FREQUENCIES.map((f) => (
              <wa-option key={f} value={f}>
                {REPEATS[f].name}
              </wa-option>
            ))}
          </Select>}
          {repeat && (
            <wa-input
          size="small"
              disabled={disabled}
              type="number"
              min="1"
              label={'Every (' + REPEATS[repeat.frequency].units + ')'}
              value={String(repeat.interval)}
              onChange={(e) =>
                onChange({ recurrence: { ...repeat, interval: Math.max(1, Math.floor(Number(value(e)))) } })
              }
            />
          )}
        </>
      )}
      {(more || show) && <Select
        size="small"
        disabled={disabled}
        label="Show before"
        none="Space default"
        selected={show}
        onPick={(v) =>
          onChange({
            showFrom: v === 'from' ? task.due : null,
            showBefore: v === 'always' ? SHOW_ALWAYS : v === 'lead' ? leadOf(1) : null,
          })
        }
      >
        <wa-option value="always">Always</wa-option>
        <wa-option value="lead">Days before</wa-option>
        {!repeat && task.due && <wa-option value="from">From a date</wa-option>}
      </Select>}
      {show === 'from' && (
        <wa-input
          size="small"
          disabled={disabled}
          type="date"
          label="Show from"
          value={task.showFrom ?? ''}
          onChange={(e) => onChange({ showFrom: value(e) || task.due })}
        />
      )}
      {show === 'lead' && (
        <wa-input
          size="small"
          disabled={disabled}
          type="number"
          min="0"
          label="Days before"
          value={String(leadDays(task.showBefore!) ?? 0)}
          onChange={(e) =>
            onChange({ showBefore: leadOf(Math.min(MAX_SHOW_DAYS_BEFORE, Math.max(0, Math.floor(Number(value(e)))))) })
          }
        />
      )}
      {(more || task.storeType) && <Select
        size="small"
        disabled={disabled}
        label="Store type"
        selected={task.storeType}
        onPick={(v) => onChange({ storeType: (v || null) as StoreType | null })}
      >
        {typeOptions()}
      </Select>}
      {(more || task.storeId) && <Select
        size="small"
        disabled={disabled}
        label="Only at"
        selected={task.storeId}
        onPick={(v) => onChange({ storeId: v || null })}
      >
        {stores.data?.stores.map((store) => (
          <wa-option key={store.id} value={store.id}>
            {store.name}
          </wa-option>
        ))}
      </Select>}
    </>
  );
}
function Entries({ entries, s }: { entries: TaskActivity[]; s: TaskSpace }) {
  const people = useRead(s.space, reads.listPeople({ limit: 200 }));
  const names = people.data?.people ?? [];
  const folded = foldActivity(entries);
  const log = [...folded.values()].flatMap((r) => r.log).sort((a, b) => b.at.localeCompare(a.at));
  return (
    <>
      {log.map((e) => (
        <div key={e.id} className="entry row">
          <div className="grow">
            <small>
              {new Date(e.at).toLocaleString()} · {whoOf(e.actor, names, s.me)}
            </small>
            <p>
              {(s.rows.find((t) => t.id === e.taskId)?.title ?? 'Task') + ' · '}
              {activityText(e, names, s.me, s.lists)}
            </p>
            {e.kind === 'note' && e.body && <p className="research">{e.body}</p>}
          </div>
          {e.kind === 'note' && e.actor === s.me && s.writable && (
            <wa-button
              size="small"
              appearance="plain"
              onClick={() =>
                run(s, 'Remove note', { method: 'deleteTaskNote', input: { taskId: e.taskId, noteId: e.id } })
              }
            >
              Remove note
            </wa-button>
          )}
        </div>
      ))}
      {!log.length && <Empty>No activity yet.</Empty>}
    </>
  );
}
export function Log({ s, after, previous = [] }: { s: TaskSpace; after?: string; previous?: TaskActivity[] }) {
  const { data, error, loading } = useRead(s.space, reads.taskActivity({ after }));
  const entries = [...previous, ...(data?.entries ?? [])];
  return (
    <>
      <ReadError space={s.space} name="Activity" error={error} />
      {loading && <Loading as="rows">Loading activity…</Loading>}
      {data?.hasMore && data.cursor ? (
        <Log s={s} after={data.cursor} previous={entries} />
      ) : (
        data && (
          <div className="panel">
            <Entries s={s} entries={entries} />
          </div>
        )
      )}
    </>
  );
}
