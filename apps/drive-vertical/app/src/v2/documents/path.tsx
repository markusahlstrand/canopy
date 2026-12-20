import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { ROOT_FOLDER_ID as root } from '../../api';
import { reads, useRead, type Space } from '../data';
import { recall, remember } from './known';
import { Link } from './link';
import { base, url } from './links';

type Level = { name: string; href: string };
/** Longer than this, a path shows where it starts and where it ends, and the middle on demand. */
const MOST = 4;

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
  const [all, showAll] = useState(false);
  // Documents and the space are always known; what may be missing comes after them.
  const gap = whole ? -1 : Math.min(2, levels.length);
  const hidden = !all && levels.length > MOST;
  const shown = hidden ? [...levels.slice(0, 2), null, ...levels.slice(-2)] : levels;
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
          {shown.map((level, i) => (
            <Fragment key={level ? level.href : 'between'}>
              {i === gap && <li aria-hidden>…</li>}
              <li>
                {level ? (
                  <Link href={level.href}>{level.name}</Link>
                ) : (
                  <button type="button" aria-label="Show all folders" onClick={() => showAll(true)}>
                    …
                  </button>
                )}
              </li>
            </Fragment>
          ))}
          {gap === levels.length && <li aria-hidden>…</li>}
        </ol>
      </nav>
    </div>
  );
}

/**
 * The way up, on a row of its own: every level a link, and one step up. `upTo` is the nearest folder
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
