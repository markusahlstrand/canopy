import { fileLink } from '../../file-links';
import { useState } from 'react';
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
import { useRead, useReads, reads } from '../data';
import { Confirm, ReadError, Loading, Empty } from '../ui';

import { run, Select, value, typeOptions } from './actions';
import type { TaskSpace, Task, Patch } from './model';

export function Options({
  s,
  task,
  onChange,
  disabled,
}: {
  s: TaskSpace;
  task: Task;
  onChange: (patch: Patch) => void;
  disabled: boolean;
}) {
  const people = useRead(s.space, reads.listPeople({ limit: 200 }));
  const projects = useRead(s.space, reads.listProjects({}));
  const stores = useRead(s.space, reads.listStores({}));
  const peopleOptions = assignable(people.data?.people ?? [], s.me);
  const repeat = task.recurrence;
  const show = task.showFrom ? 'from' : task.showBefore === SHOW_ALWAYS ? 'always' : task.showBefore ? 'lead' : '';
  return (
    <div className="editor">
      {[people, projects, stores].map((r, i) => (
        <ReadError key={i} name={['People', 'Projects', 'Stores'][i]!} space={s.space} error={r.error} />
      ))}
      <Select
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
          {task.projectId && (
            <wa-checkbox
              disabled={disabled}
              checked={task.milestone}
              onChange={() => onChange({ milestone: !task.milestone })}
            >
              Milestone
            </wa-checkbox>
          )}
          <Select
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
          </Select>
          {repeat && (
            <wa-input
              disabled={disabled}
              type="number"
              min="1"
              label={'Every (' + REPEATS[repeat.frequency].units + ')'}
              value={String(repeat.interval)}
              onInput={(e) =>
                onChange({ recurrence: { ...repeat, interval: Math.max(1, Math.floor(Number(value(e)))) } })
              }
            />
          )}
        </>
      )}
      <Select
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
      </Select>
      {show === 'from' && (
        <wa-input
          disabled={disabled}
          type="date"
          label="Show from"
          value={task.showFrom ?? ''}
          onInput={(e) => onChange({ showFrom: value(e) || null })}
        />
      )}
      {show === 'lead' && (
        <wa-input
          disabled={disabled}
          type="number"
          min="0"
          label="Days before"
          value={String(leadDays(task.showBefore!) ?? 0)}
          onInput={(e) =>
            onChange({ showBefore: leadOf(Math.min(MAX_SHOW_DAYS_BEFORE, Math.max(0, Math.floor(Number(value(e)))))) })
          }
        />
      )}
      <Select
        disabled={disabled}
        label="Store type"
        selected={task.storeType}
        onPick={(v) => onChange({ storeType: (v || null) as StoreType | null })}
      >
        {typeOptions()}
      </Select>
      <Select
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
      </Select>
    </div>
  );
}
function Entries({ entries, s, task }: { entries: TaskActivity[]; s: TaskSpace; task?: Task }) {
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
              {!task && (s.rows.find((t) => t.id === e.taskId)?.title ?? 'Task') + ' · '}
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
function TaskLog({
  s,
  task,
  after,
  previous = [],
}: {
  s: TaskSpace;
  task: Task;
  after?: string;
  previous?: TaskActivity[];
}) {
  const { data, error, loading } = useRead(s.space, reads.getTask({ taskId: task.id, activityAfter: after }));
  const entries = [...previous, ...(data?.activity ?? [])];
  return (
    <>
      <ReadError space={s.space} name="Task log" error={error} />
      {loading && <Loading as="rows" rows={2}>Loading activity…</Loading>}
      {data?.hasMoreActivity && data.activityCursor ? (
        <TaskLog s={s} task={task} after={data.activityCursor} previous={entries} />
      ) : (
        data && (
          <>
            {data.links.map((link) => (
              <div key={link.id} className="tools">
                {link.readable ? (
                  link.kind === 'file' ? (
                    <a href={fileLink(link.ref, s.site.slug)} target="_blank" rel="noreferrer">
                      {link.title}
                    </a>
                  ) : (
                    link.title
                  )
                ) : (
                  'Document unavailable'
                )}
                {s.writable && (
                  <wa-button
                    size="small"
                    onClick={() =>
                      run(s, 'Unlink document', { method: 'unlinkTask', input: { taskId: task.id, linkId: link.id } })
                    }
                  >
                    Unlink
                  </wa-button>
                )}
              </div>
            ))}
            <Entries s={s} task={task} entries={entries} />
            <small>Created {new Date(data.task.createdAt).toLocaleString()}</small>
          </>
        )
      )}
    </>
  );
}
export function Work({
  s,
  task,
  close,
  body,
  setBody,
}: {
  s: TaskSpace;
  task: Task;
  close: () => void;
  body: string;
  setBody: (body: string) => void;
}) {
  const [term, set] = useState('');
  const [confirm, ask] = useState(false);
  const [search] = useReads(term.trim().length >= 2 ? [s.space] : [], reads.search({ term: term.trim(), limit: 10 }));

  return (
    <>
      {s.writable && (
        <>
          <wa-input label="Link a document" value={term} onInput={(e) => set(value(e))} />
          {search && <ReadError name="Documents" space={s.space} error={search.error} />}
          {search?.data?.hits.map((hit) => (
            <wa-button
              size="small"
              key={hit.id}
              onClick={() => {
                run(s, hit.name, { method: 'linkTask', input: { taskId: task.id, ref: hit.id } });
                set('');
              }}
            >
              Link {hit.name}
            </wa-button>
          ))}
          <wa-textarea label="New note" value={body} onInput={(e) => setBody(value(e))} />
          <wa-button
            disabled={!body.trim()}
            onClick={() => {
              run(s, task.title, { method: 'addTaskNote', input: { taskId: task.id, body } });
              setBody('');
            }}
          >
            Post note
          </wa-button>
        </>
      )}
      <TaskLog s={s} task={task} />
      {s.writable && (
        <wa-button variant="danger" appearance="plain" onClick={() => ask(true)}>
          Delete task
        </wa-button>
      )}
      {confirm && (
        <Confirm
          title="Delete task?"
          confirm="Delete"
          onClose={() => ask(false)}
          onConfirm={() => {
            run(s, task.title, { method: 'deleteTask', input: { taskId: task.id } });
            close();
          }}
        >
          {task.title} · {s.site.name}
        </Confirm>
      )}
    </>
  );
}
