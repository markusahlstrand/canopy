import { useCallback, useEffect, useRef, useState } from 'react';
import { flowDeliveries, listFlows, runFlow, saveFlow, type FlowList, type FlowView } from '../../api';
import { describeFlow, type Names } from '../../flow-graph-edit';
import type { SectionProps } from '../data';
import { useActive } from '../data';
import { Empty, Loading, PageActions, SectionLink } from '../ui';
import { activityByFlow, canRunNow, mayEdit, noteOf, roleOf, shownFlows, STATE_TEXT, STATE_VARIANT, type Activity } from './model';
import './style.css';

/** How often the page looks again, for what runs finished and proposed in the background. */
const REFRESH_MS = 10_000;
/** Where flows are drawn and edited, until v2 has a canvas. */
const V1 = '/';
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type Data = { list: FlowList; activity: Map<string, Activity> };
const none: Activity = { recent: [], waiting: 0 };

async function read(): Promise<Data> {
  const [list, recent, proposed] = await Promise.all([
    listFlows(),
    flowDeliveries({ limit: 100 }),
    flowDeliveries({ state: 'proposed', limit: 200 }),
  ]);
  return { list, activity: activityByFlow(recent, proposed) };
}

export default function Flows({ visible, filter = 'All' }: SectionProps) {
  const active = useActive();
  const [data, setData] = useState<Data>();
  /** Why the list could not be read, and why a change was refused: the next read clears only the first. */
  const [error, setError] = useState('');
  const [refused, setRefused] = useState('');
  const [notice, setNotice] = useState('');
  /** What is being changed right now, by flow id: it cannot be asked twice. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const next = await read();
      if (ticket.current === mine) {
        setData(next);
        setError('');
      }
    } catch (e) {
      if (ticket.current === mine) setError(reason(e));
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
      ticket.current++;
    };
  }, [active, load]);

  async function change(flow: FlowView, work: () => Promise<unknown>, done: string) {
    if (busy.has(flow.id)) return;
    setBusy((ids) => new Set(ids).add(flow.id));
    setRefused('');
    setNotice('');
    try {
      await work();
      setNotice(done);
    } catch (e) {
      setRefused(flow.name + ' · ' + reason(e));
    } finally {
      setBusy((ids) => {
        const next = new Set(ids);
        next.delete(flow.id);
        return next;
      });
    }
    await load();
  }

  const flows = data ? shownFlows(data.list.flows, filter, visible.map((s) => s.site.slug)) : [];
  const spaceName = (slug: string) =>
    data?.list.spaces.find((s) => s.slug === slug)?.name ?? data?.list.flows.flatMap((f) => f.spaces).find((s) => s.slug === slug)?.name ?? slug;
  const names: Names = { space: spaceName, category: (id) => id, folder: () => undefined };

  return (
    <section className="flows-page" aria-label="Flows">
      <PageActions>
        <wa-button size="small" variant="brand" href={V1}>
          New flow in v1
        </wa-button>
      </PageActions>
      <p className="muted">
        Rules that act on documents as they arrive. A flow can watch several spaces and copy into others, and acts as the person who saved it.
        Drawing and editing a flow is still in v1: open Flows in its sidebar.
      </p>
      {error && (
        <p role="alert" className="problem">
          {error}{' '}
          <wa-button appearance="outlined" size="small" onClick={() => void load()}>
            Refresh
          </wa-button>
        </p>
      )}
      {refused && (
        <p role="alert" className="problem">
          {refused}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!data ? (
        !error && <Loading as="rows" rows={3}>Loading flows…</Loading>
      ) : !flows.length ? (
        <div className="panel">
          <Empty>
            {data.list.flows.length
              ? 'No flow touches the spaces shown.'
              : data.list.spaces.length
                ? 'No flows yet. Start one in v1.'
                : 'Flows act on spaces you own. You don’t own one yet.'}
          </Empty>
        </div>
      ) : (
        <ul className="flow-list">
          {flows.map((flow) => (
            <FlowCard
              key={flow.id}
              flow={flow}
              editable={mayEdit(flow, data.list.spaces)}
              busy={busy.has(flow.id)}
              activity={data.activity.get(flow.id) ?? none}
              names={names}
              spaceName={spaceName}
              onToggle={(enabled) =>
                change(flow, () => saveFlow({ id: flow.id, name: flow.name, enabled, graph: flow.graph }), flow.name + (enabled ? ' is on.' : ' is off.'))
              }
              onRun={() => change(flow, () => runFlow(flow.id), flow.name + ' is looking at the documents already there.')}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function FlowCard({
  flow,
  editable,
  busy,
  activity,
  names,
  spaceName,
  onToggle,
  onRun,
}: {
  flow: FlowView;
  editable: boolean;
  busy: boolean;
  activity: Activity;
  names: Names;
  spaceName: (slug: string) => string;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
}) {
  const { recent, waiting } = activity;
  return (
    <li className="flow" data-flow={flow.id}>
      <div className="flow-head">
        <div className="grow">
          <h2>{flow.name}</h2>
          <p className="muted">{describeFlow(flow.graph, names)}</p>
        </div>
        <wa-switch
          checked={flow.enabled}
          disabled={!editable || busy}
          onChange={(e: Event) => onToggle((e.currentTarget as HTMLInputElement).checked)}
        >
          {flow.name} <span className="wa-visually-hidden">is </span>
          {flow.enabled ? 'on' : 'off'}
        </wa-switch>
      </div>
      <ul className="chips" aria-label={'Spaces ' + flow.name + ' uses'}>
        {flow.spaces.map((s) => (
          <li key={s.slug}>
            {spaceName(s.slug)} <small>· {roleOf(s)}</small>
          </li>
        ))}
      </ul>
      {flow.pausedReason ? (
        <p role="alert" className="problem">
          {flow.pausedReason} Save the flow again in v1 to start it.
        </p>
      ) : (
        !!flow.failures && (
          <p className="problem">
            Failed {flow.failures} {flow.failures === 1 ? 'time' : 'times'} lately.
          </p>
        )
      )}
      {!editable && <p className="muted">Only someone who owns every space this flow touches can change it.</p>}
      <div className="tools flow-tools">
        <wa-button size="small" variant="brand" disabled={!editable || busy || !canRunNow(flow)} onClick={onRun}>
          Run now
        </wa-button>
        <SectionLink href={'/v2/inbox?flow=' + encodeURIComponent(flow.id)}>
          {waiting ? waiting + (waiting === 1 ? ' approval' : ' approvals') + ' waiting for you' : 'Approvals in Inbox'}
        </SectionLink>
        {editable && <a href={V1}>Edit in v1</a>}
      </div>
      {!canRunNow(flow) && (
        <small className="muted">
          {flow.enabled ? 'A flow on a schedule runs on its own.' : 'Switch it on to run it over documents already there.'}
        </small>
      )}
      <h3>Recent runs</h3>
      {recent.length ? (
        <ul className="runs">
          {recent.map((d) => (
            <li key={d.space + ':' + d.fileId + ':' + d.versionId} className="row">
              <div className="grow">
                <div>{d.fileName ?? 'A file'}</div>
                <small>
                  {spaceName(d.space)} · {when(d.updatedAt)}
                  {noteOf(d) && ' · ' + noteOf(d)}
                </small>
              </div>
              <wa-badge variant={STATE_VARIANT[d.state]}>{STATE_TEXT[d.state]}</wa-badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing yet.</p>
      )}
    </li>
  );
}
