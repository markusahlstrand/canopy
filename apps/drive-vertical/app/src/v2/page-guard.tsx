import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import '@substrat-run/elements/controls';
import { isMissing, recover, reload, type Found } from '../updated';

type Props = {
  children: ReactNode;
  /** What failed, in the words shown. */
  what?: 'page' | 'document' | 'task' | 'assistant';
  /** May reload by itself for a new version. Off where a reload would lose the person's place. */
  auto?: boolean;
  /** False while kept out of sight: a hidden page reloads nothing. */
  active?: boolean;
  /** An error from drawing is tried again when this changes. */
  resetKey?: string;
  /** Shown while it is found out what happened. */
  waiting?: ReactNode;
  /** Around the message, for a place with a shape of its own. */
  frame?: (message: ReactNode) => ReactNode;
};
type State = { failed: boolean; error?: unknown };

/** Keeps a failure to the part it happened in, so the rest of Canopy stays. */
export class PageGuard extends Component<Props, State> {
  override state: State = { failed: false };
  static getDerivedStateFromError(error: unknown): State {
    return { failed: true, error };
  }
  override componentDidUpdate(before: Props) {
    // Missing code stays missing until a reload, so only the other kind is worth another try.
    if (this.state.failed && before.resetKey !== this.props.resetKey && !isMissing(this.state.error))
      this.setState({ failed: false, error: undefined });
  }
  override render() {
    return this.state.failed ? <Trouble {...this.props} error={this.state.error} /> : this.props.children;
  }
}

const SAID: Record<Found | 'broken', (what: string) => string> = {
  updated: () => 'Canopy has been updated.',
  offline: (what) => `Could not reach Canopy, so this ${what} can’t be opened. Check your connection.`,
  failed: (what) => `This ${what} could not be loaded.`,
  broken: (what) => `Something went wrong in this ${what}.`,
  reloading: () => 'Canopy has been updated.',
};

function Trouble({ error, what = 'page', auto = true, active = true, waiting, frame }: Props & { error: unknown }) {
  const missing = isMissing(error);
  const [found, setFound] = useState<Found>();
  const [trying, setTrying] = useState(false);
  const onScreen = useRef(false);
  useLayoutEffect(() => {
    onScreen.current = active;
    return () => void (onScreen.current = false);
  }, [active]);
  useEffect(() => {
    // Left before the answer came: nothing is settled, so it is asked again on the way back.
    if (missing && active && !found) void recover(auto, () => onScreen.current).then(setFound);
  }, [missing, active]);
  const state = missing ? found : 'broken';
  if (!state || state === 'reloading') return waiting ?? null;
  const message = (
    <div className="row trouble" role="alert">
      <span>{SAID[state](what)}</span>
      <wa-button
        size="small"
        disabled={trying}
        onClick={() => {
          setTrying(true);
          void reload().finally(() => setTrying(false));
        }}
      >
        {state === 'offline' ? 'Try again' : 'Reload'}
      </wa-button>
    </div>
  );
  return frame ? frame(message) : message;
}
