import { timestamp } from '../display';
import type { Conflict } from './save';

/** Both versions are kept whatever is answered; the question is which one people see. */
export function ConflictNotice({ conflict, busy, onMine, onTheirs }: { conflict: Conflict; busy: boolean; onMine: () => void; onTheirs: () => void }) {
  return (
    <div className="edit-conflict" role="alert">
      <p>
        <strong>A newer version was saved while you were writing,</strong> {timestamp(conflict.theirs.created_at)}. Yours is not saved yet. If you save it, the other one stays in History.
      </p>
      <div>
        <wa-button size="small" variant="brand" disabled={busy} onClick={onMine}>
          {busy ? 'Saving…' : 'Save mine as the newest'}
        </wa-button>
        <wa-button size="small" appearance="outlined" disabled={busy} onClick={onTheirs}>
          Discard mine
        </wa-button>
      </div>
    </div>
  );
}
