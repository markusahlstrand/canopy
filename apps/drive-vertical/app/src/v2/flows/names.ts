import { useContext, useEffect, useMemo, useState } from 'react';
import { getSpaceViews, ROOT_FOLDER_ID as root, type FlowGraph } from '../../api';
import type { Names } from '../../flow-graph-edit';
import { AllSpaces } from '../data';

export type Category = { id: string; name: string };
/** What flows name by id: the categories of the spaces they watch, and the folders they copy to. */
export function useNames(graphs: readonly FlowGraph[], space: (slug: string) => string): Names & { categories: (slugs: readonly string[]) => Category[]; known: (slugs: readonly string[]) => boolean } {
  const spaces = useContext(AllSpaces);
  const [categories, setCategories] = useState<Record<string, Category[]>>({});
  const [folders, setFolders] = useState<Record<string, string>>({});
  const nodes = graphs.flatMap((g) => g.nodes);
  const watched = [...new Set(nodes.flatMap((n) => (n.type === 'trigger' ? n.spaces : [])))].sort().join('\n');
  const into = [
    ...new Set(nodes.flatMap((n) => (n.type === 'copy' && n.space ? [n.folderId, ...n.alsoIn].filter((id) => id && id !== root).map((id) => n.space + '\n' + id) : []))),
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
    for (const key of into ? into.split('\t') : []) {
      const [slug, folderId] = key.split('\n') as [string, string];
      const there = spaces.find((s) => s.site.slug === slug);
      if (there && folders[key] === undefined)
        there.client().getFolder({ folderId }).then(
          (folder) => left || setFolders((all) => ({ ...all, [key]: folder.path })),
          () => {},
        );
    }
    return () => void (left = true);
  }, [into, spaces]);
  return useMemo(() => {
    const of = (slugs: readonly string[]) => [...new Map(slugs.flatMap((slug) => categories[slug] ?? []).map((c) => [c.id, c])).values()];
    const every = of(Object.keys(categories));
    return {
      space,
      category: (id) => every.find((c) => c.id === id)?.name ?? id,
      folder: (slug, id) => (id === root ? 'Top level' : folders[slug + '\n' + id]),
      categories: of,
      known: (slugs) => slugs.every((slug) => categories[slug]),
    };
  }, [categories, folders, space]);
}
