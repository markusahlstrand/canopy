import { useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { viewerMatches } from '@canopy/core';
import { removePlugin, setViewerKinds, type PluginInstall } from '../../../api';
import { pluginManifest, type PluginManifest } from '../../../installed-plugins';
import { AllSpaces, reads, useReads, type Space } from '../../data';

/** A viewer someone added. It runs in a frame of its own (frame.tsx) and is given the open file and nothing else. */
export type OwnViewer = {
  /** The install. */
  id: string;
  /** The space it is kept in. One's own is used in every space; one for everyone only in this. */
  space: Space;
  everyone: boolean;
  manifest: PluginManifest;
  title: string;
  match: string[];
  /** The kinds of file it is always used for. */
  kinds: string[];
  /** Where its code may fetch from, and could send to. */
  hosts: string[];
  /** It asks to save files as well. */
  asksToSave: boolean;
  /** It was given leave to. Never one for everyone: that nobody but the person can give. */
  saves: boolean;
  row: PluginInstall;
};
type Named = { name: string; mime: string };

/** The kind a viewer is chosen for: the extension, or the MIME type of a file that has none. */
export function kindOf({ name, mime }: Named): string {
  const ext = /\.([a-z0-9][a-z0-9_+-]{0,19})$/i.exec(name);
  return ext ? '.' + ext[1]!.toLowerCase() : mime.split(';')[0]!.trim().toLowerCase();
}
/** How a kind is said: `.pdf files`, `image/heic files`. */
export const kindName = (kind: string) => kind + ' files';

/** A pattern may be of two endings (`.arazzo.yaml`), which is more than an extension. */
export function takes(match: readonly string[], { name, mime }: Named): boolean {
  const type = mime.split(';')[0]!.trim().toLowerCase();
  return match.some((m) => (m.startsWith('.') ? name.toLowerCase().endsWith(m.toLowerCase()) : viewerMatches([m], { mime: type, ext: kindOf({ name, mime }) })));
}

/** Whether it plays this file from an address instead of being handed its bytes. */
export const streams = ({ manifest }: OwnViewer, file: Named) => !!manifest.contributes.viewers?.find((v) => takes(v.match, file))?.stream;

const granted = (row: PluginInstall) => (JSON.parse(row.granted_capabilities || '[]') as { kind: string }[]).map((c) => c.kind);

export function ownViewers(answers: { space: Space; plugins: PluginInstall[] }[]): OwnViewer[] {
  const found = new Map<string, OwnViewer>();
  for (const { space, plugins } of answers)
    for (const row of plugins) {
      const manifest = pluginManifest(row);
      const viewers = manifest.contributes.viewers ?? [];
      if (manifest.invalid || row.enabled !== 1 || !viewers.length || !manifest.capabilities.some((c) => c.kind === 'item:read')) continue;
      const everyone = row.principal === 'space';
      const viewer: OwnViewer = {
        id: row.id,
        space,
        everyone,
        manifest,
        title: manifest.name,
        match: viewers.flatMap((v) => v.match),
        kinds: JSON.parse(row.used_for_json || '[]') as string[],
        hosts: manifest.capabilities.flatMap((c) => (c.kind === 'net:fetch' ? (c.hosts ?? []) : [])),
        asksToSave: !everyone && manifest.capabilities.some((c) => c.kind === 'item:write'),
        saves: !everyone && manifest.capabilities.some((c) => c.kind === 'item:write') && granted(row).includes('item:write'),
        row,
      };
      // Added in two spaces, it is one viewer: the newer.
      const key = everyone ? `${space.site.slug} ${row.plugin_id}` : row.plugin_id;
      if ((found.get(key)?.row.updated_at ?? '') < row.updated_at) found.set(key, viewer);
    }
  return [...found.values()].sort((a, b) => a.title.localeCompare(b.title));
}

// The kinds that had a viewer of one's own the last time, so that only those wait to hear whether they still do.
const KNOWN = 'canopy.v2.viewer-kinds';
const known = (): string[] => {
  try {
    const kinds: unknown = JSON.parse(localStorage.getItem(KNOWN) ?? '[]');
    return Array.isArray(kinds) ? kinds.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
};
function remember(kinds: string[]) {
  try {
    const now = JSON.stringify([...new Set(kinds)].sort());
    if (localStorage.getItem(KNOWN) !== now) localStorage.setItem(KNOWN, now);
  } catch {
    // Without it the first look at such a file shows the built-in viewer for a moment.
  }
}

/** Everything the person has added, in all their spaces. */
export function useOwnViewers() {
  const spaces = useContext(AllSpaces);
  const answers = useReads(spaces, reads.listPlugins({}));
  const loading = answers.some((a) => a.loading && !a.data);
  const viewers = useMemo(
    () => ownViewers(answers.flatMap((a) => (a.data?.plugins ? [{ space: a.space, plugins: a.data.plugins }] : []))),
    [answers.map((a) => a.space.site.slug + ' ' + JSON.stringify(a.data?.plugins?.map((p) => [p.id, p.updated_at, p.enabled, p.used_for_json, p.granted_capabilities]))).join('\n')],
  );
  useEffect(() => {
    // Of a space that did not answer nothing is known, so what was known stays.
    if (!loading && !answers.some((a) => a.error)) remember(viewers.flatMap((v) => v.kinds));
  }, [loading, viewers]);
  return { viewers, loading, answers };
}
const mayHaveOwn = (kind: string) => known().includes(kind);
/** Those that can show this file, in this space. */
export const fitting = (viewers: OwnViewer[], file: Named, space: Space) => viewers.filter((v) => (!v.everyone || v.space === space) && takes(v.match, file));

/**
 * Which of them shows this file: what was picked for it, then what is always used for its kind. Where Canopy has
 * nothing (`builtIn`), one that can. None: Canopy's own. `waiting`: there may be one, which is not known yet.
 */
export function useChosen(space: Space, file: Named & { id: string }, builtIn: string | undefined, can: (viewer: OwnViewer) => boolean = () => true) {
  const { viewers, loading } = useOwnViewers();
  const picked = usePicked(file.id);
  const kind = kindOf(file);
  const own = fitting(viewers, file, space).filter(can);
  const used = own.filter((v) => v.kinds.includes(kind));
  const chosen =
    builtIn && picked === builtIn ? undefined : (own.find((v) => v.id === picked) ?? used.find((v) => !v.everyone) ?? used[0] ?? (builtIn ? undefined : own[0]));
  return { chosen, waiting: !chosen && loading && (!builtIn || mayHaveOwn(kind)) };
}

/** Gives a kind to one viewer, or back to Canopy's own, wherever it was before. */
export async function always(kinds: string[], viewer: OwnViewer | undefined, all: OwnViewer[]) {
  const touched = new Set<Space>();
  // First to the new one: were the rest to fail, the kinds would have two and not none.
  if (viewer && kinds.some((k) => !viewer.kinds.includes(k))) {
    await setViewerKinds(viewer.id, [...new Set([...viewer.kinds, ...kinds])], viewer.space.site.slug);
    touched.add(viewer.space);
  }
  for (const other of all) {
    if (other.id === viewer?.id || other.everyone !== (viewer?.everyone ?? other.everyone) || !other.kinds.some((k) => kinds.includes(k))) continue;
    await setViewerKinds(other.id, other.kinds.filter((k) => !kinds.includes(k)), other.space.site.slug);
    touched.add(other.space);
  }
  for (const space of touched) space.refresh();
}
export async function letSave(viewer: OwnViewer, on: boolean) {
  await setViewerKinds(viewer.id, viewer.kinds, viewer.space.site.slug, on);
  viewer.space.refresh();
}
export async function removeViewer(viewer: OwnViewer) {
  await removePlugin(viewer.id, viewer.space.site.slug);
  viewer.space.refresh();
}

// The viewer picked for one file, until the page is left: `Open with` without `always`.
const picks = new Map<string, string>();
const hearing = new Set<() => void>();
export function pick(fileId: string, viewerId: string) {
  picks.set(fileId, viewerId);
  hearing.forEach((tell) => tell());
}
const usePicked = (fileId: string) =>
  useSyncExternalStore(
    (tell) => {
      hearing.add(tell);
      return () => hearing.delete(tell);
    },
    () => picks.get(fileId),
  );
