import { useState } from 'react';
import { CircleCheck } from 'lucide-react';
import { decideDeliveries, type DeliveryView } from '../../api';
import { APPROVAL_CHUNK, APPROVALS_LIMIT, decisionOf, keyOf } from '../../flow-decisions';
import { Confirm } from '../ui';
import { useLeaveWarning } from '../unsaved';
import type { TaskSpace } from '../tasks/model';

export function Approvals({
  rows,
  ready,
  refresh,
  limited,
}: {
  rows: DeliveryView[];
  ready: TaskSpace[];
  refresh: () => void;
  limited: boolean;
}) {
  const [confirm, setConfirm] = useState<DeliveryView[]>();
  const [done, setDone] = useState(new Set<string>());
  const [reasons, setReasons] = useState(new Map<string, string>());
  const [progress, setProgress] = useState('');
  const [summary, setSummary] = useState('');
  useLeaveWarning(!!progress);
  const waiting = rows.filter((d) => !done.has(keyOf(d)));
  async function approve(selected: DeliveryView[]) {
    if (progress) return;
    setConfirm(undefined);
    setSummary('');
    let total = 0;
    const results = new Map(reasons);
    const successful = new Set(done);
    for (let i = 0; i < selected.length; i += APPROVAL_CHUNK) {
      const part = selected.slice(i, i + APPROVAL_CHUNK);
      setProgress('Approving ' + (i + 1) + ' of ' + selected.length + '…');
      try {
        const reply = await decideDeliveries(part.map((d) => decisionOf(d, 'approve')));
        part.forEach((d, n) => {
          const answer = reply[n];
          if (answer?.ok) {
            successful.add(keyOf(d));
            total++;
            results.delete(keyOf(d));
          } else results.set(keyOf(d), answer?.error || 'No decision returned.');
        });
      } catch (error) {
        for (const d of part)
          results.set(keyOf(d), error instanceof Error ? error.message : 'Could not confirm approval.');
        break;
      }
    }
    setReasons(results);
    setDone(successful);
    setProgress('');
    setSummary('Approved ' + total + ' of ' + selected.length + '.');
    refresh();
  }
  const space = (d: DeliveryView) => ready.find((s) => s.site.slug === d.space)?.site.name;
  return (
    <>
      {progress || summary ? <p role="status">{progress || summary}</p> : null}
      {!!waiting.length && (
        <>
          <h2>
            <CircleCheck size={18} />
            <span className="grow">Waiting for you</span>
            <wa-button size="small" variant="brand" disabled={!!progress} onClick={() => setConfirm(waiting)}>
              Approve all ({waiting.length})
            </wa-button>
          </h2>
          {limited && <small>Showing up to {APPROVALS_LIMIT} proposals. Only the items shown will be approved.</small>}
          <div className="panel">
            {waiting.map((d) => (
              <div className="row" key={keyOf(d)}>
                <div className="grow">
                  {d.fileName} · {d.flowName}
                  <br />
                  <small>
                    {space(d)}
                    {d.filedIn?.length ? ' → ' + d.filedIn.join(', ') : ''}
                  </small>
                  {reasons.has(keyOf(d)) && <p role="alert">{reasons.get(keyOf(d))}</p>}
                </div>
                <wa-button disabled={!!progress} size="small" appearance="outlined" onClick={() => void approve([d])}>
                  Approve
                </wa-button>
              </div>
            ))}
          </div>
        </>
      )}
      {confirm && (
        <Confirm
          title={'Approve ' + confirm.length + ' proposals?'}
          confirm="Approve all"
          onClose={() => setConfirm(undefined)}
          onConfirm={() => void approve(confirm)}
        >
          <p>These flows will run for the following documents.</p>
          <ul>
            {confirm.map((d) => (
              <li key={keyOf(d)}>
                {space(d)} · {d.fileName} · {d.flowName}
              </li>
            ))}
          </ul>
        </Confirm>
      )}
    </>
  );
}
