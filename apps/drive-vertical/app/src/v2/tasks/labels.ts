import { labelKey } from '@canopy/scope-drive/spec/model';

/**
 * The labels projects carry, most used first and then by name. Spaces write their own, so "House"
 * in one and "house" in another are one label here, under the spelling used most.
 */
export function labelsUsed(projects: readonly { labels?: readonly string[] }[]) {
  const found = new Map<string, { count: number; spellings: Map<string, number> }>();
  for (const project of projects)
    for (const label of project.labels ?? []) {
      const key = labelKey(label);
      const entry = found.get(key) ?? { count: 0, spellings: new Map() };
      entry.count++;
      entry.spellings.set(label, (entry.spellings.get(label) ?? 0) + 1);
      found.set(key, entry);
    }
  return [...found]
    .map(([key, { count, spellings }]) => ({
      key,
      count,
      name: [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0],
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
