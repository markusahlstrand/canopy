import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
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
import { placeInDay, firstHour, HOUR_PX } from '../../calendar-model';
import { useRoute, navigate } from '../route';
import { reads, useReads, useActive, type SectionProps, type Space } from '../data';
import { ReadError, WriteStatus, Empty, Loading } from '../ui';
import { calendarDate, shift, events, overlay, modes, daysIn, type Mode } from './model';
import { Editor, type Draft } from './editor';
import './style.css';

const go = (mode: Mode, date: string) => navigate('/v2/calendar/' + mode + '/' + date);
const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0') + ':00');
const labels = weekdayNames();
function Quarter({ spaces, start, today }: { spaces: Space[]; start: string; today: string }) {
  const rows = useReads(spaces, reads.calendar({ from: start, to: addMonths(start, 3) }));
  const items = rows.flatMap((r) => (r.data ? overlay(r.space, r.data.events) : []));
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
            {rows.some((r) => r.loading) && <Loading />}
          </section>
        );
      })}
    </>
  );
}
export default function Calendar({ visible, day: today }: SectionProps) {
  const { path, query } = useRoute();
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
  const items = rows
    .flatMap(({ space, data }) => (data ? overlay(space, data.events).map((e) => ({ ...e, space })) : []))
    .sort((a, b) => a.start.localeCompare(b.start));
  const tasks = rows.flatMap(({ space, data }) => (data?.tasks ?? []).map((t) => ({ ...t, space })));
  const [draft, setDraft] = useState<Draft>();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active && scroller.current)
      scroller.current.scrollTop = Math.max(0, firstHour(days, new Date()) * HOUR_PX - 12);
  }, [day, mode, active]);
  const slug = query.get('space'),
    id = query.get('event');
  const match = rows.find((r) => r.space.site.slug === slug);
  const original = match?.data?.events.find((e) => e.id === id);
  const linked = match && original ? { space: match.space, original, date: day } : undefined;
  const editing = draft ?? linked;
  const close = () => {
    setDraft(undefined);
    if (id) navigate('/v2/calendar/' + mode + '/' + day, true);
  };
  const create = (date: string, at?: string) => {
    if (targets[0]) setDraft({ date, at, space: targets[0] });
  };
  function eventButton(e: (typeof items)[number], style?: React.CSSProperties) {
    const { space } = e;
    const source = rows.find((r) => r.space === space)?.data?.events.find((row) => row.id === e.id);
    return (
      <button
        key={space.site.slug + ':' + e.id}
        className="event"
        style={style}
        title={e.title + ' · ' + space.site.name + (e.location ? ' · ' + e.location : '')}
        disabled={!source || events(space).pending.has(e.id)}
        onClick={() => setDraft({ date: day, space, original: source })}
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
  const timeGrid = mode === 'day' || mode === 'week';
  return (
    <>
      <div className="tools calendar-toolbar">
        <div className="tools">
          {modes.map((m) => (
            <wa-button
              size="small"
              key={m}
              variant={mode === m ? 'brand' : 'neutral'}
              appearance={mode === m ? 'filled' : 'outlined'}
              aria-pressed={mode === m ? 'true' : 'false'}
              onClick={() => go(m, day)}
            >
              {m[0]!.toUpperCase() + m.slice(1)}
            </wa-button>
          ))}
        </div>
        {mode !== 'year' && (
          <wa-button variant="brand" size="small" disabled={!targets.length} onClick={() => create(day)}>
            <Plus slot="start" size={15} />
            New event
          </wa-button>
        )}
      </div>
      <div className="tools range">
        <div className="tools">
          <wa-button size="small" appearance="plain" onClick={() => go(mode, shift(day, mode, -1))}>
            <ChevronLeft size={17} />
            <span className="wa-visually-hidden">Previous {mode}</span>
          </wa-button>
          <strong>{heading}</strong>
          <wa-button size="small" appearance="plain" onClick={() => go(mode, shift(day, mode, 1))}>
            <ChevronRight size={17} />
            <span className="wa-visually-hidden">Next {mode}</span>
          </wa-button>
        </div>
        <wa-button size="small" appearance="outlined" onClick={() => go(mode, today)}>
          Today
        </wa-button>
      </div>
      <div className="tools calendars">
        {visible.map(({ site: s }) => (
          <wa-checkbox
            key={s.slug}
            checked={!hidden.includes(s.slug)}
            onChange={() => setHidden((h) => (h.includes(s.slug) ? h.filter((x) => x !== s.slug) : [...h, s.slug]))}
          >
            {s.name}
          </wa-checkbox>
        ))}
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
                      setDraft({ space, date: day, original: c.original, failed: c });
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
      {loading && <Loading />}
      {id && !loading && !linked && <Empty>Event unavailable in this view.</Empty>}
      {editing && rows.some((r) => r.space === editing.space && r.data) && (
        <Editor
          key={editing.space.site.slug + ':' + editing.original?.id}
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
            <div className={'panel calendar-grid ' + mode}>
              {mode === 'month' ? (
                <>
                  {labels.map((label) => (
                    <small key={label}>{label}</small>
                  ))}
                  {days.map((date) => {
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
                  <div className="columns hours" ref={scroller}>
                    <div>
                      {hours.map((hour) => (
                        <small key={hour}>{hour}</small>
                      ))}
                    </div>
                    {days.map((date) => (
                      <div className="column" key={date}>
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
                  if (!list.length && !timeGrid) return null;
                  return (
                    <section key={date}>
                      <button aria-current={today === date ? 'date' : undefined} onClick={() => go('day', date)}>
                        {formatLongDay(date)}
                      </button>
                      {list.length ? list : <Empty>No entries</Empty>}
                    </section>
                  );
                })}
              {!loading && !timeGrid && !days.some((d) => monthOf(d) === monthOf(day) && entries(d).length > 0) && (
                <Empty>No entries this month.</Empty>
              )}
            </div>
          </>
        ))}
    </>
  );
}
