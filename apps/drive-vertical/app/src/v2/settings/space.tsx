import { useContext, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { ApiError, deleteSite, getSpaceSettings, listSites, updateSpaceSettings, whoami } from '../../api';
import { SPACE_COLORS, SPACE_ICONS } from '../../../../src/space-settings';
import { spaceLink } from '../../space-navigation';
import { holdReload } from '../../updated';
import { AllSpaces, reads, SpaceList, useActive, useReads, useSources, type Space } from '../data';
import { SpaceSource } from '../connections/source';
import { navigate } from '../route';
import { Confirm, Loading, ReadError, SectionLink } from '../ui';
import { changed, deleting, looksOf, mergeLooks, rebase, type Looks } from './space-changes';
import { SPACE_GLYPHS, SpaceIcon } from './space-icon';
import '../connections/style.css';

/** An edit not saved yet: what the person saw when they began, and what they have now. */
export type Draft = { base: Looks; mine: Looks; error?: string };
export type Drafts = Record<string, Draft>;

const COLOR_NAMES: Record<string, string> = {
  '#3b82f6': 'Blue', '#10b981': 'Green', '#f59e0b': 'Amber', '#ef4444': 'Red', '#8b5cf6': 'Violet', '#64748b': 'Grey',
};
const GONE = 'This space isn’t there any more. Someone may have deleted it.';
function why(error: unknown) {
  if (!(error instanceof ApiError)) return error instanceof Error && error.message ? error.message : 'Could not reach Canopy. Try again.';
  if (error.status === 401) return 'You are signed out of Canopy. Sign in again in another tab, then try again here.';
  return error.message || 'Something went wrong. Try again.';
}
/**
 * The server takes an address it no longer knows for the home space, so a change to a space that
 * has been deleted would land there. Asked right before every write.
 */
async function stillThere(slug: string) {
  if (!(await listSites(null)).some((site) => site.slug === slug)) throw new Error(GONE);
}

const toList = () => navigate('/v2/settings/spaces');
const Back = () => (
  <p className="back">
    <SectionLink href="/v2/settings/spaces">
      <ArrowLeft size={16} aria-hidden /> All spaces
    </SectionLink>
  </p>
);

type Props = { slug: string; drafts: Drafts; setDrafts: Dispatch<SetStateAction<Drafts>> };
export default function SpacePage({ slug, ...rest }: Props) {
  const space = useContext(AllSpaces).find((s) => s.site.slug === slug);
  if (space) return <Page key={slug} space={space} {...rest} />;
  return (
    <div className="space-page">
      <Back />
      <p role="status">{GONE}</p>
    </div>
  );
}

function Page({ space, drafts, setDrafts }: Omit<Props, 'slug'> & { space: Space }) {
  const { slug } = space.site;
  const active = useActive();
  const { change } = useContext(SpaceList);
  const [read] = useSources([space]);
  const [access] = useReads([space], reads.peopleAccess());
  const canManage = access?.data?.canManage;
  const heading = useRef<HTMLHeadingElement>(null);
  const looks = looksOf(space.site);
  const draft = drafts[slug];
  const editing = useRef(false);
  editing.current = !!draft;
  /** Counts the saves begun: a read started before one may be older than what was saved. */
  const saves = useRef(0);

  // Arriving from the list or an old link puts the keyboard on the space it is about.
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => heading.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [active]);
  // Someone else may have renamed it since Canopy was opened. Only who manages it may read the settings.
  useEffect(() => {
    if (!active || !canManage) return;
    let left = false;
    const began = saves.current;
    void stillThere(slug)
      .then(() => getSpaceSettings(slug))
      .then(
        (now) => !left && !editing.current && saves.current === began && change(space, looksOf(now)),
        () => {},
      );
    return () => void (left = true);
  }, [active, canManage, space, slug, change]);

  return (
    <div className="space-page">
      <Back />
      <div className="space-title">
        <SpaceIcon icon={looks.icon} color={looks.color} />
        <h2 ref={heading} tabIndex={-1}>
          {space.site.name}
        </h2>
      </div>
      <ReadError space={space} name="Access" error={access?.error} />
      {canManage === false && <p className="muted">You can look, but only someone who manages this space can change it.</p>}
      {access?.loading && <Loading as="rows" rows={2}>Checking what you may change…</Loading>}
      {canManage && <Name space={space} draft={draft} setDrafts={setDrafts} saves={saves} />}
      <div className="connections-page">
        <div className="panel">
          {read?.data || read?.error ? (
            <SpaceSource space={space} read={read.data} error={read.error} access={access} />
          ) : (
            <Loading as="rows" rows={1}>Loading where its files are…</Loading>
          )}
        </div>
      </div>
      {canManage && <InV1 space={space} />}
      {canManage && <Delete space={space} source={read?.data} />}
    </div>
  );
}

function Name({ space, draft, setDrafts, saves }: { space: Space; draft?: Draft; setDrafts: Props['setDrafts']; saves: { current: number } }) {
  const { slug } = space.site;
  const { change } = useContext(SpaceList);
  const [busy, setBusy] = useState(false);
  const error = draft?.error;
  const [said, say] = useState('');
  const shown = draft?.mine ?? looksOf(space.site);
  const keep = (next: Draft | null) =>
    setDrafts(({ [slug]: _, ...others }) => (next && changed(next.base, next.mine).length ? { ...others, [slug]: next } : others));
  const edit = (patch: Partial<Looks>) => {
    say('');
    const base = draft?.base ?? looksOf(space.site);
    keep({ base, mine: { ...(draft?.mine ?? base), ...patch } });
  };

  async function save() {
    if (!draft || busy || !draft.mine.name.trim()) return;
    const mine = { ...draft.mine, name: draft.mine.name.trim() };
    const before = looksOf(space.site);
    setBusy(true);
    say('');
    saves.current++;
    // Reads come before the write, and the edit is no longer marked unsaved: a new version must wait.
    const letGo = holdReload();
    // Shown at once, and taken back if it does not go through.
    change(space, mine);
    keep(null);
    try {
      await stillThere(slug);
      const now = await getSpaceSettings(slug);
      const merged = mergeLooks(draft.base, mine, now);
      if ('conflict' in merged) {
        change(space, looksOf(now));
        keep({
          base: looksOf(now),
          mine: rebase(draft.base, mine, looksOf(now)),
          error: `Someone else changed the ${merged.conflict.join(' and ')} while you were editing${merged.conflict.includes('name') ? `; it is now “${now.name}”` : ''}. Nothing was saved. Save again to replace theirs, or cancel to keep it.`,
        });
        return;
      }
      change(space, looksOf(await updateSpaceSettings(merged.settings, slug)));
      say('Saved.');
    } catch (e) {
      change(space, before);
      // Kept with the edit, so it is still said to someone who has looked elsewhere meanwhile.
      keep({ base: draft.base, mine, error: `Not saved. ${why(e)}` });
    } finally {
      letGo();
      // A read begun while it was on its way may have seen the old settings.
      saves.current++;
      setBusy(false);
    }
  }

  return (
    <form
      className="panel space-name"
      aria-label="Name, icon and color"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <wa-input
        type="text"
        label="Name"
        maxlength={100}
        value={shown.name}
        disabled={busy}
        onInput={(e: Event) => edit({ name: (e.currentTarget as HTMLInputElement).value })}
      />
      <fieldset disabled={busy}>
        <legend>Icon</legend>
        <div className="picks">
          {SPACE_ICONS.map((icon) => {
            const Glyph = SPACE_GLYPHS[icon];
            return (
              <label key={icon} title={icon}>
                <input type="radio" name={'icon-' + slug} value={icon} checked={shown.icon === icon} onChange={() => edit({ icon })} />
                <span>
                  <Glyph size={20} aria-hidden />
                  <span className="wa-visually-hidden">{icon}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Color</legend>
        <div className="picks">
          {SPACE_COLORS.map((color) => (
            <label key={color} title={COLOR_NAMES[color]}>
              <input type="radio" name={'color-' + slug} value={color} checked={shown.color === color} onChange={() => edit({ color })} />
              <span>
                <span className="swatch" style={{ background: color }} />
                <span className="wa-visually-hidden">{COLOR_NAMES[color]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <p role="status">{busy ? 'Saving…' : said}</p>
      {draft && (
        <div className="actions">
          <wa-button variant="brand" size="small" type="submit" disabled={busy || !draft.mine.name.trim()}>
            Save
          </wa-button>
          <wa-button
            appearance="outlined"
            size="small"
            disabled={busy}
            onClick={() => keep(null)}
          >
            Cancel
          </wa-button>
        </div>
      )}
    </form>
  );
}

function InV1({ space }: { space: Space }) {
  return (
    <section aria-labelledby="space-v1" className="panel space-more">
      <h3 id="space-v1">Still only in Canopy v1</h3>
      <dl>
        <dt>People</dt>
        <dd>The space’s menu, Manage members.</dd>
        <dt>Categories, views, flows and email</dt>
        <dd>The space’s menu, Space settings.</dd>
      </dl>
      <p>
        <a href={spaceLink(space.site.slug)} target="_blank" rel="noopener">
          Open {space.site.name} in v1 <ExternalLink size={14} aria-hidden />
          <span className="wa-visually-hidden"> (opens a new tab)</span>
        </a>
      </p>
    </section>
  );
}

function Delete({ space, source }: { space: Space; source?: Parameters<typeof deleting>[1] }) {
  const { slug, name } = space.site;
  const active = useActive();
  const { remove } = useContext(SpaceList);
  const [home, setHome] = useState<boolean>();
  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // With no space selected, the one marked current is the install's home space.
  useEffect(() => {
    if (!active) return;
    let left = false;
    void listSites(null).then(
      (sites) => !left && setHome(!!sites.find((site) => site.slug === slug)?.current),
      () => {},
    );
    return () => void (left = true);
  }, [active, slug]);

  async function destroy() {
    setBusy(true);
    setError('');
    // Until the saved copies in this browser are cleared too.
    const letGo = holdReload();
    try {
      // Who the reader is there, which the browser's saved copy is kept under. Gone once it is deleted.
      const principal = space.viewer ?? (await whoami(slug).then((me) => me.principal ?? undefined, () => undefined));
      try {
        await deleteSite(slug);
      } catch (e) {
        // A 404 also comes from a space that could not be read for a moment, so it proves nothing: keep it all.
        if (e instanceof ApiError && e.status === 404)
          throw new Error('Could not confirm that it was deleted. It may already be gone: reload to check.');
        throw e;
      }
      toList();
      await remove(slug, principal);
    } catch (e) {
      setError(`Not deleted. ${why(e)}`);
      setBusy(false);
      setAsking(false);
    } finally {
      letGo();
    }
  }

  if (home === undefined) return null;
  return (
    <section aria-labelledby="space-delete" className="panel space-delete">
      <h3 id="space-delete">Delete space</h3>
      {home ? (
        <p className="muted">This is the home space: Canopy opens here when nothing else is chosen, so it can’t be deleted.</p>
      ) : (
        <>
          <p className="muted">For everyone in it, and for good.</p>
          <wa-button
            appearance="outlined"
            variant="danger"
            size="small"
            onClick={() => {
              setTyped('');
              setError('');
              setAsking(true);
            }}
          >
            Delete space…
          </wa-button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {asking && (
        <Confirm
          title={`Delete ${name}`}
          confirm={busy ? 'Deleting…' : 'Delete this space'}
          disabled={busy || typed.trim() !== name.trim()}
          onClose={() => !busy && setAsking(false)}
          onConfirm={() => void destroy()}
        >
          <ul className="consequences">
            {deleting(name, source).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <wa-input
            type="text"
            label={`Type ${name} to confirm`}
            autocomplete="off"
            value={typed}
            disabled={busy}
            onInput={(e: Event) => setTyped((e.currentTarget as HTMLInputElement).value)}
          />
        </Confirm>
      )}
    </section>
  );
}
