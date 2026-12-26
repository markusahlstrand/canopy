import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, Folder, LayoutList } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { FOLDERS_VIEW, type SpaceView } from '../../../../src/space-settings';
import { activeView, filesUnder, readViewChoice, saveViewChoice, viewLevel, type SpaceViews } from '../../space-views';
import type { ReadOf } from '@substrat-run/app-client';
import type { DriveClient } from '../api.generated';
import { reads, useActive, type Space } from '../data';
import { Menu } from '../menu';
import { navigate, useRoute } from '../route';
import { spaceHref } from '../settings/spaces';
import { opensAs, useSpaceViews } from '../space-views';
import { Empty, Loading, ReadError } from '../ui';
import type { Abilities } from './abilities';
import type { Changes } from './changes';
import { FolderIcon } from './display';
import { LEVEL_NAME, valueName } from './levels';
import { Link } from './link';
import { base, viewHref } from './links';
import { List } from './list';
import type { Level } from './path';

type Page = Awaited<ReturnType<DriveClient['listSubtreeFiles']>>;
type SpaceFile = Page['entries'][number];

type Viewing = {
  views?: SpaceViews;
  /** The view on screen, or null for the folders. */
  view: SpaceView | null;
  /** The value chosen at each level so far. */
  at: string[];
  /** A view is coming, and which one is not known yet. */
  waiting: boolean;
};
/** How the top of a space is shown: what the address says, or the person's own choice, or what the space opens as. */
export function useView(space: Space, on: boolean): Viewing {
  const { query } = useRoute();
  const { data, failed } = useSpaceViews(space, on);
  if (!on) return { view: null, at: [], waiting: false };
  const { slug } = space.site;
  const chosen = query.get('view') ?? readViewChoice(slug);
  const view = activeView(chosen, data ?? null);
  const waiting = !data && !failed && (chosen ?? opensAs(slug) ?? FOLDERS_VIEW) !== FOLDERS_VIEW;
  return { views: data, view, at: view ? query.getAll('at').slice(0, view.groupBy.length) : [], waiting };
}

const useNames = (views?: SpaceViews) => useMemo(() => new Map(views?.categories.map((c) => [c.id, c.name])), [views]);

/** The way back up, for a place inside a view. Nothing at its top, which is the space's own. */
export function trailOf(space: Space, { view, views, at }: Viewing): { above: Level[]; name: string } | null {
  if (!view || !at.length) return null;
  const names = new Map(views?.categories.map((c) => [c.id, c.name]));
  const levels = [
    { name: 'Documents', href: base },
    { name: space.site.name, href: viewHref(space, view.id) },
    ...at.map((value, i) => ({ name: valueName(view.groupBy[i]!, value, names), href: viewHref(space, view.id, at.slice(0, i + 1)) })),
  ];
  return { above: levels.slice(0, -1), name: levels.at(-1)!.name };
}

const icon = { size: 16, 'aria-hidden': true } as const;
/** Chooses between the folders and the views. The choice is the person's own, in this browser. */
export function ViewMenu({ space, views, view, waiting }: { space: Space } & Viewing) {
  if (waiting || !views || (!views.views.length && !views.canManage)) return null;
  const { slug } = space.site;
  const pick = (value: string) => {
    if (value === 'edit') return navigate(spaceHref(slug) + '#space-views');
    // The space's own way is followed also when it changes.
    saveViewChoice(slug, value === (views.defaultView ?? FOLDERS_VIEW) ? null : value);
    navigate(viewHref(space, value));
  };
  return (
    <Menu
      className="view-menu"
      about="Show this space by"
      size="small"
      appearance="plain"
      placement="bottom-start"
      items={[
        { value: FOLDERS_VIEW, label: 'Folders', icon: <Folder {...icon} />, checked: !view },
        ...views.views.map((v) => ({ value: v.id, label: v.name, icon: <LayoutList {...icon} />, checked: v.id === view?.id })),
        ...(views.canManage ? [{ value: 'edit', label: views.views.length ? 'Edit views…' : 'Add a view…', divided: true }] : []),
      ]}
      onSelect={pick}
    >
      <span className="sr-only">Shown by </span>
      {view?.name ?? 'Folders'}
      <ChevronDown size={15} aria-hidden />
    </Menu>
  );
}

const PAGE = 500;
/** As many as are read for a view. More than that is said, and not counted. */
const PAGES = 20;
type All = { files: SpaceFile[]; more: boolean; losses: number };
const read = new WeakMap<Space, All>();
/** Every file the person can read in the space. A view is worked out from all of them, and again when one changes. */
function useAllFiles(space: Space) {
  const active = useActive();
  const [state, set] = useState<{ error?: string; done?: All }>(() => ({ done: read.get(space) }));
  useEffect(() => {
    if (!active) return;
    let turn = 0;
    // The generated type promises the entries alone, as for a paged read. This one's page comes as it is.
    const first = reads.listSubtreeFiles({ folderId: root, limit: PAGE }) as unknown as ReadOf<Page>;
    const stop = space.watch(first, ({ data, error, denied }) => {
      const mine = ++turn;
      if (denied) read.delete(space);
      if (error || !data) return set({ error, done: read.get(space) });
      const { losses } = space;
      void (async () => {
        const files = [...data.entries];
        let { next } = data;
        for (let page = 1; next && page < PAGES; page++) {
          const more = await space.client().listSubtreeFiles({ folderId: root, limit: PAGE, after: next });
          if (mine !== turn) return;
          files.push(...more.entries);
          next = more.next;
        }
        const done = { files, more: !!next, losses };
        read.set(space, done);
        set({ done });
      })().catch(() => mine === turn && set({ error: 'Could not refresh', done: read.get(space) }));
    });
    return () => {
      turn = -1;
      stop();
    };
  }, [space, active]);
  const done = state.done?.losses === space.losses ? state.done : undefined;
  return { files: done?.files, more: !!done?.more, error: state.error, loading: !done && !state.error };
}

type Props = { space: Space; can: Abilities; changes: Changes; known: boolean; tools: ReactNode } & Viewing;
/**
 * A space by what its documents carry and not by folder: the groups at this level, and the documents once every level
 * is chosen. Nothing is moved, and a new document is in its place as soon as it carries what the view goes by.
 */
export function InView({ space, view, views, at, ...rest }: Props) {
  const all = useAllFiles(space);
  const names = useNames(views);
  const level = useMemo(() => (view && all.files ? viewLevel(all.files, view.groupBy, at, names) : undefined), [view, all.files, at.join('\0'), names]);
  const leaf = !!view && at.length >= view.groupBy.length;
  const files = useMemo(() => (view && leaf && all.files ? filesUnder(all.files, view.groupBy, at, names) : undefined), [view, leaf, all.files, at.join('\0'), names]);
  const limit = all.more && <p className="muted">There are more than {(PAGE * PAGES).toLocaleString()} documents here. This goes by the first ones.</p>;
  if (view && leaf)
    return (
      <>
        <List
          key={at.join('\0')}
          space={space}
          folderId={root}
          label={'Documents under ' + valueName(view.groupBy[at.length - 1]!, at.at(-1)!, names)}
          {...rest}
          of={{ files, loading: all.loading, error: all.error }}
          emptyText="No documents here any more."
        />
        {limit}
      </>
    );
  const groups = level?.kind === 'groups' ? level.groups : undefined;
  return (
    <>
      <div className="list-tools">{rest.tools}</div>
      <ReadError space={space} name="Documents" error={all.error} />
      {!groups || !view ? (
        !all.error && <Loading as="folder" rows={6}>Loading documents…</Loading>
      ) : groups.length ? (
        <ul className="view-groups" aria-label={LEVEL_NAME[view.groupBy[at.length]!]}>
          {groups.map(({ value, count, missing }) => (
            <li key={value} data-missing={missing || undefined}>
              <Link href={viewHref(space, view.id, [...at, value])}>
                <FolderIcon />
                <strong>{valueName(view.groupBy[at.length]!, value, names)}</strong>
                <span className="count">
                  {count}
                  <span className="sr-only">{count === 1 ? ' document' : ' documents'}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>No documents here yet.</Empty>
      )}
      {views?.canManage && view?.groupBy[at.length] === 'category' && groups?.some((g) => g.missing) && (
        <p className="muted">
          Some documents have no category. <Link href={spaceHref(space.site.slug) + '#space-categories'}>Sort them or add categories</Link>
        </p>
      )}
      {limit}
    </>
  );
}
