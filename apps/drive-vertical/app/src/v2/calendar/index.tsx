import { useEffect, useRef, useState } from 'react';
import { CalendarArrowDown, ChevronLeft, ChevronRight, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  addDays,
  addMonths,
  monthGrid,
  monthOf,
  dateAt,
  formatTime,
  formatLongDay,
  formatDays,
  formatMonth,
  touches,
  weekdayNames,
} from '../../schedule-dates';
import { formOf, inputOf, placeInDay, firstHour, HOUR_PX } from '../../calendar-model';
import { accent } from '../space-color';
import { useRoute, navigate } from '../route';
import { reads, useReads, useActive, type SectionProps, type Space } from '../data';
import { useMenuAt } from '../menu';
import type { CalendarEvent } from '../../api';
import { Confirm, PageActions, ReadError, WriteStatus, Empty, Loading, Pending } from '../ui';
import { calendarDate, shift, events, confirmed, overlay, modes, daysIn, type Mode } from './model';
import { useLeaveWarning } from '../unsaved';
import { Editor, type Draft } from './editor';
import './style.css';

const go = (mode: Mode, date: string) => navigate('/v2/calendar/' + mode + '/' + date);
const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00');
const labels = weekdayNames();
function Quarter({ spaces, start, today }: { spaces: Space[]; start: string; today: string }) {
  const rows = useReads(spaces, reads.calendar({ from: start, to: addMonths(start, 3) }));
  const items = rows.flatMap((r) => (r.data ? overlay(r) : []));
  const dues = new Set(rows.flatMap((r) => r.data?.tasks.map((t) => t.due) ?? []));
  return (
    <>
      {rows.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name={formatMonth(start)} error={r.error} />
      ))}
      {[0, 1, 2].map((n) => {
        const month = addMonths(start, n);
        return (
          <section className="panel mini" key={month}>
            <button onClick={() => go('month', month)}>{formatMonth(month)}</button>
            <div>
              {labels.map((label) => (
                <small key={label}>{label[0]}</small>
              ))}
              {monthGrid(month).map((day) => {
                if (monthOf(day) !== month) return <span key={day} />;
                const busy = dues.has(day) || items.some((e) => touches(e, day));
                return (
                  <button
                    key={day}
                    aria-label={formatLongDay(day) + (busy ? ', has entries' : '')}
                    aria-current={day === today ? 'date' : undefined}
                    className={busy ? 'marked' : ''}
                    onClick={() => go('day', day)}
                  >
                    {Number(day.slice(-2))}
                  </button>
                );
              })}
            </div>
            {rows.some((r) => r.loading) && <Loading>Loading year…</Loading>}
          </section>
        );
      })}
    </>
  );
}
export default function Calendar({ visible, day: today }: SectionProps) {
  const { path, query, href } = useRoute();
  const active = useActive();
  const mode = modes.find((m) => m === path[0]) ?? (matchMedia('(max-width:48rem)').matches ? 'day' : 'week');
  const day = calendarDate(path[1], today);
  const days = daysIn(day, mode);
  const [hidden, setHidden] = useState<string[]>([]);
  const spaces = visible.filter((s) => !hidden.includes(s.site.slug));
  const rows = useReads(
    mode === 'year' ? [] : spaces,
    reads.calendar({ from: days[0]!, to: addDays(days.at(-1)!, 1) }),
  );
  const targets = rows.filter((r) => r.data?.canWrite).map((r) => r.space);
  const sources = new Map(rows.map((r) => [r.space, new Map(confirmed(r).map((e) => [e.id, e]))]));
  const items = rows
    .flatMap((r) => overlay(r).map((e) => ({ ...e, space: r.space })))
    .sort((a, b) => a.start.localeCompare(b.start));
  const tasks = rows.flatMap(({ space, data }) => (data?.tasks ?? []).map((t) => ({ ...t, space })));
  const [selection, setSelection] = useState<{ route: string; key: string; draft: Draft }>();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active && scroller.current)
      scroller.current.scrollTop = Math.max(0, firstHour(days, new Date()) * HOUR_PX - 12);
  }, [day, mode, active]);
  const slug = query.get('space'),
    id = query.get('event');
  const match = rows.find((r) => r.space.site.slug === slug);
  const pending = !!(id && match && events(match.space).pending.has(id));
  const original = match && !pending ? confirmed(match).find((e) => e.id === id) : undefined;
  useEffect(() => {
    if (pending && active) navigate('/v2/calendar/' + mode + '/' + day, true);
  }, [pending, active, mode, day]);
  // A grid selection belongs to its route. Explicit event links own the
  // selection even while loading, but do not replace other unsaved forms.
  const linked = match && original ? { space: match.space, original, date: day } : undefined;
  const local = !id && selection?.route === href ? selection : undefined;
  const [forms, setForms] = useState(new Map<string, Draft>());
  const formKey = local?.key ?? JSON.stringify([slug, id]);
  const selected = id ? linked : local?.draft;
  // Retain the form even when a refresh no longer contains its event.
  // The readable-space guard below still applies to recovery.
  const editing = forms.get(formKey) ?? selected;
  const missing = !!editing?.original && !sources.get(editing.space)?.has(editing.original.id);
  const remember = (value?: Draft, key = formKey) =>
    setForms((old) => {
      const next = new Map(old);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    });
  useLeaveWarning(forms.size > 0);
  const base = '/v2/calendar/' + mode + '/' + day;
  // New, in the frame: the form opens once it is known where an event may go.
  const asked = query.has('new');
  const answered = !rows.some((r) => r.loading);
  useEffect(() => {
    if (!asked || !active || !answered) return;
    if (targets.length) create(day);
    else navigate(base, true);
  }, [asked, active, answered]);
  const close = () => {
    remember();
    setSelection(undefined);
    if (id) navigate(base, true);
  };
  function open(
    draft: Draft,
    key = draft.original ? JSON.stringify([draft.space.site.slug, draft.original.id]) : crypto.randomUUID(),
  ) {
    if (draft.failed) remember(draft, key);
    // Only forms owns the edited fields, including when resuming a saved draft.
    setSelection({ route: id || asked ? base : href, key, draft: { ...draft, form: undefined } });
    if (id || asked) navigate(base, true);
  }
  const create = (date: string, at?: string) => {
    if (targets[0]) open({ date, at, space: targets[0] });
  };
  const [removing, remove] = useState<{ space: Space; event: CalendarEvent }>();
  const menu = useMenuAt<{ space: Space; event: CalendarEvent }>(({ space, event }) => {
    const off = !targets.includes(space);
    return {
      label: 'Actions for ' + event.title,
      about: event.title,
      items: [
        { value: 'open', label: 'Open', icon: <Pencil size={16} aria-hidden /> },
        { value: 'next', label: 'Move to the next day', icon: <CalendarArrowDown size={16} aria-hidden />, disabled: off },
        { value: 'copy', label: 'Duplicate', icon: <Copy size={16} aria-hidden />, disabled: off },
        { value: 'delete', label: 'Delete', icon: <Trash2 size={16} aria-hidden />, disabled: off, danger: true, divided: true },
      ],
      onSelect(value) {
        const form = formOf(event, day);
        if (value === 'open') open({ date: day, space, original: event });
        else if (value === 'delete') remove({ space, event });
        else if (value === 'copy') {
          // A new event with the same words, to be looked at before it is saved.
          const draft = { date: form.startDate, space, form };
          const key = crypto.randomUUID();
          open(draft, key);
          remember(draft, key);
        } else {
          const later = { ...form, startDate: addDays(form.startDate, 1), endDate: addDays(form.endDate, 1) };
          const input = inputOf(later, { initial: form, original: event });
          if (typeof input === 'string') open({ date: day, space, original: event });
          else void events(space).send({ id: event.id, key: crypto.randomUUID(), title: event.title, original: event, input, form: later });
        }
      },
    };
  });
  function eventButton(e: (typeof items)[number], style?: React.CSSProperties) {
    const { space } = e;
    const source = sources.get(space)?.get(e.id);
    return (
      <button
        key={space.site.slug + ':' + e.id}
        className="event"
        style={{ ...accent(space.site.slug), ...style }}
        title={e.title + ' · ' + space.site.name + (e.location ? ' · ' + e.location : '')}
        disabled={!source || events(space).pending.has(e.id)}
        onClick={() => open({ date: day, space, original: source })}
        onContextMenu={(event) => source && menu.open(event, { space, event: source }, event.currentTarget)}
      >
        <small>
          {e.allDay ? 'All day' : formatTime(e.start) + '–' + formatTime(e.end)} · {space.site.name}
        </small>
        <strong>{e.title}</strong>
        {e.location && <small>{e.location}</small>}
      </button>
    );
  }
  function entries(date: string, allDayOnly = false) {
    return [
      ...items.filter((e) => (!allDayOnly || e.allDay) && touches(e, date)).map((e) => eventButton(e)),
      ...tasks
        .filter((t) => t.due === date)
        .map((t) => (
          <div className="due" key={'task:' + t.space.site.slug + ':' + t.id}>
            <small>Due · {t.space.site.name}</small>
            {t.title}
          </div>
        )),
    ];
  }
  const heading =
    mode === 'year'
      ? day.slice(0, 4)
      : mode === 'month'
        ? formatMonth(day)
        : mode === 'day'
          ? formatLongDay(day)
          : formatDays(days[0]!, days[6]!);
  const loading = rows.some((r) => r.loading);
  // Nothing has come yet: the days are drawn, with shapes where events go.
  const bare = loading && !items.length && !tasks.length;
  const timeGrid = mode === 'day' || mode === 'week';
  return (
    <>
      {menu.drawn}
      {removing && (
        <Confirm
          title="Delete event?"
          confirm="Delete"
          onClose={() => remove(undefined)}
          onConfirm={() => {
            const { space, event } = removing;
            void events(space).send({ id: event.id, key: crypto.randomUUID(), title: event.title, original: event });
            remove(undefined);
          }}
        >
          {removing.event.title} · {removing.space.site.name}
        </Confirm>
      )}
      <PageActions>
        {mode !== 'year' && (
          <wa-button variant="brand" disabled={!targets.length} onClick={() => create(day)}>
            <Plus slot="start" size={16} />
            New event
          </wa-button>
        )}
      </PageActions>
      <div className="tools calendar-toolbar">
        <div className="tabs" role="group" aria-label="Calendar view">
          {modes.map((m) => (
            <wa-button
              size="small"
              key={m}
              variant={mode === m ? 'brand' : 'neutral'}
              appearance={mode === m ? 'filled' : 'plain'}
              aria-pressed={mode === m ? 'true' : 'false'}
              onClick={() => go(m, day)}
            >
              {m[0]!.toUpperCase() + m.slice(1)}
            </wa-button>
          ))}
        </div>
      </div>
      <div className="tools range">
        <h2>{heading}</h2>
        <div className="tools">
          <wa-button size="small" appearance="plain" variant="brand" onClick={() => go(mode, today)}>
            Today
          </wa-button>
          <wa-button size="small" appearance="plain" onClick={() => go(mode, shift(day, mode, -1))}>
            <ChevronLeft size={17} />
            <span className="wa-visually-hidden">Previous {mode}</span>
          </wa-button>
          <wa-button size="small" appearance="plain" onClick={() => go(mode, shift(day, mode, 1))}>
            <ChevronRight size={17} />
            <span className="wa-visually-hidden">Next {mode}</span>
          </wa-button>
        </div>
      </div>
      <div className="tools calendars">
        {visible.map(({ site: s }) => (
          <wa-checkbox
            key={s.slug}
            title={s.name}
            style={accent(s.slug)}
            checked={!hidden.includes(s.slug)}
            onChange={() => setHidden((h) => (h.includes(s.slug) ? h.filter((x) => x !== s.slug) : [...h, s.slug]))}
          >
            <span>{s.name}</span>
          </wa-checkbox>
        ))}
        <Pending of={rows} empty={bare} as="said">
          Loading calendar…
        </Pending>
      </div>
      {!spaces.length && <Empty>{visible.length ? 'Select a calendar to show.' : 'No spaces in this view.'}</Empty>}
      {rows.map(({ space, data, error }) => (
        <div key={space.site.slug}>
          <ReadError space={space} name="Calendar" error={error} />
          {data && (
            <WriteStatus
              queue={events(space)}
              disabled={!data.canWrite}
              edit={(c) =>
                c.form && (
                  <wa-button
                    disabled={!data.canWrite}
                    onClick={() => {
                      open({ space, date: day, original: c.original, failed: c });
                      events(space).discard(c.id);
                    }}
                  >
                    Edit
                  </wa-button>
                )
              }
            />
          )}
        </div>
      ))}
      {[...forms].map(
        ([key, draft]) =>
          key !== formKey &&
          rows.some((r) => r.space === draft.space && r.data) &&
          (!draft.original ||
            (!sources.get(draft.space)?.has(draft.original.id) &&
              !events(draft.space).pending.has(draft.original.id))) && (
            <wa-button key={key} size="small" appearance="outlined" onClick={() => open(draft, key)}>
              Resume draft · {draft.space.site.name} · {draft.form?.title || draft.failed?.title || draft.date}
            </wa-button>
          ),
      )}
      {id && !loading && !pending && !editing && <Empty>Event unavailable in this view.</Empty>}
      {editing &&
        !(editing.original && events(editing.space).pending.has(editing.original.id)) &&
        rows.some((r) => r.space === editing.space && r.data) && (
          <Editor
            key={formKey}
            missing={missing}
            remember={remember}
            draft={editing}
            targets={targets}
            onClose={close}
          />
        )}
      {spaces.length > 0 &&
        (mode === 'year' ? (
          <div className="year-grid">
            {[0, 3, 6, 9].map((n) => (
              <Quarter key={n} spaces={spaces} today={today} start={addMonths(day.slice(0, 4) + '-01-01', n)} />
            ))}
          </div>
        ) : (
          <>
            <div className={'panel calendar-grid ' + mode} ref={timeGrid ? scroller : undefined}>
              {mode === 'month' ? (
                <>
                  {labels.map((label) => (
                    <small key={label}>{label}</small>
                  ))}
                  {days.map((date, i) => {
                    const list = entries(date);
                    return (
                      <div key={date} className={monthOf(date) === monthOf(day) ? 'cell' : 'cell outside'}>
                        <button
                          aria-current={date === today ? 'date' : undefined}
                          aria-label={formatLongDay(date)}
                          onClick={() => go('day', date)}
                        >
                          {Number(date.slice(-2))}
                        </button>
                        {bare && i % 5 === 2 && <Loading quiet as="bar" />}
                        {list.slice(0, 3)}
                        {list.length > 3 && <button onClick={() => go('day', date)}>+{list.length - 3} more</button>}
                      </div>
                    );
                  })}
                </>
              ) : (
                <>
                  <div className="columns">
                    <span />
                    {days.map((date) => (
                      <div key={date} className="cell">
                        <button aria-current={date === today ? 'date' : undefined} onClick={() => go('day', date)}>
                          {labels[(dateAt(date).getDay() + 6) % 7]} {Number(date.slice(-2))}
                        </button>
                        {entries(date, true)}
                      </div>
                    ))}
                  </div>
                  <div className="columns hours">
                    <div>
                      {hours.map((hour) => (
                        <small key={hour}>{hour}</small>
                      ))}
                    </div>
                    {days.map((date, i) => (
                      <div className="column" key={date}>
                        {bare && (
                          <div className="ghost" style={{ top: (firstHour(days, new Date()) + 1 + ((i * 2) % 5)) * HOUR_PX }}>
                            <Loading quiet as="fill" />
                          </div>
                        )}
                        {hours.map((hour) => (
                          <button
                            key={hour}
                            disabled={!targets.length}
                            onClick={() => create(date, hour)}
                            aria-label={'New event ' + formatLongDay(date) + ' ' + hour}
                          />
                        ))}
                        {placeInDay(items, date).map(({ event, top, bottom, column, columns }) =>
                          eventButton(event, {
                            top: (top / 60) * HOUR_PX,
                            height: ((bottom - top) / 60) * HOUR_PX,
                            left: (column / columns) * 100 + '%',
                            width: 100 / columns + '%',
                          }),
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
            <div className="compact">
              {days
                .filter((date) => timeGrid || monthOf(date) === monthOf(day))
                .map((date) => {
                  const list = entries(date);
                  if (!list.length && mode !== 'day') return null;
                  return (
                    <section key={date}>
                      <button aria-current={today === date ? 'date' : undefined} onClick={() => go('day', date)}>
                        {formatLongDay(date)}
                      </button>
                      {list.length ? list : bare ? <Loading quiet as="agenda" /> : !loading && <Empty>No entries</Empty>}
                    </section>
                  );
                })}
              {bare && mode !== 'day' && <Loading quiet as="agenda" rows={5} />}
              {!loading && mode === 'week' && !days.some((d) => entries(d).length) && (
                <Empty>No entries this week.</Empty>
              )}
              {!loading && !timeGrid && !days.some((d) => monthOf(d) === monthOf(day) && entries(d).length > 0) && (
                <Empty>No entries this month.</Empty>
              )}
            </div>
          </>
        ))}
    </>
  );
}
