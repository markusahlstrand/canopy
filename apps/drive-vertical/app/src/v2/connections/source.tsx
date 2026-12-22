import { useCallback, useEffect, useRef, useState } from 'react';
import { disconnectSource, getSourceStatus, syncSource, type SourceStatus } from '../../api';
import { underWay, useConnects } from '../../connects';
import { FIRST_SYNC_POLL_MS, signInNote, sourceLabel, sourceSyncNote, syncOutcomeNote, when } from '../../source-notes';
import { useActive, type Result, type Space } from '../data';
import { url } from '../documents/links';
import { ReadError, SectionLink } from '../ui';
import { disconnecting, placeOf, type SourceRead } from './change';
import { Connecting, Problem } from './connecting';
import { canSetUp, problem, Setup, Warn, type Purpose } from './setup';

type Binding = SourceStatus['binding'];
type Held = { binding?: Binding; backup?: string[] | null };
/** When the space last synced and what went wrong, which the platform keeps. Read again as the space changes, and by itself until the first sync is through. */
function useBinding(space: Space, read?: SourceRead) {
  const active = useActive();
  const place = read?.source ? read.source.connectionId + read.source.boundAt : '';
  const [held, hold] = useState<{ place: string; error?: boolean } & Held>();
  const asked = useRef(0);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    const answer = await getSourceStatus(space.site.slug).then(
      ({ binding, backup }) => ({ binding, backup }),
      () => ({ error: true }),
    );
    // What was read before stays beside a failure, like any other read.
    if (mine === asked.current) hold((was) => ({ place, ...('error' in answer && was?.place === place ? { binding: was.binding, backup: was.backup } : {}), ...answer }));
  }, [space, place]);
  useEffect(() => {
    if (active && place) void load();
    return () => void asked.current++;
  }, [active, load, read]);
  const now = held?.place === place ? held : undefined;
  const first = !!now?.binding && !now.binding.lastSyncedAt && !now.binding.lastError;
  useEffect(() => {
    if (!active || !first) return;
    const timer = setInterval(() => void (document.hidden || load()), FIRST_SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [active, first, load]);
  return { binding: now?.binding, backup: now?.backup, unread: !!now?.error, first, load };
}

type Access = Pick<Result<{ canManage: boolean }>, 'data' | 'loading'>;
/** Where one space's files come from, how that goes, and what someone who manages it can do about it. */
export function SpaceSource({ space, read, error, access }: { space: Space; read?: SourceRead; error?: string; access?: Access }) {
  const { name, slug } = space.site;
  const source = read?.source;
  const signIn = read?.signIn;
  const { binding, backup, unread, first, load } = useBinding(space, read);
  const [purpose, setPurpose] = useState<Purpose | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [busy, setBusy] = useState<'sync' | 'disconnect' | null>(null);
  const [said, say] = useState<{ failed?: boolean; text: string } | null>(null);
  const row = useRef<HTMLElement>(null);
  const label = sourceLabel(source?.provider);
  const canManage = access?.data?.canManage;

  const active = useActive();
  const connects = useConnects(canManage ? { prefix: '/source', site: slug } : null, active, (connect) => {
    say({ text: connect.form && !source ? 'Connected. The first files arrive in a moment.' : 'Done. Anything new arrives with the next sync.' });
    space.saved();
    space.refresh();
    void load();
  });
  // What was left half done stands where it was, also after a reload. A failure stays until it is closed.
  const going = connects.connects.find((c) => c.kind === 'files' && (underWay(c) || c.state === 'failed'));

  const open = (next: Purpose) => {
    say(null);
    setPurpose(next);
  };
  // The button that was pressed is gone afterwards, so the keyboard goes to the space it was about.
  const close = () => {
    setPurpose(null);
    row.current?.focus({ preventScroll: true });
  };
  async function act(what: 'sync' | 'disconnect', work: () => Promise<{ failed?: boolean; text: string }>) {
    setBusy(what);
    say(null);
    try {
      say(await work());
      space.saved();
    } catch (e) {
      say({ failed: true, text: problem(e) });
    } finally {
      setBusy(null);
      space.refresh();
      void load();
      row.current?.focus({ preventScroll: true });
    }
  }
  const sync = () => act('sync', async () => syncOutcomeNote(await syncSource(slug), label));
  const disconnect = () =>
    act('disconnect', async () => {
      // What was agreed to is this source. Someone may have connected another since.
      if (placeOf(await space.client().getSource()) !== leaving) return { failed: true, text: 'Someone else changed this source just now. Look at what is connected before you disconnect it.' };
      await disconnectSource(slug);
      return { text: `Disconnected from ${label}. Every file stays here.` };
    });

  const note = source && !signIn ? sourceSyncNote({ ...read, source, binding: binding ?? null }) : null;
  const refused = read?.refused ?? [];
  return (
    <section aria-labelledby="space-source" tabIndex={-1} ref={row} className="row source">
      <div className="grow">
        <h3 id="space-source">Files</h3>
        {read && (
          <small>
            {source ? [label, source.account, source.folder || (source.provider === 'canopy.a3doc' && 'Every folder')].filter(Boolean).join(' · ') : 'Files are kept in Canopy'}
          </small>
        )}
        {signIn && source && (
          <p className="warning">
            <wa-badge variant="warning">Needs a new sign-in</wa-badge> {signInNote(signIn, source.provider, read.waiting)}
          </p>
        )}
        {source && !signIn && (
          <small>
            {binding?.lastSyncedAt
              ? `Last synced ${when(binding.lastSyncedAt)}.`
              : first
                ? 'The first sync is under way. Files appear as it brings them.'
                : `Connected since ${new Date(source.boundAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}.`}
            {source.user && canManage && ` Signs in as ${source.user}.`}
            {source.provider === 'canopy.a3doc' && !source.canUpload && ' This a3doc user can only read, so nothing can be uploaded here.'}
          </small>
        )}
        {note && (note.failed || read?.report) && <small className={note.failed ? 'warning' : undefined}>{note.text}</small>}
        {unread && <small>Couldn’t check when this last synced.</small>}
        {refused.length > 0 && (
          <details className="refused">
            <summary>
              Files not updated in {refused.length === 1 ? '1 folder' : `${refused.length}${refused.length >= 50 ? ' or more' : ''} folders`}
            </summary>
            <p>Canopy tries these again by itself.</p>
            <ul>
              {refused.map((r) => (
                <li key={r.folderId}>
                  <SectionLink href={url(space, 'folder', r.folderId)}>{r.path || name}</SectionLink>
                  <div>{r.notice}</div>
                </li>
              ))}
            </ul>
          </details>
        )}
        <ReadError space={space} name="Source" error={error} />
        {said?.failed ? <Problem error={said.text} /> : <p role="status">{busy === 'sync' ? `Asking ${label} what is new…` : busy ? 'Disconnecting…' : said?.text}</p>}
      </div>
      {purpose ? (
        <Setup space={space} read={read} backup={backup} purpose={purpose} connects={connects} onClose={close} onStarted={() => setPurpose(null)} />
      ) : going ? (
        <Connecting
          key={going.id}
          connect={going}
          name={sourceLabel(going.provider)}
          connects={connects}
          problem={problem}
          onAgain={() => {
            void connects.cancel(going);
            open(source?.provider === going.provider ? { kind: 'again' } : { kind: 'connect' });
          }}
        />
      ) : canManage && read ? (
        <Actions>{actions()}</Actions>
      ) : null}
      {leaving !== null && read?.source && (
        <Warn
          warning={disconnecting(name, read)}
          onClose={() => setLeaving(null)}
          onConfirm={() => {
            setLeaving(null);
            void disconnect();
          }}
        />
      )}
    </section>
  );

  function actions() {
    const button = (text: string, onClick: () => void, extra?: { variant?: 'brand' }) => (
      <wa-button key={text} variant={extra?.variant} appearance={extra?.variant ? undefined : 'outlined'} size="small" disabled={!!busy} onClick={onClick}>
        {text}
        <span className="wa-visually-hidden"> ({name})</span>
      </wa-button>
    );
    if (!source) return button('Connect a source', () => open({ kind: 'connect' }));
    if (!canSetUp(source.provider)) return button('Disconnect', () => setLeaving(placeOf(read!)));
    const a3doc = source.provider === 'canopy.a3doc';
    const signInAgain = button(a3doc ? 'Sign in again' : 'Enter a new key', () => open({ kind: 'again' }), signIn ? { variant: 'brand' } : undefined);
    return (
      <>
        {signIn ? signInAgain : button('Sync now', () => void sync())}
        {button(source.provider === 'canopy.qonto' ? 'Change account' : 'Change folder or account', () => open({ kind: 'change' }))}
        {!signIn && signInAgain}
        {button('Disconnect', () => setLeaving(placeOf(read!)))}
      </>
    );
  }
}

const Actions = ({ children }: { children: React.ReactNode }) => <div className="actions">{children}</div>;
