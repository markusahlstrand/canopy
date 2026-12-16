import { navigate } from '../route';
import { useEffect, useState } from 'react';
import { Clock, CircleCheck } from 'lucide-react';
import { addDays, formatTime, touches } from '../../schedule-dates';
import { flowDeliveries, type DeliveryView } from '../../api';
import { useReads, reads, useActive, type SectionProps } from '../data';
import { ReadError, SpaceLabel, Empty } from '../ui';
import TaskSection from '../tasks';
import type { TaskSpace } from '../tasks/model';
import './style.css';

// #460 is stacked separately. Keep the existing read-only view in builds without Inbox.
const Decisions = import.meta.glob<{ Decisions: React.ComponentType<Pick<SectionProps, 'visible'>> }>(
  '../inbox/decisions.tsx',
  { eager: true },
)['../inbox/decisions.tsx']?.Decisions;

export default function MyDay(props: SectionProps) {
  return <TaskSection {...props} agenda={(ready) => <Agenda {...props} ready={ready} />} />;
}
function Agenda({ visible, day, ready }: SectionProps & { ready: TaskSpace[] }) {
  const active = useActive();
  const agenda = useReads(visible, reads.calendar({ from: addDays(day, -1), to: addDays(day, 2) }));
  const loading = agenda.some((r) => r.loading);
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
  const waiting = approvals?.filter((d) => ready.some((s) => s.site.slug === d.space));
  const events = agenda
    .flatMap(({ space: s, data }) => (data?.events ?? []).filter((e) => touches(e, day)).map((e) => ({ e, s })))
    .sort((a, b) => Number(b.e.allDay) - Number(a.e.allDay) || Date.parse(a.e.start) - Date.parse(b.e.start));
  return (
    <>
      {agenda.map((r) => (
        <ReadError key={r.space.site.slug} space={r.space} name="Agenda" error={r.error} />
      ))}
      <h2>
        <Clock size={18} />
        Agenda
      </h2>
      <div className="panel">
        {events.map(({ s, e }) => (
          <button
            key={s.site.slug + ':' + e.id}
            className="row agenda-event"
            onClick={() =>
              navigate('/v2/calendar/day/' + day + '?' + new URLSearchParams({ space: s.site.slug, event: e.id }))
            }
          >
            <time>{e.allDay ? 'All day' : formatTime(e.start)}</time>
            <span className="grow">
              {e.title}
              {e.location && <small> · {e.location}</small>}
            </span>
            <SpaceLabel space={s} />
          </button>
        ))}
        {!events.length && <Empty>{loading ? 'Loading…' : 'No events to show today.'}</Empty>}
      </div>
      {Decisions && <Decisions visible={ready.map((s) => s.space)} />}
      {!!waiting?.length && (
        <>
          <h2>
            <CircleCheck size={18} />
            Waiting for you
          </h2>
          <div className="panel">
            {waiting.map((d) => (
              <div className="row" key={[d.space, d.flowId, d.fileId, d.versionId].join(':')}>
                <div className="grow">
                  {d.fileName} · {d.flowName}
                </div>
                <small>{ready.find((s) => s.site.slug === d.space)?.site.name}</small>
                <a href="/">Review in v1</a>
              </div>
            ))}
          </div>
        </>
      )}
      {failed && <p>Could not load approvals.</p>}
    </>
  );
}
