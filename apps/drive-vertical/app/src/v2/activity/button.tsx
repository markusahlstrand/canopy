import { Activity, LoaderCircle } from 'lucide-react';

export type Summary = { working: number; failed: number };

const said = ({ working, failed }: Summary) =>
  [working ? `${working} in progress` : '', failed ? `${failed} failed` : ''].filter(Boolean).join(', ');

/** Shows whether anything is going on, and opens the list. Spins while work is under way and flags a failure. */
export function ActivityButton({ summary, onOpen, compact, slot }: { summary: Summary; onOpen: () => void; compact?: boolean; slot?: string }) {
  const { working, failed } = summary;
  const state = said(summary);
  const label = state ? `Activity: ${state}` : 'Activity';
  return (
    <button
      type="button"
      slot={slot}
      className={'activity-button' + (compact ? ' compact' : ' row quiet')}
      aria-label={label}
      aria-haspopup="dialog"
      title={label}
      data-working={working ? '' : undefined}
      data-failed={failed ? '' : undefined}
      onClick={onOpen}
    >
      <span className="glyph" aria-hidden>
        {working ? <LoaderCircle size={compact ? 20 : 19} className="spin" /> : <Activity size={compact ? 20 : 19} />}
        {failed > 0 && <span className="dot" />}
      </span>
      {!compact && <span className="label">Activity</span>}
      {!compact && working > 0 && <span className="count">{working > 99 ? '99+' : working}</span>}
    </button>
  );
}
