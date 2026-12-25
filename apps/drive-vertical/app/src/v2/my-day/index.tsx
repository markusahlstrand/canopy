import { navigate } from '../route';
import { useEffect, useRef, useState } from 'react';
import { CircleCheck, Sunrise, ChevronRight } from 'lucide-react';
import { addDays, formatLongDay, formatTime, localDateOf, touches } from '../../schedule-dates';
import { flowDeliveries, type DeliveryView } from '../../api';
import { useReads, useSources, reads, useActive, type SectionProps, type Space } from '../data';
import { Empty, Pending, ReadError, SectionLink } from '../ui';
import { accent } from '../space-color';
import TaskSection from '../tasks';
import type { TaskSpace } from '../tasks/model';
import { paintLandscape } from './landscape';
import { useRelevance, Waiting, WorthKnowing } from '../inbox/relevance';
import './style.css';

// #460 is stacked separately. Keep the existing read-only view in builds without Inbox.
const Decisions = import.meta.glob<{ Decisions: React.ComponentType<Pick<SectionProps, 'visible'>> }>(
  '../inbox/decisions.tsx',
  { eager: true },
)['../inbox/decisions.tsx']?.Decisions;

type Agenda = ReturnType<typeof useAgenda>;
function useAgenda(visible: Space[], day: string) {
  // For the sign beside Connections; asked together with the day, so it costs no request of its own.
  useSources(visible);
  const rows = useReads(visible, reads.calendar({ from: addDays(day, -1), to: addDays(day, 2) }));
  const events = rows
    .flatMap(({ space: s, data }) => (data?.events ?? []).filter((e) => touches(e, day)).map((e) => ({ e, s })))
    .sort((a, b) => Number(b.e.allDay) - Number(a.e.allDay) || Date.parse(a.e.start) - Date.parse(b.e.start));
  return { rows, events, loading: rows.some((r) => r.loading), failed: rows.some((r) => r.error) };
}

export default function MyDay(props: SectionProps) {
  const agenda = useAgenda(props.visible, props.day);
  const relevance = useRelevance();
  return (
    <>
      <Masthead day={props.day} name={props.name} agenda={agenda} />
      <div className="wrap">
        <TaskSection
          {...props}
          agenda={(spaces) => ({
            main: (
              <>
                <Waiting of={relevance} />
                <ForYou spaces={spaces} />
              </>
            ),
            after: <WorthKnowing of={relevance} />,
            side: <AgendaList day={props.day} agenda={agenda} />,
          })}
        />
      </div>
    </>
  );
}

function greeting(hour: number) {
  return hour < 5 ? 'Good evening' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
}
function summary({ events, loading, failed }: Agenda, day: string) {
  if (loading && !events.length) return '\u00a0';
  if (!events.length) return failed ? 'Your calendar is unavailable right now.' : 'Nothing in your calendar today.';
  const count = events.length === 1 ? 'One event today' : events.length + ' events today';
  if (events.every(({ e }) => e.allDay)) return count + ', all day.';
  // An overnight event that began yesterday is still today's, but it is not today's first start.
  const first = events.find(({ e }) => !e.allDay && localDateOf(new Date(e.start)) === day);
  return first ? count + '. First at ' + formatTime(first.e.start) + '.' : count + '.';
}

function Masthead({ day, name, agenda }: { day: string; name?: string; agenda: Agenda }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let width = 0;
    const observer = new ResizeObserver(() => {
      if (el.offsetWidth && el.offsetWidth !== width) {
        width = el.offsetWidth;
        paintLandscape(el);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const first = name?.trim().split(/\s+/)[0];
  return (
    <header className="masthead">
      <canvas ref={canvas} aria-hidden="true" />
      <div className="wrap">
        <p className="date">
          <Sunrise size={21} aria-hidden />
          {formatLongDay(day)}
        </p>
        <h1>
          <span className="wa-visually-hidden">My Day: </span>
          {greeting(new Date().getHours())}
          {first ? ', ' + first : ''}
        </h1>
        <p className="summary">{summary(agenda, day)}</p>
      </div>
    </header>
  );
}

function AgendaList({ day, agenda }: { day: string; agenda: Agenda }) {
  const { rows, events, loading, failed } = agenda;
  return (
    <section className="agenda" aria-labelledby="agenda-title">
      {rows.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Agenda" error={r.error} />
      ))}
      <h2 id="agenda-title">Today</h2>
      {events.map(({ s, e }) => (
        <button
          key={s.site.slug + ':' + e.id}
          className="agenda-event"
          style={accent(s.site.slug) as React.CSSProperties}
          onClick={() =>
            navigate('/calendar/day/' + day + '?' + new URLSearchParams({ space: s.site.slug, event: e.id }))
          }
        >
          <time>
            {e.allDay ? 'All day' : formatTime(e.start)}
            {!e.allDay && <small>{formatTime(e.end)}</small>}
          </time>
          <span className="what">
            {e.title}
            <small>{[e.location, s.site.name].filter(Boolean).join(' · ')}</small>
          </span>
        </button>
      ))}
      <Pending of={rows} empty={!events.length} as="agenda" rows={3}>
        Loading your agenda…
      </Pending>
      {!events.length && !loading && !failed && <Empty>No events to show today.</Empty>}
      <a
        className="more-link"
        href={'/calendar/day/' + day}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          navigate(e.currentTarget.href);
        }}
      >
        Open calendar
        <ChevronRight size={16} aria-hidden />
      </a>
    </section>
  );
}

function ForYou({ spaces }: { spaces: TaskSpace[] }) {
  const active = useActive();
  const [approvals, setApprovals] = useState<DeliveryView[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!active || Decisions) return;
    let ticket = 0;
    function refresh() {
      if (document.hidden) return;
      const request = ++ticket;
      flowDeliveries({ state: 'proposed' }).then(
        (rows) => {
          if (ticket === request) {
            setApprovals(rows);
            setFailed(false);
          }
        },
        () => {
          if (ticket === request) {
            setApprovals(undefined);
            setFailed(true);
          }
        },
      );
    }
    refresh();
    const timer = setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      ticket++;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active]);
  const waiting = approvals?.filter((d) => spaces.some((s) => s.site.slug === d.space));
  return (
    <>
      {Decisions && <Decisions visible={spaces.map((s) => s.space)} />}
      {!!waiting?.length && (
        <>
          <h2>
            <CircleCheck size={20} aria-hidden />
            Waiting for you
          </h2>
          <div className="panel">
            {waiting.map((d) => (
              <div className="row" key={[d.space, d.flowId, d.fileId, d.versionId].join(':')}>
                <div className="grow">
                  {d.fileName} · {d.flowName}
                </div>
                <small>{spaces.find((s) => s.site.slug === d.space)?.site.name}</small>
                <SectionLink href={'/inbox?flow=' + encodeURIComponent(d.flowId)}>Review</SectionLink>
              </div>
            ))}
          </div>
        </>
      )}
      {failed && <p>Could not load approvals.</p>}
    </>
  );
}
