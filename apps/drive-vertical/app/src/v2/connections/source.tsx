import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { disconnectSource, getSourceStatus, syncSource, type SourceStatus } from '../../api';
import { FIRST_SYNC_POLL_MS, signInNote, sourceLabel, sourceSyncNote, syncOutcomeNote, when } from '../../source-notes';
import { spaceLink, spaceSourceLink } from '../../space-navigation';
import { useActive, type Result, type Space } from '../data';
import { url } from '../documents/links';
import { ReadError, SectionLink } from '../ui';
import { disconnecting, placeOf, type SourceRead } from './change';
import { Problem, problem, Setup, Warn, type Purpose } from './setup';

type Binding = SourceStatus['binding'];
/** When the space last synced and what went wrong, which the platform keeps. Read again as the space changes, and by itself until the first sync is through. */
function useBinding(space: Space, read?: SourceRead) {
  const active = useActive();
  const place = read?.source ? read.source.connectionId + read.source.boundAt : '';
  const [held, hold] = useState<{ place: string; binding?: Binding; error?: boolean }>();
  const asked = useRef(0);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    const answer = await getSourceStatus(space.site.slug).then(
      ({ binding }) => ({ binding }),
      () => ({ error: true }),
    );
    // What was read before stays beside a failure, like any other read.
    if (mine === asked.current) hold((was) => ({ place, ...('error' in answer && was?.place === place ? { binding: was.binding } : {}), ...answer }));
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
  return { binding: now?.binding, unread: !!now?.error, first, load };
}

type Access = Pick<Result<{ canManage: boolean }>, 'data' | 'loading'>;
/** Where one space's files come from, how that goes, and what someone who manages it can do about it. */
export function SpaceSource({ space, read, error, access }: { space: Space; read?: SourceRead; error?: string; access?: Access }) {
  const { name, slug } = space.site;
  const source = read?.source;
  const signIn = read?.signIn;
  const here = source?.provider === 'canopy.a3doc' || source?.provider === 'canopy.qonto';
  const { binding, unread, first, load } = useBinding(space, read);
  const [purpose, setPurpose] = useState<Purpose | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [busy, setBusy] = useState<'sync' | 'disconnect' | null>(null);
  const [said, say] = useState<{ failed?: boolean; text: string } | null>(null);
  const row = useRef<HTMLElement>(null);
  const label = sourceLabel(source?.provider);
  const canManage = access?.data?.canManage;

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
    <section id={'source-' + slug} aria-label={name} tabIndex={-1} ref={row} className="row source">
      <div className="grow">
        <strong>{name}</strong>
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
        {canManage === false && <small>Only someone who manages this space can {source ? 'change this' : 'connect it'}.</small>}
        <ReadError space={space} name="Source" error={error} />
        {said?.failed ? <Problem error={said.text} /> : <p role="status">{busy === 'sync' ? `Asking ${label} what is new…` : busy ? 'Disconnecting…' : said?.text}</p>}
      </div>
      {purpose ? (
        <Setup
          space={space}
          read={read}
          purpose={purpose}
          onClose={close}
          onDone={(text) => {
            close();
            say({ text });
          }}
        />
      ) : canManage && read ? (
        <Actions>{actions()}</Actions>
      ) : access?.loading || !read ? null : (
        <InV1 href={spaceLink(slug)} name={name}>
          Open in v1
        </InV1>
      )}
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
    if (!here)
      return (
        <InV1 href={spaceSourceLink(slug)} name={name}>
          {signIn ? 'Sign in again in v1' : 'Change in v1'}
        </InV1>
      );
    const provider = source.provider as 'canopy.a3doc' | 'canopy.qonto';
    const a3doc = provider === 'canopy.a3doc';
    const signInAgain = button(a3doc ? 'Sign in again' : 'Enter a new key', () => open({ kind: 'again', provider }), signIn ? { variant: 'brand' } : undefined);
    return (
      <>
        {signIn ? signInAgain : button('Sync now', () => void sync())}
        {button(a3doc ? 'Change folder or account' : 'Change account', () => open({ kind: 'change', provider }))}
        {!signIn && signInAgain}
        {button('Disconnect', () => setLeaving(placeOf(read!)))}
      </>
    );
  }
}

const Actions = ({ children }: { children: React.ReactNode }) => <div className="actions">{children}</div>;
function InV1({ href, name, children }: { href: string; name: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener">
      {children} <ExternalLink size={14} aria-hidden />
      <span className="wa-visually-hidden"> ({name}, opens a new tab)</span>
    </a>
  );
}
