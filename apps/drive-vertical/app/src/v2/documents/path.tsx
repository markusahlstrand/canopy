import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { recall, remember } from './known';
import { Link } from './link';
import { Menu } from '../menu';
import { navigate } from '../route';
import { base, url } from './links';

export type Level = { name: string; href: string };

/** Reads from a folder up to the top. `whole` is false while what is above the levels given is not known yet. */
function Walk({
  space,
  id,
  below,
  seen = [],
  children,
}: {
  space: Space;
  id: string;
  below: Level[];
  /** The folders already walked, so a loop in what was remembered ends the walk. */
  seen?: string[];
  children: (levels: Level[], whole: boolean) => ReactNode;
}) {
  const { data, error } = useRead(space, reads.getFolder({ folderId: id }));
  useEffect(() => {
    if (data) remember(space, [data]);
  }, [space, data]);
  const folder = data ?? recall(space, id);
  // One that may not be read ends the way up there.
  if (!folder) return children(below, !!error);
  const levels = [{ name: folder.name, href: url(space, 'folder', id) }, ...below];
  const up = folder.parent_id;
  if (!up || up === root || up === id || seen.includes(up)) return children(levels, true);
  return (
    <Walk key={up} space={space} id={up} below={levels} seen={[...seen, id]}>
      {children}
    </Walk>
  );
}

/**
 * How many of the first levels do not fit and go into the menu. Written out they keep their whole names, so
 * it is counted: one more goes until the line holds, and with more room it starts over.
 */
function useFolded(most: number, names: string) {
  const line = useRef<HTMLElement>(null);
  const [{ folded, room }, set] = useState({ folded: 0, room: 0 });
  useLayoutEffect(() => set((was) => ({ ...was, folded: 0 })), [names]);
  useLayoutEffect(() => {
    const el = line.current;
    if (el?.clientWidth && folded < most && el.scrollWidth > el.clientWidth) set((was) => ({ ...was, folded: was.folded + 1 }));
  }, [folded, most, names, room]);
  useLayoutEffect(() => {
    // The bar and not the line itself, which is as wide as what is in it.
    const bar = line.current?.closest('.bar-heading');
    if (!bar) return;
    const observer = new ResizeObserver(() => set((was) => (was.room === bar.clientWidth ? was : { folded: 0, room: bar.clientWidth })));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  return [line, Math.min(folded, most)] as const;
}

const Then = () => <ChevronRight className="then" size={18} aria-hidden />;
export function Trail({ levels, whole }: { levels: Level[]; whole: boolean }) {
  // The step up and the folder right above are always written out; the first ones go into a menu when there is no room.
  // While what is right above is not known yet, there is only the menu.
  const [line, folded] = useFolded(whole ? levels.length - 1 : 0, levels.map((level) => level.name).join('/'));
  const inMenu = whole ? levels.slice(0, folded) : levels;
  // While the folder above is not known, the step up is to the nearest one that is.
  const up = levels[levels.length - 1]!;
  return (
    <div className="path">
      <Link href={up.href} className="up" label={'Up to ' + up.name}>
        <ArrowLeft size={18} aria-hidden />
        <span>{up.name}</span>
      </Link>
      <nav aria-label="Breadcrumb" ref={line}>
        <ol>
          {inMenu.length > 0 && (
            <li>
              <Menu
                items={inMenu.map(({ name, href }) => ({ value: href, label: name }))}
                appearance="plain"
                placement="bottom-start"
                onSelect={(href) => navigate(href)}
              >
                …<span className="sr-only">Folders above</span>
              </Menu>
              <Then />
            </li>
          )}
          {whole &&
            levels.slice(folded).map(({ name, href }) => (
              <li key={href}>
                <Link href={href}>{name}</Link>
                <Then />
              </li>
            ))}
        </ol>
      </nav>
    </div>
  );
}

/**
 * The way up: one step, and the folders above as they are nested, the first of them in a menu when there is no room. `upTo` is the nearest folder
 * above what is shown: null at the top of a space, and absent while that is not known yet.
 */
export function Path({ space, upTo }: { space: Space; upTo?: string | null }) {
  const documents = { name: 'Documents', href: base };
  const top = { name: space.site.name, href: url(space) };
  if (upTo === null) return <Trail levels={[documents]} whole />;
  if (upTo === undefined) return <Trail levels={[documents, top]} whole={false} />;
  if (upTo === root) return <Trail levels={[documents, top]} whole />;
  return (
    <Walk key={upTo} space={space} id={upTo} below={[]}>
      {(levels, whole) => <Trail levels={[documents, top, ...levels]} whole={whole} />}
    </Walk>
  );
}
