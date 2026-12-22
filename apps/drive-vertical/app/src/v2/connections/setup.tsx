import { useState, type ReactNode } from 'react';
import { ApiError, type NewConnect } from '../../api';
import type { Connects } from '../../connects';
import { folderList, formatFolderList } from '../../folder-list';
import { sourceLabel } from '../../source-notes';
import { ApiError as ReadRefused } from '../api.generated';
import type { Space } from '../data';
import { Confirm } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { replacing, type SourceRead, type Warning } from './change';
import { Panel, Problem } from './connecting';

/** What went wrong, for the person who can do something about it. */
export function problem(error: unknown): string {
  // The reads before a change go through the generated client, which has an error class of its own.
  if (!(error instanceof ApiError || error instanceof ReadRefused)) return 'Could not reach Canopy. Try again.';
  if (error.status === 401) return 'You are signed out of Canopy. Sign in again in another tab, then try again here.';
  if (error.status === 403) return 'Only someone who manages this space can change where its files come from.';
  return error.message || 'Something went wrong. Try again.';
}

export const SOURCES = [
  { provider: 'canopy.a3doc', about: 'The documents your gestoría keeps for you. New files here can go back to a3doc.', folder: 'a3doc folder', example: 'Invoices/2026' },
  { provider: 'canopy.qonto', about: 'Transactions, receipts, invoices and statements from your business account.', folder: null, example: '' },
  { provider: 'canopy.s3', about: 'Files on a NAS or in a bucket, reached over the internet by its own name.', folder: 'Folder in the bucket', example: 'Shared' },
] as const;
type Source = (typeof SOURCES)[number];
export const canSetUp = (provider: string | undefined) => SOURCES.some((s) => s.provider === provider);

/** `again` signs in to what is connected; `change` leads to another folder, or to another account of the same source. */
export type Purpose = { kind: 'connect' } | { kind: 'again' | 'change' };

type Props = { space: Space; read?: SourceRead; backup?: string[] | null; purpose: Purpose; connects: Connects; onStarted: () => void; onClose: () => void };

/** Connect a space, or change what it is connected to: everything that is chosen here, before the credential is asked for in the platform's form. */
export function Setup(props: Props) {
  const { space, read, purpose, onClose } = props;
  const connected = purpose.kind === 'connect' ? undefined : SOURCES.find((s) => s.provider === read?.source?.provider);
  const [chosen, choose] = useState<Source | undefined>(connected);
  if (chosen) return purpose.kind === 'again' ? <Again {...props} source={chosen} /> : <Choose {...props} source={chosen} />;
  return (
    <Panel title={`Where do the files in ${space.site.name} come from?`}>
      <div className="choices">
        {SOURCES.map((s) => (
          <div key={s.provider}>
            <p>
              <strong>{sourceLabel(s.provider)}</strong>
              <small>{s.about}</small>
            </p>
            <wa-button appearance="outlined" size="small" onClick={() => choose(s)}>
              Connect {sourceLabel(s.provider)}
            </wa-button>
          </div>
        ))}
      </div>
      <Actions onClose={onClose} />
    </Panel>
  );
}

const Actions = ({ busy, onClose, children }: { busy?: boolean; onClose: () => void; children?: ReactNode }) => (
  <div className="actions">
    {children}
    <wa-button appearance="outlined" size="small" disabled={busy} onClick={onClose}>
      Cancel
    </wa-button>
  </div>
);

/** Starts one, asking first if it would take the space somewhere else than where it is now. */
function useStart({ space, connects, onStarted }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asked, setAsked] = useState<{ warning: Warning; input: NewConnect } | null>(null);
  async function start(input: NewConnect, agreed?: Warning) {
    setBusy(true);
    setError('');
    try {
      // Read again: someone else may have changed it since this page did.
      const now = await space.client().getSource();
      const warning = replacing(space.site.name, now, { provider: input.provider, folder: input.folder ?? '', same: !!(input.again || input.stored) });
      if (warning && JSON.stringify(warning) !== JSON.stringify(agreed)) return setAsked({ warning, input });
      await connects.start(input);
      onStarted();
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }
  const confirm = asked && (
    <Warn
      warning={asked.warning}
      onClose={() => setAsked(null)}
      onConfirm={() => {
        setAsked(null);
        void start(asked.input, asked.warning);
      }}
    />
  );
  return { busy, error, start, confirm };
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

const typed = (e: Event) => (e.currentTarget as HTMLInputElement).value;

/** Which folder, before the credential; and for what is connected, another folder without asking for it again. */
function Choose(props: Props & { source: Source }) {
  const { space, read, backup, purpose, source, onClose } = props;
  const { busy, error, start, confirm } = useStart(props);
  const { provider } = source;
  const label = sourceLabel(provider), name = space.site.name;
  const held = purpose.kind === 'change' ? read?.source : null;
  const bucket = provider === 'canopy.s3';
  const [first] = useState({ folder: held?.folder ?? '', backup: formatFolderList((backup ?? (held ? [''] : [])).map((f) => f || '/')) });
  const [form, setForm] = useState(first);
  useLeaveWarning(JSON.stringify(form) !== JSON.stringify(first));
  const input = { provider, ...(source.folder ? { folder: form.folder } : {}), ...(bucket ? { backup: folderList(form.backup) } : {}) };
  return (
    <Panel title={held ? `Change ${label} for ${name}` : `Connect ${name} to ${label}`}>
      <p>
        {held
          ? source.folder
            ? 'Another folder needs no new login.'
            : `Another account needs its own key.`
          : `Files already in ${name} stay. While it is connected, files and folders in ${name} follow ${label}.`}
        {provider === 'canopy.qonto' && ' Canopy only reads: nothing here goes back to Qonto. The key is in Qonto under Integrations and Partnerships.'}
        {bucket && !held && ' The endpoint has to answer over https on its ordinary port, by a public name. Amazon’s is https://s3.<region>.amazonaws.com.'}
      </p>
      <form
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void start(held && source.folder ? { ...input, stored: true } : input);
        }}
      >
        <div className="fields">
          {source.folder && (
            <wa-input
              type="text"
              label={source.folder}
              hint={bucket ? 'Leave empty for the whole bucket.' : 'Leave empty for every folder.'}
              placeholder={source.example}
              autocomplete="off"
              value={form.folder}
              disabled={busy}
              onInput={(e: Event) => {
                const folder = typed(e);
                setForm((f) => ({ ...f, folder }));
              }}
            />
          )}
          {bucket && (
            <wa-input
              type="text"
              label="Folders to back up in Canopy"
              hint="Separate them with commas. Empty copies nothing, and / copies everything."
              placeholder="Papers, Photos/2026"
              autocomplete="off"
              value={form.backup}
              disabled={busy}
              onInput={(e: Event) => {
                const backup = typed(e);
                setForm((f) => ({ ...f, backup }));
              }}
            />
          )}
        </div>
        <Problem error={error} />
        <Actions busy={busy} onClose={onClose}>
          <wa-button variant="brand" size="small" type="submit" disabled={busy}>
            {held && source.folder ? 'Save' : 'Continue'}
          </wa-button>
          {held && source.folder && (
            <wa-button appearance="outlined" size="small" disabled={busy} onClick={() => void start(input)}>
              Use another account
            </wa-button>
          )}
        </Actions>
      </form>
      {confirm}
    </Panel>
  );
}

/** The same account again: with the login the platform holds where a new sign-in is enough, or with a new one. */
function Again(props: Props & { source: Source }) {
  const { space, read, backup, source, onClose } = props;
  const { busy, error, start, confirm } = useStart(props);
  const { provider } = source;
  const label = sourceLabel(provider), name = space.site.name;
  const held = read?.source;
  const input = { provider, folder: held?.folder ?? '', ...(provider === 'canopy.s3' && backup ? { backup } : {}) };
  // A login a3doc refuses is no use again; anything else it asks for is a code.
  const saved = provider === 'canopy.a3doc' && read?.signIn?.reason !== 'refused';
  return (
    <Panel title={saved ? `Sign in to ${label} again for ${name}` : `Enter a new key for ${name}`}>
      <p>
        For {held?.account}. The files stay as they are.
        {saved && ' If the password has changed, enter the login again.'}
      </p>
      <Problem error={error} />
      <Actions busy={busy} onClose={onClose}>
        {saved && (
          <wa-button variant="brand" size="small" disabled={busy} onClick={() => void start({ ...input, stored: true })}>
            Sign in with the saved login
          </wa-button>
        )}
        <wa-button variant={saved ? undefined : 'brand'} appearance={saved ? 'outlined' : undefined} size="small" disabled={busy} onClick={() => void start({ ...input, again: true })}>
          {saved ? 'Enter the login again' : 'Continue'}
        </wa-button>
      </Actions>
      {confirm}
    </Panel>
  );
}
