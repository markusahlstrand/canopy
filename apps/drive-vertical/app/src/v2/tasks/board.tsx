import { useEffect, useRef, useState } from 'react';
import { html } from 'lit';
import '@substrat-run/elements/kanban';
import type { SubKanban } from '@substrat-run/elements/kanban';
import { taskSection } from '@canopy/scope-drive/spec/model';
import type { Task } from '../../api';
import { formatDay } from '../../schedule-dates';
import { BOARD_COLUMNS, boardColumn, recentlyDone } from '../../task-options';
import { openTask } from './open';
import type { TaskSpace } from './model';

export function Board({
  s,
  items,
  day,
}: {
  s: TaskSpace;
  items: Task[];
  day: string;
}) {
  const ref = useRef<SubKanban<Task>>(null);
  const [later, setLater] = useState(false);
  const [older, setOlder] = useState(false);
  const now = Date.now();
  const waiting = items.filter((t) => t.status === 'needs-action' && taskSection(t, day, s.settings) === 'later');
  const old = items.filter((t) => boardColumn(t) === 'completed' && !recentlyDone(t, now));
  useEffect(() => {
    const el = ref.current!;
    el.columns = BOARD_COLUMNS.map((c) => ({ key: c.status, label: c.name }));
    el.keyOf = (t) => t.id;
    el.columnOf = boardColumn;
    el.labelOf = (t) => t.title;
    el.renderCard = (t) =>
      html`<strong>${t.milestone ? '◆ ' : ''}${t.title}</strong
        >${t.due ? html`<br /><small>${formatDay(t.due)}</small>` : ''}`;
    el.canDrag = (t) => s.writable && !s.pending.has(t.id);
    el.move = (m) => s.edit(m.card, { status: m.to as Task['status'] });
  }, [s]);
  useEffect(() => {
    const el = ref.current!;
    const open = (e: Event) => {
      const task = (e as CustomEvent<{ card: Task }>).detail.card;
      if (!s.pending.get(task.id)?.create) openTask(s.site.slug, task.id);
    };
    el.addEventListener('sub-card-open', open);
    return () => el.removeEventListener('sub-card-open', open);
  }, [s]);
  useEffect(() => {
    ref.current!.cards = items
      .filter((t) => (later || !waiting.includes(t)) && (older || !old.includes(t)))
      .map((t) => {
        const change = s.pending.get(t.id);
        return change?.update && !change.error ? { ...t, ...change.update } : t;
      });
  }, [items, later, older, s]);
  return (
    <>
      <div className="tools">
        {!!waiting.length && (
          <wa-button size="small" appearance="plain" onClick={() => setLater(!later)}>
            {later ? 'Hide later tasks' : 'Show later (' + waiting.length + ')'}
          </wa-button>
        )}
        {!!old.length && (
          <wa-button size="small" appearance="plain" onClick={() => setOlder(!older)}>
            {older ? 'Show recent only' : 'Older completed (' + old.length + ')'}
          </wa-button>
        )}
      </div>
      <sub-kanban ref={ref} label={s.site.name + ' tasks'} sortable="false" />
    </>
  );
}
