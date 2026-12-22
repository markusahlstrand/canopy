import { useEffect, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { recall, remember } from './known';
import { Link } from './link';
import { Menu } from '../menu';
import { navigate } from '../route';
import { base, url } from './links';

type Level = { name: string; href: string };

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

function Trail({ levels, whole }: { levels: Level[]; whole: boolean }) {
  // The nearest folder is written out and the rest is in a menu: they share a line with the name.
  // While what is right above is not known yet, there is only the menu.
  const above = whole ? levels.slice(0, -1) : levels;
  const nearest = whole ? levels[levels.length - 1]! : null;
  // While the folder above is not known, the step up is to the nearest one that is.
  const up = levels[levels.length - 1]!;
  return (
    <div className="path">
      <Link href={up.href} className="up" label={'Up to ' + up.name}>
        <ArrowLeft size={18} aria-hidden />
        <span>{up.name}</span>
      </Link>
      <nav aria-label="Breadcrumb">
        <ol>
          {above.length > 0 && (
            <li>
              <Menu
                items={above.map(({ name, href }) => ({ value: href, label: name }))}
                appearance="plain"
                placement="bottom-start"
                onSelect={(href) => navigate(href)}
              >
                …<span className="sr-only">Folders above</span>
              </Menu>
            </li>
          )}
          {nearest && (
            <li>
              <Link href={nearest.href}>{nearest.name}</Link>
            </li>
          )}
        </ol>
      </nav>
    </div>
  );
}

/**
 * The way up: one step, the nearest folder, and a menu of what is above it. `upTo` is the nearest folder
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
