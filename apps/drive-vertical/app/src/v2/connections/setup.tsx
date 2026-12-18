import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { ApiError, connectSource, isSourceMfa, type SourceMfa } from '../../api';
import { emptyLogin, emptyQontoLogin, loginPayload, loginReady, qontoLoginReady } from '../../source-login';
import { spaceSourceLink } from '../../space-navigation';
import { ApiError as ReadRefused } from '../api.generated';
import type { Space } from '../data';
import { Confirm } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { placeOf, replacing, type SourceRead, type Target, type Warning } from './change';

/** What went wrong, for the person who can do something about it. */
export function problem(error: unknown): string {
  // The reads before a change go through the generated client, which has an error class of its own.
  if (!(error instanceof ApiError || error instanceof ReadRefused)) return 'Could not reach Canopy. Try again.';
  if (error.status === 401) return 'You are signed out of Canopy. Sign in again in another tab, then try again here.';
  if (error.status === 403) return 'Only someone who manages this space can change where its files come from.';
  return error.message || 'Something went wrong. Try again.';
}

type Provider = 'canopy.a3doc' | 'canopy.qonto';
/** `again` signs in to what is connected; `change` may lead to another folder or account. */
export type Purpose = { kind: 'connect' } | { kind: 'again' | 'change'; provider: Provider };

/** Connect a space, or change what it is connected to. Everything typed lives here only, and goes when this closes. */
export function Setup({ space, read, purpose, onDone, onClose }: { space: Space; read?: SourceRead; purpose: Purpose; onDone: (said: string) => void; onClose: () => void }) {
  const [chosen, choose] = useState<Provider | null>(purpose.kind === 'connect' ? null : purpose.provider);
  const props = { space, read, purpose, onDone, onClose };
  if (chosen === 'canopy.a3doc') return <A3doc {...props} />;
  if (chosen === 'canopy.qonto') return <Qonto {...props} />;
  return (
    <Panel title={`Where do the files in ${space.site.name} come from?`}>
      <div className="choices">
        <div>
          <p>
            <strong>a3doc</strong>
            <small>The documents your gestoría keeps for you. New files here can go back to a3doc.</small>
          </p>
          <wa-button appearance="outlined" size="small" onClick={() => choose('canopy.a3doc')}>
            Connect a3doc
          </wa-button>
        </div>
        <div>
          <p>
            <strong>Qonto</strong>
            <small>Transactions, receipts, invoices and statements from your business account.</small>
          </p>
          <wa-button appearance="outlined" size="small" onClick={() => choose('canopy.qonto')}>
            Connect Qonto
          </wa-button>
        </div>
        <div>
          <p>
            <strong>S3 storage</strong>
            <small>Files on a NAS or in a bucket. For now, this is set up in Canopy v1.</small>
          </p>
          <a href={spaceSourceLink(space.site.slug)} target="_blank" rel="noopener">
            Connect in v1 <ExternalLink size={14} aria-hidden />
            <span className="wa-visually-hidden"> ({space.site.name}, opens a new tab)</span>
          </a>
        </div>
      </div>
      <div className="actions">
        <wa-button appearance="outlined" size="small" onClick={onClose}>
          Cancel
        </wa-button>
      </div>
    </Panel>
  );
}

/** One step of the set-up. The keyboard follows to its title, so a screen reader hears what is asked now. */
function Panel({ title, children }: { title: string; children: ReactNode }) {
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

type FormProps = Parameters<typeof Setup>[0];
type Sent = Parameters<typeof connectSource>[0];
type Asked = { warning: Warning; place: string; go: () => void };

/** Sends a login, asking first if it would take the space somewhere else than where it is now. */
function useConnect({ space, onDone }: FormProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asked, setAsked] = useState<Asked | null>(null);
  const agreed = useRef('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  async function send(login: Sent, to: Target, wantsCode?: (mfa: SourceMfa['mfa']) => void, failed?: () => void) {
    setBusy(true);
    setError('');
    try {
      // Read again: someone else may have changed it since this page did, also while a3doc's code was on its way.
      const now = await space.client().getSource();
      if (!alive.current) return;
      const warning = replacing(space.site.name, now, to);
      const place = JSON.stringify([placeOf(now), to]);
      if (warning && agreed.current !== place) {
        setAsked({ warning, place, go: () => void send(login, to, wantsCode, failed) });
        return;
      }
      const result = await connectSource(login, space.site.slug);
      if (isSourceMfa(result)) {
        if (alive.current) wantsCode?.(result.mfa);
        return;
      }
      space.saved();
      if (alive.current) onDone(now.source && !warning ? 'Signed in. Anything new arrives with the next sync.' : 'Connected. The first files arrive in a moment.');
    } catch (e) {
      if (alive.current) {
        setError(problem(e));
        failed?.();
      }
    } finally {
      if (alive.current) setBusy(false);
      // Also when it went wrong: a replacement that failed may have left the space without its source.
      space.refresh();
    }
  }
  const confirm = asked && (
    <Warn
      warning={asked.warning}
      onClose={() => setAsked(null)}
      onConfirm={() => {
        agreed.current = asked.place;
        setAsked(null);
        asked.go();
      }}
    />
  );
  return { busy, error, send, confirm };
}

export function Warn({ warning, onConfirm, onClose }: { warning: Warning; onConfirm: () => void; onClose: () => void }) {
  return (
    <Confirm title={warning.title} confirm={warning.confirm} onConfirm={onConfirm} onClose={onClose}>
      <ul className="consequences">
        {warning.lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </Confirm>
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

const typed = (e: Event) => (e.currentTarget as HTMLInputElement).value;
/** A form whose fields never get a name, so that nothing typed can end up in an address. */
function Form({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) {
  return (
    <form
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

const whileConnected = (name: string) => `While it is connected, files and folders in ${name} can’t be renamed, moved or deleted in Canopy.`;

function A3doc(props: FormProps) {
  const { space, read, purpose, onClose } = props;
  const { busy, error, send, confirm } = useConnect(props);
  const source = purpose.kind === 'connect' ? null : read?.source;
  // What it was opened with: the live read underneath may change while someone types.
  const [start] = useState(() => (source ? { ...emptyLogin, companyCode: source.account, user: source.user ?? '', folder: source.folder } : emptyLogin));
  const [login, setLogin] = useState(start);
  const [mfa, setMfa] = useState<(SourceMfa['mfa'] & { address: string }) | null>(null);
  useLeaveWarning(!!mfa || JSON.stringify(login) !== JSON.stringify(start));
  const again = purpose.kind === 'again';
  const name = space.site.name;
  const field = (key: keyof typeof emptyLogin, label: string, extra: { type?: 'password'; hint?: string; placeholder?: string } = {}) => (
    <wa-input
      type={extra.type ?? 'text'}
      label={label}
      hint={extra.hint}
      placeholder={extra.placeholder}
      autocomplete="off"
      value={login[key] ?? ''}
      disabled={busy}
      onInput={(e: Event) => {
        const value = typed(e);
        setLogin((l) => ({ ...l, [key]: value }));
      }}
    />
  );
  const connect = (code?: { mfaAddress: string; attempt: string }) => {
    if (busy || !loginReady(login)) return;
    const to = { provider: 'canopy.a3doc', account: login.companyCode.trim(), folder: login.folder };
    // A wrong address can be pasted again. When a new code can't be asked for, the login itself is what to look at.
    void send({ ...loginPayload(login), ...code }, to, (next) => setMfa({ ...next, address: '' }), code ? undefined : () => setMfa(null));
  };
  if (mfa)
    return (
      <Panel title={`Confirm the sign-in to a3doc for ${name}`}>
        <p>a3doc wants to know that this is you. Keep this page open, and finish within 15 minutes.</p>
        <Form onSubmit={() => mfa.address.trim() && connect({ mfaAddress: mfa.address.trim(), attempt: mfa.attempt })}>
          <ol>
            <li>
              {/* No opener on purpose: with one, a3doc closes its last page before the address can be copied. */}
              <a href={mfa.url} target="_blank" rel="noopener noreferrer">
                Open a3doc’s page <ExternalLink size={14} aria-hidden />
                <span className="wa-visually-hidden"> (opens a new tab)</span>
              </a>
            </li>
            <li>a3doc emails a code to the address it has for {login.user.trim()}. Enter the code there.</li>
            <li>
              When a3doc says to go back to the application, copy the whole address from the top of the browser. It starts with{' '}
              <code>https://a3doc.wolterskluwer.es/mfa/success</code>
            </li>
            <li>Come back here and paste it below.</li>
          </ol>
          <wa-input
            type="text"
            label="Address of a3doc’s last page"
            placeholder="https://a3doc.wolterskluwer.es/mfa/success?…"
            autocomplete="off"
            spellcheck={false}
            value={mfa.address}
            disabled={busy}
            onInput={(e: Event) => {
              const address = typed(e);
              setMfa((m) => m && { ...m, address });
            }}
          />
          <Problem error={error} />
          <div className="actions">
            <wa-button variant="brand" size="small" type="submit" disabled={busy || !mfa.address.trim()}>
              {busy ? 'Signing in…' : 'Finish signing in'}
            </wa-button>
            <wa-button appearance="outlined" size="small" disabled={busy} onClick={() => connect()}>
              Start again with a new code
            </wa-button>
            <wa-button appearance="outlined" size="small" disabled={busy} onClick={onClose}>
              Cancel
            </wa-button>
          </div>
        </Form>
        {confirm}
      </Panel>
    );
  const waiting = read?.waiting ?? 0;
  return (
    <Panel title={again ? `Sign in to a3doc again for ${name}` : source ? `Change the a3doc folder or account of ${name}` : `Connect ${name} to a3doc`}>
      {again ? (
        <p>
          Company {login.companyCode}, {login.folder ? `folder ${login.folder}` : 'every folder'}. The files stay as they are.
        </p>
      ) : (
        <p>
          The login your gestoría gave you for a3doc. {source ? '' : `Files already in ${name} stay. `}
          {whileConnected(name)}
        </p>
      )}
      <Form onSubmit={() => connect()}>
        <div className="fields">
          {!again && field('companyCode', 'Company code')}
          {field('user', 'User')}
          {field('password', 'Password', { type: 'password', hint: source ? 'Canopy can’t show the saved one, so enter it again.' : undefined })}
          {!again && field('folder', 'a3doc folder', { hint: 'Leave empty for every folder.', placeholder: 'Invoices/2026' })}
          {field('customerId', 'Customer NIF/CIF for uploads (optional)', {
            hint: !source
              ? 'Leave empty to use the one the folder’s documents have.'
              : 'If you entered one before, enter it again.' + (waiting ? ' Files waiting to be sent stop if it differs.' : ''),
          })}
        </div>
        <p className="hint">If a3doc asks for a code, the next step shows where to find it.</p>
        <Problem error={error} />
        <div className="actions">
          <wa-button variant="brand" size="small" type="submit" disabled={busy || !loginReady(login)}>
            {busy ? 'Signing in to a3doc…' : again ? 'Sign in' : source ? 'Save' : 'Connect a3doc'}
          </wa-button>
          <wa-button appearance="outlined" size="small" disabled={busy} onClick={onClose}>
            Cancel
          </wa-button>
        </div>
      </Form>
      {confirm}
    </Panel>
  );
}

function Qonto(props: FormProps) {
  const { space, read, purpose, onClose } = props;
  const { busy, error, send, confirm } = useConnect(props);
  const again = purpose.kind === 'again';
  const [start] = useState(() => ({ ...emptyQontoLogin, login: again ? (read?.source?.account ?? '') : '' }));
  const [login, setLogin] = useState(start);
  useLeaveWarning(JSON.stringify(login) !== JSON.stringify(start));
  const name = space.site.name;
  const set = (key: 'login' | 'secretKey') => (e: Event) => {
    const value = typed(e);
    setLogin((l) => ({ ...l, [key]: value }));
  };
  return (
    <Panel title={again ? `Enter a new Qonto key for ${name}` : purpose.kind === 'change' ? `Change the Qonto account of ${name}` : `Connect ${name} to Qonto`}>
      <p>
        Find {again ? 'it' : 'both'} in Qonto under Integrations and Partnerships, API key.{' '}
        {again
          ? `For the account ${login.login}. The files stay as they are.`
          : `Canopy only reads: nothing here goes back to Qonto. ${purpose.kind === 'connect' ? `Files already in ${name} stay. ` : ''}${whileConnected(name)}`}
      </p>
      <Form
        onSubmit={() =>
          !busy && qontoLoginReady(login) && void send(login, { provider: 'canopy.qonto', account: login.login.trim(), folder: '' })
        }
      >
        <div className="fields">
          {!again && <wa-input type="text" label="Login" autocomplete="off" value={login.login} disabled={busy} onInput={set('login')} />}
          <wa-input type="password" label="Secret key" autocomplete="off" value={login.secretKey} disabled={busy} onInput={set('secretKey')} />
        </div>
        <Problem error={error} />
        <div className="actions">
          <wa-button variant="brand" size="small" type="submit" disabled={busy || !qontoLoginReady(login)}>
            {busy ? 'Checking with Qonto…' : purpose.kind === 'connect' ? 'Connect Qonto' : 'Save'}
          </wa-button>
          <wa-button appearance="outlined" size="small" disabled={busy} onClick={onClose}>
            Cancel
          </wa-button>
        </div>
      </Form>
      {confirm}
    </Panel>
  );
}
