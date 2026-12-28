import type { PluginInstall } from './api';
/** A "New → <label>" entry: a starter file the plugin's viewer then opens. */
export interface PluginCreator { id: string; label: string; icon?: string; defaultName: string; extension: string; mime?: string; template?: string }
export interface PluginManifest {
  id: string; name: string; version: string; description?: string;
  invalid?: boolean;
  capabilities: { kind: string; hosts?: string[] }[];
  contributes: { viewers?: { id: string; title?: string; match: string[]; fill?: boolean; stream?: boolean }[]; detailView?: { id: string; title: string }; creators?: PluginCreator[] };
}
const manifestCache = new WeakMap<PluginInstall, { source: string; value: PluginManifest }>();
export function pluginManifest(row: PluginInstall): PluginManifest {
  const cached = manifestCache.get(row);
  if (cached?.source === row.manifest_json) return cached.value;
  try {
    const value: unknown = JSON.parse(row.manifest_json);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const manifest = value as Record<string, unknown>;
      const contributes = manifest.contributes as Record<string, unknown> | undefined;
      if (typeof manifest.name === 'string'
        && (manifest.description === undefined || typeof manifest.description === 'string')
        && Array.isArray(manifest.capabilities) && manifest.capabilities.every(cap => cap && typeof cap.kind === 'string'
          && (cap.hosts === undefined || Array.isArray(cap.hosts) && cap.hosts.every((host: unknown) => typeof host === 'string')))
        && contributes && typeof contributes === 'object' && !Array.isArray(contributes)
        && (!contributes.viewers || Array.isArray(contributes.viewers) && contributes.viewers.every(viewer => viewer && typeof viewer.id === 'string' && (viewer.title === undefined || typeof viewer.title === 'string') && (viewer.fill === undefined || typeof viewer.fill === 'boolean') && (viewer.stream === undefined || typeof viewer.stream === 'boolean') && Array.isArray(viewer.match) && viewer.match.every((match: unknown) => typeof match === 'string')))
        && (!contributes.detailView || typeof contributes.detailView === 'object' && !Array.isArray(contributes.detailView) && typeof (contributes.detailView as Record<string, unknown>).id === 'string' && typeof (contributes.detailView as Record<string, unknown>).title === 'string')
        && (!contributes.creators || Array.isArray(contributes.creators) && contributes.creators.every(creator => creator && typeof creator.id === 'string' && typeof creator.label === 'string' && typeof creator.defaultName === 'string' && typeof creator.extension === 'string' && (creator.icon === undefined || typeof creator.icon === 'string') && (creator.mime === undefined || typeof creator.mime === 'string') && (creator.template === undefined || typeof creator.template === 'string')))) {
        const parsed = { ...manifest, id: typeof manifest.id === 'string' ? manifest.id : row.plugin_id, version: typeof manifest.version === 'string' ? manifest.version : '' } as PluginManifest;
        manifestCache.set(row, { source: row.manifest_json, value: parsed });
        return parsed;
      }
    }
  } catch { /* A damaged install still needs to be removable from the UI. */ }
  const invalid: PluginManifest = { id: row.plugin_id, name: `Invalid manifest: ${row.plugin_id}`, version: '', capabilities: [], contributes: {}, invalid: true };
  manifestCache.set(row, { source: row.manifest_json, value: invalid });
  return invalid;
}
