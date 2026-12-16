import { useState } from 'react';
import { formOf, inputOf, type EventForm } from '../../calendar-model';
import { addDays, daysBetween } from '@canopy/scope-drive/spec/model';
import { viewerTimeZone } from '../../schedule-dates';
import type { CalendarEvent } from '../../api';
import type { Space } from '../data';
import { SidePanel, Confirm } from '../ui';
import { events, type EventChange } from './model';

export type Draft = {
  space: Space;
  date: string;
  at?: string;
  original?: CalendarEvent;
  failed?: EventChange;
  form?: EventForm;
};
const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
export function Editor({
  draft,
  missing,
  targets,
  onClose,
  remember,
}: {
  remember: (draft: Draft | undefined) => void;
  draft: Draft;
  missing: boolean;
  targets: Space[];
  onClose: () => void;
}) {
  const { date, failed } = draft;
  const [original] = useState(draft.original);
  const space = draft.space;
  const [initial] = useState(() => formOf(original, date, draft.at));
  const form = draft.form ?? failed?.form ?? initial;
  const setForm = (next: EventForm, target = space) =>
    remember(
      original && !failed && JSON.stringify(next) === JSON.stringify(initial)
        ? undefined
        : { ...draft, original, form: next, space: target },
    );
  const [confirm, setConfirm] = useState<'delete' | 'discard'>();
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const input = inputOf(form, original ? { initial, original } : undefined);
  const disabled = missing || !targets.includes(space);
  const submit = (remove = false) => {
    if ((original && events(space).pending.has(original.id)) || disabled || (!remove && typeof input === 'string'))
      return;
    const key = crypto.randomUUID();
    void events(space).send({
      id: original?.id ?? key,
      key,
      title: remove ? original!.title : form.title,
      original,
      ...(remove || typeof input === 'string' ? {} : { input, form }),
    });
    onClose();
  };
  function field(label: string, key: Exclude<keyof EventForm, 'allDay'>, type: 'text' | 'date' | 'time' = 'text') {
    return (
      <wa-input
        label={label}
        type={type}
        readonly={disabled}
        value={form[key]}
        onInput={(e) => {
          const v = value(e);
          const next = { ...form, [key]: v };
          // Chromium emits years like 0002 while typing. The scope's ISO date
          // helpers keep those years intact instead of shifting them into the 1900s.
          if (key === 'startDate' && v.length === 10 && form.startDate.length === 10 && form.endDate.length === 10) {
            next.endDate = addDays(v, daysBetween(form.startDate, form.endDate));
          }
          setForm(next);
        }}
      />
    );
  }
  return (
    <SidePanel
      title={original ? (disabled ? 'Event' : 'Edit event') : 'New event'}
      onClose={() => (dirty ? setConfirm('discard') : onClose())}
    >
      {original ? (
        <strong>Space · {space.site.name}</strong>
      ) : (
        <wa-select
          label="Save to space"
          value={space.site.slug}
          onChange={(e) => {
            const target = targets.find((s) => s.site.slug === value(e));
            if (target) setForm(form, target);
          }}
        >
          {targets.map((s) => (
            <wa-option key={s.site.slug} value={s.site.slug}>
              {s.site.name}
            </wa-option>
          ))}
        </wa-select>
      )}
      {missing && (
        <p role="alert">
          This event is no longer in this calendar view. You can copy your changes or discard the draft.
        </p>
      )}
      <small>
        {original?.timeZone && original.timeZone !== viewerTimeZone()
          ? 'Planned in ' + original.timeZone + '. Shown in your time.'
          : 'Everyone in this space sees this event.'}
      </small>
      {field('Title', 'title')}
      <wa-checkbox
        checked={form.allDay}
        disabled={disabled}
        onChange={() => setForm({ ...form, allDay: !form.allDay })}
      >
        All day
      </wa-checkbox>
      <div className="event-dates">
        {field('Start date', 'startDate', 'date')}
        {!form.allDay && field('Start time', 'startTime', 'time')}
        {field('End date', 'endDate', 'date')}
        {!form.allDay && field('End time', 'endTime', 'time')}
      </div>
      {field('Location', 'location')}
      <wa-textarea
        label="Notes"
        value={form.notes}
        readonly={disabled}
        onInput={(e) => setForm({ ...form, notes: value(e) })}
      />
      {failed && <p role="alert">{failed.error}</p>}
      {dirty && typeof input === 'string' && <p role="alert">{input}</p>}
      {!disabled && (
        <div className="tools">
          <wa-button
            variant="brand"
            disabled={!dirty || typeof input === 'string' || JSON.stringify(form) === JSON.stringify(failed?.form)}
            onClick={() => submit()}
          >
            Save event
          </wa-button>
          {original && (
            <wa-button variant="danger" appearance="plain" onClick={() => setConfirm('delete')}>
              Delete event
            </wa-button>
          )}
        </div>
      )}
      {missing && dirty && (
        <wa-button variant="danger" appearance="plain" onClick={() => setConfirm('discard')}>
          Discard draft
        </wa-button>
      )}
      {confirm && !(disabled && confirm === 'delete') && (
        <Confirm
          title={confirm === 'delete' ? 'Delete event?' : 'Discard changes?'}
          confirm={confirm === 'delete' ? 'Delete' : 'Discard'}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => (confirm === 'delete' ? submit(true) : onClose())}
        >
          {form.title} · {space.site.name}
        </Confirm>
      )}
    </SidePanel>
  );
}
