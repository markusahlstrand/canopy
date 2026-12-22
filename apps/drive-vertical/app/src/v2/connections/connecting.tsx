import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import type { Connect } from '../../api';
import type { Connects } from '../../connects';
import { Loading } from '../ui';

/** One step of the set-up. The keyboard follows to its title, so a screen reader hears what is asked now. */
export function Panel({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), [title]);
  return (
    <div className="setup" role="group" aria-labelledby={id}>
      <h3 id={id} tabIndex={-1} ref={heading}>
        {title}
      </h3>
      {children}
    </div>
  );
}

/** What went wrong takes the keyboard too: the button that was pressed is disabled while it works, and loses it. */
export function Problem({ error }: { error: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => ref.current?.focus(), [error]);
  return error ? (
    <p role="alert" tabIndex={-1} ref={ref}>
      {error}
    </p>
  ) : null;
}

export const NewTab = ({ href, brand, children }: { href: string; brand?: boolean; children: ReactNode }) => (
  // No opener on purpose: with one, a page there could close itself, or change this one.
  <a href={href} target="_blank" rel="noopener noreferrer" className={brand ? 'open-form' : undefined}>
    {children} <ExternalLink size={14} aria-hidden />
    <span className="wa-visually-hidden"> (opens a new tab)</span>
  </a>
);

/**
 * A connection under way: where its form is, that the platform is working on it, the code a provider
 * asks for, or why it came to nothing. The credential itself is typed in the platform's form, so this
 * page has nothing to lose or to keep.
 */
export function Connecting({ connect, name, connects, problem, onAgain }: {
  connect: Connect; name: string; connects: Connects; problem: (e: unknown) => string; onAgain?: () => void;
}) {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cancel = (text = 'Cancel') => (
    <wa-button appearance="outlined" size="small" disabled={busy} onClick={() => void connects.cancel(connect)}>
      {text}
    </wa-button>
  );
  if (connect.state === 'form' && connect.formUrl)
    return (
      <Panel title={`Enter the details for ${name}`}>
        <p>
          They go into Substrat’s own form, which checks them and keeps them. Canopy never sees them. When the form says it is connected, close it and
          come back: this page goes on by itself.
        </p>
        <div className="actions">
          <NewTab href={connect.formUrl} brand>
            Open the form
          </NewTab>
          {cancel()}
        </div>
        <p className="hint">The form is open for half an hour.</p>
      </Panel>
    );
  if (connect.state === 'code' && connect.codeUrl)
    return (
      <Panel title={`Confirm the sign-in to ${name}`}>
        <p>{name} wants to know that this is you. Keep this page open, and finish within 15 minutes.</p>
        <form
          autoComplete="off"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !address.trim()) return;
            setBusy(true);
            setError('');
            try {
              await connects.answer(connect, address.trim());
              setAddress('');
            } catch (e) {
              setError(problem(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <ol>
            <li>
              <NewTab href={connect.codeUrl}>Open {name}’s page</NewTab>
            </li>
            <li>{name} emails a code to the address it has for this user. Enter the code there.</li>
            <li>When {name} says to go back to the application, copy the whole address from the top of the browser.</li>
            <li>Come back here and paste it below.</li>
          </ol>
          <wa-input
            type="text"
            label={`Address of ${name}’s last page`}
            placeholder="https://…/mfa/success?…"
            autocomplete="off"
            spellcheck={false}
            value={address}
            disabled={busy}
            onInput={(e: Event) => setAddress((e.currentTarget as HTMLInputElement).value)}
          />
          <Problem error={error} />
          <div className="actions">
            <wa-button variant="brand" size="small" type="submit" disabled={busy || !address.trim()}>
              {busy ? 'Signing in…' : 'Finish signing in'}
            </wa-button>
            {cancel()}
          </div>
        </form>
      </Panel>
    );
  if (connect.state === 'failed')
    return (
      <Panel title={`${name} didn’t connect`}>
        <Problem error={connect.error ?? 'Something went wrong. Try again.'} />
        <div className="actions">
          {onAgain && (
            <wa-button variant="brand" size="small" onClick={onAgain}>
              Try again
            </wa-button>
          )}
          {cancel('Close')}
        </div>
      </Panel>
    );
  return (
    <Panel title={`Connecting ${name}`}>
      <Loading as="rows" rows={1}>{`Checking with ${name}…`}</Loading>
      {connect.error && <p className="hint">Not through yet, and tried again by itself. The last answer: {connect.error}</p>}
      <div className="actions">{cancel()}</div>
    </Panel>
  );
}
