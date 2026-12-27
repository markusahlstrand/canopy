import { useContext, useEffect, useMemo, useState } from 'react';
import { checkedFolders } from '@canopy/scope-drive/spec/model';
import { getSpaceViews, ROOT_FOLDER_ID as root, type FlowGraph } from '../../api';
import type { Names } from '../../flow-graph-edit';
import { AllSpaces } from '../data';

export type Category = { id: string; name: string };
/** What flows name by id: the categories of the spaces they watch, and the folders they copy to or look for. */
export function useNames(graphs: readonly FlowGraph[], space: (slug: string) => string): Names & { categories: (slugs: readonly string[]) => Category[]; known: (slugs: readonly string[]) => boolean } {
  const spaces = useContext(AllSpaces);
  const [categories, setCategories] = useState<Record<string, Category[]>>({});
  /** By space and id: its path, or null when it is gone or not this person's to see. */
  const [folders, setFolders] = useState<Record<string, string | null>>({});
  const nodes = graphs.flatMap((g) => g.nodes);
  const watched = [...new Set(nodes.flatMap((n) => (n.type === 'trigger' ? n.spaces : [])))].sort().join('\n');
  const wanted = [
    ...new Set([
      ...nodes.flatMap((n) => (n.type === 'copy' && n.space ? [n.folderId, ...n.alsoIn].filter((id) => id && id !== root).map((id) => n.space + '\n' + id) : [])),
      ...checkedFolders({ nodes }).filter((f) => f.space && f.folderId).map((f) => f.space + '\n' + f.folderId),
    ]),
  ]
    .sort()
    .join('\t');
  useEffect(() => {
    let left = false;
    for (const slug of watched ? watched.split('\n') : [])
      if (!categories[slug])
        getSpaceViews(slug).then(
          (views) => left || setCategories((all) => ({ ...all, [slug]: views.categories ?? [] })),
          // Its categories go by their ids then.
          () => {},
        );
    return () => void (left = true);
  }, [watched]);
  useEffect(() => {
    let left = false;
    for (const key of wanted ? wanted.split('\t') : []) {
      const [slug, folderId] = key.split('\n') as [string, string];
      const there = spaces.find((s) => s.site.slug === slug);
      if (there && folders[key] === undefined)
        there.client().getFolder({ folderId }).then(
          (folder) => left || setFolders((all) => ({ ...all, [key]: folder.path })),
          (e: { status?: number }) => {
            if (!left && (e.status === 403 || e.status === 404)) setFolders((all) => ({ ...all, [key]: null }));
          },
        );
    }
    return () => void (left = true);
  }, [wanted, spaces]);
  return useMemo(() => {
    const of = (slugs: readonly string[]) => [...new Map(slugs.flatMap((slug) => categories[slug] ?? []).map((c) => [c.id, c])).values()];
    const every = of(Object.keys(categories));
    return {
      space,
      category: (id) => every.find((c) => c.id === id)?.name ?? id,
      folder: (slug, id) => (id === root ? 'Top level' : (folders[slug + '\n' + id] ?? undefined)),
      missing: (slug, id) => folders[slug + '\n' + id] === null,
      categories: of,
      known: (slugs) => slugs.every((slug) => categories[slug]),
    };
  }, [categories, folders, space]);
}
