import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Icon, Input, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, cn } from '@canopy/ui';
import { setImageViewerEnabled, viewerRegistry } from './image-viewer';
import { peopleAccess, pluginSource, savePlugin, togglePlugin, removePlugin, importGithubPlugin, importNpmPlugin } from './api';
import { catalogMatchesSearch, pluginCatalog } from './plugin-catalog';
import { SandboxPlugin } from './sandbox-plugin';
import { PluginAiHandoff } from './plugin-ai-handoff';
import { useUnsavedDraft, confirmDiscardDrafts } from './drafts';
import type { PluginInstall } from './api';
import { effectivePlugins, installedPluginMatchesSearch, installedViewerMatchesSearch, refreshPlugins, useInstalledPlugins, pluginManifest } from './installed-plugins';
import { installedPluginManifest } from '@canopy/scope-drive/spec/model';
import { resolveZipBytes } from '@canopy/plugin-sources/zip';
import type { PluginProvenance } from './api';
function validateManifest(text: string) {
  if (!text.trim()) return { manifest: null, error: null };
  try {
    const result = installedPluginManifest.safeParse(JSON.parse(text));
    if (result.success) return { manifest: result.data, error: null };
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return { manifest: null, error: `${path}${issue?.message ?? 'Invalid plugin manifest.'}` };
  } catch { return { manifest: null, error: 'Manifest must contain valid JSON.' }; }
}
/** What a capability lets a catalog plugin do, in the words shown before installing it. */
function capabilityText(cap: { kind: string; hosts?: string[] }): string {
  if (cap.kind === 'item:read') return 'Read the file you open with it';
  if (cap.kind === 'item:write') return 'Save changes to that file';
  if (cap.kind === 'net:fetch') return cap.hosts?.length ? `Load code from ${cap.hosts.join(', ')}` : 'Make network requests';
  return cap.kind;
}
function catalogInstallStatus(row: PluginInstall, scope: string): string {
  if (pluginManifest(row).invalid) return `Needs repair ${scope}`;
  return `${row.enabled ? 'Enabled' : 'Disabled'} ${scope}`;
}
/** Manage installed viewer contributions and bundled catalog entries. */
export function PluginManagement({ open, onOpenChange, onOpenApp, spaceName }: { open: boolean; onOpenChange: (open: boolean) => void; onOpenApp?: (id: string) => boolean | void; spaceName?: string }) {
  useSyncExternalStore(viewerRegistry.subscribe, viewerRegistry.snapshot);
  const [studioOpen, setStudioOpen] = useState(false);
  const studioRef = useRef<HTMLDetailsElement>(null);
  /** The catalog card whose install is awaiting confirmation, and for whom. */
  const [confirming, setConfirming] = useState<{ id: string; space: boolean } | null>(null);
  const [editingInstall, setEditingInstall] = useState<PluginInstall | null>(null);
  const plugins = useInstalledPlugins();
  const [manifest, setManifest] = useState('');
  const [source, setSource] = useState('');
  const manifestRead = useRef(0), sourceRead = useRef(0);
  const [studioError, setStudioError] = useState<string | null>(null);
  const [imported, setImported] = useState<{ manifest: string; source: string; provenance: PluginProvenance } | null>(null);
  const [githubRepo, setGithubRepo] = useState(''), [githubRef, setGithubRef] = useState(''), [githubPath, setGithubPath] = useState('');
  const [npmName, setNpmName] = useState(''), [npmVersion, setNpmVersion] = useState('');
  const manifestCheck = validateManifest(manifest);
  const [approved, setApproved] = useState(false);

  useUnsavedDraft(open && (!!manifest || !!source));
  const [forSpace, setForSpace] = useState(false);
  const updatingInstall = !!editingInstall && manifestCheck.manifest?.id === editingInstall.plugin_id &&
    (editingInstall.principal === 'space') === forSpace;
  useEffect(() => {setApproved(false);}, [manifest, source, forSpace]);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pluginsState, setPluginsState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  // Replacements need the current install list to identify the target and revision.
  const canChangeInstall = pluginsState === 'loaded' && !busy;
  const [loadRetry, setLoadRetry] = useState(0);
  useEffect(() => {
    if (!open) { setPluginsState('loading'); setError(null); setConfirming(null); return; }
    let alive = true;
    setPluginsState('loading');
    setError(null);
    setCanManage(false);
    refreshPlugins().then(() => { if (alive) setPluginsState('loaded'); }).catch(() => {
      if (alive) { setPluginsState('failed'); setError('Could not load installed plugins.'); }
    });
    peopleAccess().then(result => { if (alive) setCanManage(result.canManage); }).catch(() => {});
    return () => { alive = false; };
  }, [open, loadRetry]);
  const change = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    let applied = false;
    try {
      if (await action() === false) return;
      applied = true;
      await refreshPlugins();
    } catch (error) {
      if (applied) {
        setPluginsState('failed');
        setError('The plugin change was sent, but the installed list could not refresh. Retry the list before making another change.');
      } else setError(error instanceof Error ? error.message || 'Could not update this plugin.' : String(error));
    } finally { setBusy(false); }
  };
  const editSource = async (row: PluginInstall) => {
    if (!confirmDiscardDrafts()) return;
    const manifestToken = ++manifestRead.current, sourceToken = ++sourceRead.current;
    setBusy(true); setError(null);
    try {
      const loaded = await pluginSource(row.id, row.updated_at);
      if (manifestRead.current !== manifestToken || sourceRead.current !== sourceToken) return;
      const parsed = pluginManifest(loaded);
      setEditingInstall(loaded);
      setApproved(false);
      setManifest(parsed.invalid ? loaded.manifest_json : JSON.stringify(parsed, null, 2));
      setSource(loaded.source);
      setForSpace(loaded.principal === 'space');
      setStudioError(null);
      setStudioOpen(true);
    } catch (error) {
      if (manifestRead.current === manifestToken && sourceRead.current === sourceToken)
        setError(error instanceof Error ? error.message || 'Could not load plugin source.' : String(error));
    } finally { setBusy(false); }
  };
  const [query, setQuery] = useState('');
  const [installScope, setInstallScope] = useState<'all' | 'personal' | 'space'>('all');
  const [category, setCategory] = useState('All');
  const categories = ['All', ...new Set(pluginCatalog.map(entry => entry.category))];
  const enabled = viewerRegistry.has('image-viewer');
  const installed = viewerRegistry.list();
  const activeRuntimeViewers = effectivePlugins(plugins)
    .filter(row => row.enabled === 1)
    .flatMap(row => {
      const manifest = pluginManifest(row);
      return (manifest.contributes.viewers ?? []).map(viewer => ({ row, viewer, name: manifest.name }));
    })
    .filter(({ row, viewer }) => installedViewerMatchesSearch(row, viewer, query));
  const visibleBuiltInViewers = installed.filter(plugin => `${plugin.pluginId} ${plugin.id}`.toLowerCase().includes(query.toLowerCase()));
  const visiblePlugins = plugins.filter(row =>
    (installScope === 'all' || (row.principal === 'space') === (installScope === 'space')) && installedPluginMatchesSearch(row, query));
  const launchableIds = new Set(effectivePlugins(plugins).filter(row => row.enabled === 1 && !!pluginManifest(row).contributes.detailView).map(row => row.id));
  const available = pluginCatalog.filter(entry =>
    (category === 'All' || entry.category === category) &&
    catalogMatchesSearch(entry, query),
  );
  const showImageViewer = (category === 'All' || category === 'Viewers') && 'image viewer'.includes(query.toLowerCase());
  const reviewCatalog = (entry: (typeof pluginCatalog)[number], targetSpace: boolean) => {
    if (!confirmDiscardDrafts()) return;
    manifestRead.current++; sourceRead.current++;
    setStudioError(null);
    setApproved(false);
    setEditingInstall(null);
    setImported(null);
    setManifest(JSON.stringify(entry.manifest, null, 2));
    setSource(entry.source);
    setForSpace(targetSpace);
    setStudioOpen(true);
    requestAnimationFrame(() => studioRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }));
  };
  /**
   * A card offers an install only once the list is known, so it never hides an existing one.
   * A space install already reaches you, so it also retires the personal Install.
   */
  const canInstallCatalog = (id: string, targetSpace: boolean) => pluginsState === 'loaded' && (!targetSpace || canManage) &&
    !plugins.some(row => row.plugin_id === id && (targetSpace ? row.principal === 'space' : true));
  /**
   * An install keeps the manifest and source it was saved with, so a catalog plugin installed
   * before the bundle changed never picks the change up. Catalog installs are not marked as
   * such (only signed imports record provenance), so this keys on the catalog's plugin ID.
   */
  const [bundledDigests, setBundledDigests] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    void Promise.all(pluginCatalog.map(async entry => [entry.manifest.id, [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(entry.source)))].map(byte => byte.toString(16).padStart(2, '0')).join('')] as const))
      .then(pairs => { if (alive) setBundledDigests(Object.fromEntries(pairs)); }, () => {});
    return () => { alive = false; };
  }, []);
  const isOutdated = (row: PluginInstall, entry: (typeof pluginCatalog)[number]) =>
    row.manifest_json !== JSON.stringify(installedPluginManifest.parse(entry.manifest)) ||
    (!!row.source_sha256 && !!bundledDigests[entry.manifest.id] && row.source_sha256 !== bundledDigests[entry.manifest.id]);
  const updateCatalog = (row: PluginInstall, entry: (typeof pluginCatalog)[number]) => {
    const parsed = installedPluginManifest.parse(entry.manifest);
    if (!window.confirm(`Update ${parsed.name} ${row.principal === 'space' ? `for everyone in ${spaceName ?? 'this space'}` : 'for you'} to the bundled version? It will be able to: ${parsed.capabilities.map(capabilityText).join('; ') || 'nothing'}.`)) return;
    void change(() => savePlugin(parsed, entry.source, row.updated_at, row.principal === 'space', parsed.capabilities,
      { kind: 'bundled', ref: `@canopy/catalog/${parsed.id}`, resolved: parsed.version }));
  };
  const uninstall = (row: PluginInstall) => {
    const name = pluginManifest(row).name;
    if (window.confirm(row.principal === 'space' ? `Uninstall ${name} for everyone in ${spaceName ?? 'this space'}?` : `Uninstall ${name} for you?`)) void change(() => removePlugin(row.id));
  };
  const installCatalog = (entry: (typeof pluginCatalog)[number], targetSpace: boolean) => void change(async () => {
    const parsed = installedPluginManifest.parse(entry.manifest);
    const previous = plugins.find(row => row.plugin_id === parsed.id && (row.principal === 'space') === targetSpace);
    // The card hides installs that exist; if one appeared meanwhile, ask as Studio does before replacing its source.
    if (previous && !window.confirm(`Replace ${parsed.name} ${targetSpace ? `in ${spaceName ?? 'this space'}` : 'for you'} and its source?`)) return false;
    await savePlugin(parsed, entry.source, previous?.updated_at ?? null, targetSpace, parsed.capabilities,
      { kind: 'bundled', ref: `@canopy/catalog/${parsed.id}`, resolved: parsed.version });
    setConfirming(null);
  });
  const readLocalFile = async (file: File | undefined, target: 'manifest' | 'source') => {
    if (!file) return;
    if ((target === 'manifest' ? manifest : source) && !confirmDiscardDrafts()) return;
    const counter = target === 'manifest' ? manifestRead : sourceRead;
    const token = ++counter.current;
    setStudioError(null);
    setApproved(false);
    if (file.size > 256_000) { setStudioError(`Plugin ${target} file is too large.`); return; }
    try {
      const contents = await file.text();
      if (counter.current !== token) return;
      setImported(null);
      if (target === 'manifest') setManifest(contents); else setSource(contents);
    } catch { if (counter.current === token) setStudioError(`Could not read plugin ${target} file.`); }
  };
  const close = () => {
    setEditingInstall(null);
    setManifest('');
    setSource('');
    manifestRead.current++; sourceRead.current++; setStudioError(null);
    setImported(null);
    setApproved(false);
    setForSpace(false);
    setStudioOpen(false);
    onOpenChange(false);
  };
  const handleOpenChange = (next: boolean) => {
    if (next) onOpenChange(true);
    else if (confirmDiscardDrafts()) close();
  };
  return <Dialog open={open} onOpenChange={handleOpenChange}><DialogContent className="max-h-[85vh] overflow-auto sm:max-w-[760px]">
    <DialogHeader><DialogTitle>Plugins</DialogTitle><DialogDescription>Install file viewers for yourself or for everyone in {spaceName ? `“${spaceName}”` : 'the current space'}. Review the access requested by each plugin before installing.</DialogDescription></DialogHeader>
    <Input aria-label="Find a plugin" placeholder="Find a plugin" value={query} onChange={event => { setQuery(event.target.value); setConfirming(null); }} />
    {error ? <p role="alert">{error}</p> : null}
    <div><h3 className="font-medium">Your plugins</h3><p className="text-xs text-muted-foreground">Installed for you or for everyone in {spaceName ?? 'this space'}.</p></div>
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Installed plugin scope">
      {([['all', 'All installs'], ['personal', 'Personal installs'], ['space', 'Space installs']] as const).map(([value, label]) =>
        <button key={value} type="button" aria-pressed={installScope === value} onClick={() => setInstallScope(value)}
          className={cn('rounded-full px-3 py-1 text-xs font-medium transition-colors', installScope === value ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/70')}>{label}</button>)}
    </div>
    {pluginsState === 'loading' ? <p role="status" className="text-sm text-muted-foreground">Loading installed plugins…</p> : null}
    {pluginsState === 'failed' ? <Button size="sm" variant="outline" onClick={() => setLoadRetry(value => value + 1)}>Retry installed plugins</Button> : null}
    {pluginsState === 'failed' && plugins.length ? <p className="text-xs text-muted-foreground">Showing the last plugin list. Changes are unavailable until it refreshes.</p> : null}
    {pluginsState !== 'loading' && visiblePlugins.length ? <div className="grid gap-3 sm:grid-cols-2">{visiblePlugins.map(row => {
      const manifest = pluginManifest(row);
      return <section key={row.id} className="flex min-w-0 flex-col gap-2.5 rounded-lg border p-3.5">
        <div className="flex items-start gap-3"><span className="grid size-10 shrink-0 place-items-center rounded-md bg-primary/10 text-primary"><Icon name={manifest.contributes.detailView ? 'plugin' : 'file-text'} size={20} /></span><div className="min-w-0 flex-1"><h4 className="truncate font-medium">{manifest.name}</h4><p className="text-xs text-muted-foreground">{row.principal === 'space' ? `Applied to ${spaceName ?? 'this space'}` : 'Installed for you'}</p></div><span className="rounded-full bg-secondary px-2 py-0.5 text-[11px]">{manifest.invalid ? 'Needs repair' : row.enabled ? 'Enabled' : 'Disabled'}</span></div>
        <p className="text-xs text-muted-foreground">Source: {row.source_kind ?? 'inline'} · {row.source_ref ?? 'Client-supplied JavaScript'} {row.resolved ?? ''}</p>
        {row.source_sha256 ? <details className="text-xs"><summary>Source fingerprint</summary><code className="break-all">{row.source_sha256}</code></details> : null}
        <p className="text-xs text-muted-foreground">Access: {manifest.capabilities.map(cap => cap.kind === 'net:fetch' ? `Network: ${cap.hosts?.join(', ')}` : cap.kind).join(', ') || 'None'}</p>
        {manifest.contributes.viewers?.length ? <p className="text-xs text-muted-foreground">Handles: {manifest.contributes.viewers.flatMap(viewer => viewer.match).join(', ')}</p> : null}
        <div className="mt-auto flex flex-wrap gap-1.5">
          <Button size="sm" disabled={!canChangeInstall || (row.principal === 'space' && !canManage) || (manifest.invalid && !row.enabled)} onClick={() => void change(() => togglePlugin(row.id, !row.enabled))}>{row.enabled ? 'Disable' : manifest.invalid ? 'Repair to enable' : 'Enable'}</Button>
          <Button size="sm" variant="outline" disabled={!canChangeInstall || (row.principal === 'space' && !canManage)} onClick={() => void editSource(row)}>Edit source</Button>
          {launchableIds.has(row.id) && onOpenApp ? <Button size="sm" variant="outline" disabled={pluginsState !== 'loaded'} onClick={() => { if (!confirmDiscardDrafts()) return; if (onOpenApp(row.id) !== false) close(); }}>Open app</Button> : null}
          <Button size="sm" variant="ghost" disabled={!canChangeInstall || (row.principal === 'space' && !canManage)} onClick={() => { if (window.confirm(`Remove ${manifest.name}?`)) void change(() => removePlugin(row.id)); }}>Remove</Button>
        </div>
      </section>;
    })}</div> : pluginsState === 'loaded' && !error && !busy ? <p className="rounded-lg border border-dashed p-5 text-center text-sm text-muted-foreground">{query || installScope !== 'all' ? 'No installed plugins match these filters.' : 'No plugins installed yet.'}</p> : null}
    <Button variant="outline" onClick={() => { if (!confirmDiscardDrafts()) return; manifestRead.current++; sourceRead.current++; setStudioError(null); setApproved(false); setEditingInstall(null); setManifest(JSON.stringify({id:'my-plugin',name:'My plugin',version:'0.1.0',capabilities:[{kind:'item:read'}],contributes:{viewers:[{id:'text',title:'Text',match:['text/*']}]}}, null, 2)); setSource('export default function render({container, file}) {\n  container.textContent = new TextDecoder().decode(file.bytes);\n}\n'); setForSpace(false); setStudioOpen(true); }}>Build a plugin</Button>
    <PluginAiHandoff />
    <details ref={studioRef} open={studioOpen} onToggle={event => setStudioOpen(event.currentTarget.open)}><summary>Plugin Studio · import or edit source</summary><p className="text-sm">Paste or choose canopy.json and its JavaScript entry source. Imported code cannot access your Canopy session. A plugin that can read a file can send its contents elsewhere, even without declared network hosts. Install only code you trust.</p>
      <div className="flex flex-wrap gap-3 text-sm">
        <label>Choose canopy.json <input type="file" accept=".json,application/json" aria-label="Choose plugin manifest file" onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void readLocalFile(file, 'manifest'); }} /></label>
        <label>Choose JavaScript <input type="file" accept=".js,.mjs,text/javascript" aria-label="Choose plugin source file" onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void readLocalFile(file, 'source'); }} /></label>
        <label>Choose plugin ZIP <input type="file" accept=".zip,application/zip" aria-label="Choose plugin ZIP file" onChange={event => {
          const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
          if (!file || ((manifest || source) && !confirmDiscardDrafts())) return;
          const manifestToken = ++manifestRead.current, sourceToken = ++sourceRead.current;
          setStudioError(null); setApproved(false);
          if (file.size > 8 * 1024 * 1024) { setStudioError('Plugin ZIP is too large.'); return; }
          void file.arrayBuffer().then(buffer => {
            const result = resolveZipBytes(new Uint8Array(buffer), {type:'zip',key:file.name});
            if (!('code' in result.entry) || result.entry.modules && Object.keys(result.entry.modules).length) throw new Error('This ZIP contains multiple JavaScript modules; import a bundled entry file instead.');
            const nextManifest = JSON.stringify(result.manifest,null,2), nextSource = result.entry.code;
            if (nextManifest.length > 256_000) throw new Error('Plugin manifest in this ZIP is too large.');
            if (nextSource.length > 256_000) throw new Error('Plugin source in this ZIP is too large.');
            if (manifestRead.current !== manifestToken || sourceRead.current !== sourceToken) return;
            setManifest(nextManifest); setSource(nextSource); setImported({manifest:nextManifest,source:nextSource,provenance:{kind:'zip',ref:file.name,resolved:result.version}}); setEditingInstall(null); setApproved(false); setStudioOpen(true);
          }).catch(error => { if (manifestRead.current === manifestToken && sourceRead.current === sourceToken) setStudioError(error instanceof Error ? error.message : 'Could not read plugin ZIP.'); });
        }} /></label>
      </div>
      {studioError ? <p role="alert" className="text-sm text-destructive">{studioError}</p> : null}
      <div className="space-y-2 rounded-lg border p-3 text-sm">
        <p className="font-medium">Import from public GitHub</p>
        <div className="grid gap-2 sm:grid-cols-3">
          <Input aria-label="GitHub repository" placeholder="owner/repository" value={githubRepo} onChange={event=>setGithubRepo(event.target.value)} />
          <Input aria-label="GitHub ref" placeholder="Branch or commit SHA (main)" value={githubRef} onChange={event=>setGithubRef(event.target.value)} />
          <Input aria-label="GitHub plugin folder" placeholder="Folder (optional)" value={githubPath} onChange={event=>setGithubPath(event.target.value)} />
        </div>
        <Button variant="outline" disabled={busy || !githubRepo.trim()} onClick={() => {
          if ((manifest || source) && !confirmDiscardDrafts()) return;
          const manifestToken = ++manifestRead.current, sourceToken = ++sourceRead.current;
          setBusy(true); setStudioError(null); setApproved(false);
          void importGithubPlugin(githubRepo.trim(),githubRef.trim(),githubPath.trim()).then(result => {
            if (manifestRead.current !== manifestToken || sourceRead.current !== sourceToken) return;
            const nextManifest=JSON.stringify(result.manifest,null,2);
            setManifest(nextManifest); setSource(result.source); setImported({manifest:nextManifest,source:result.source,provenance:result.provenance}); setEditingInstall(null); setApproved(false); setStudioOpen(true);
          }).catch(error => { if (manifestRead.current === manifestToken && sourceRead.current === sourceToken) setStudioError(error instanceof Error ? error.message : String(error)); }).finally(()=>setBusy(false));
        }}>Review GitHub plugin</Button>
      </div>
      <div className="space-y-2 rounded-lg border p-3 text-sm">
        <p className="font-medium">Import from npm</p>
        <div className="grid gap-2 sm:grid-cols-2">
          <Input aria-label="npm package" placeholder="@scope/package" value={npmName} onChange={event=>setNpmName(event.target.value)} />
          <Input aria-label="npm version or tag" placeholder="Version or tag (latest)" value={npmVersion} onChange={event=>setNpmVersion(event.target.value)} />
        </div>
        <Button variant="outline" disabled={busy || !npmName.trim()} onClick={() => {
          if ((manifest || source) && !confirmDiscardDrafts()) return;
          const manifestToken = ++manifestRead.current, sourceToken = ++sourceRead.current;
          setBusy(true); setStudioError(null); setApproved(false);
          void importNpmPlugin(npmName.trim(), npmVersion.trim()).then(result => {
            if (manifestRead.current !== manifestToken || sourceRead.current !== sourceToken) return;
            const nextManifest = JSON.stringify(result.manifest, null, 2);
            setManifest(nextManifest); setSource(result.source); setImported({manifest:nextManifest,source:result.source,provenance:result.provenance}); setEditingInstall(null); setApproved(false); setStudioOpen(true);
          }).catch(error => { if (manifestRead.current === manifestToken && sourceRead.current === sourceToken) setStudioError(error instanceof Error ? error.message : String(error)); }).finally(() => setBusy(false));
        }}>Review npm plugin</Button>
      </div>
      <label>Plugin manifest<textarea className="w-full rounded border p-2" aria-label="Plugin manifest" value={manifest} onChange={event => { manifestRead.current++; setStudioError(null); setApproved(false); setManifest(event.target.value); }} /></label>
      {manifestCheck.error ? <p role="alert" className="text-sm text-destructive">{manifestCheck.error}</p> : null}
      <label>Plugin source<textarea className="w-full rounded border p-2" aria-label="Plugin source" value={source} onChange={event => { sourceRead.current++; setStudioError(null); setApproved(false); setSource(event.target.value); }} /></label>
      {canManage ? <label><input type="checkbox" checked={forSpace} onChange={event => { setApproved(false); setForSpace(event.target.checked); }} />Install for everyone in {spaceName ?? 'this space'}</label> : null}
      {editingInstall && manifestCheck.manifest && !updatingInstall ? <p role="status" className="text-xs text-muted-foreground">Changing the plugin ID or install scope creates another install. {pluginManifest(editingInstall).name} will remain installed.</p> : null}
      <label className="block"><input type="checkbox" checked={approved} onChange={event => setApproved(event.target.checked)} />Approve the capabilities in this manifest, including added access. Read access lets the plugin share the opened file outside Canopy.</label>
      <Button disabled={!canChangeInstall || !manifestCheck.manifest || !source.trim() || !approved} onClick={() => void change(async () => { const parsed = manifestCheck.manifest!; const previous = plugins.find(row => row.plugin_id === parsed.id && (row.principal === 'space') === forSpace); if (previous && !window.confirm(`Replace ${parsed.name} ${forSpace ? `in ${spaceName ?? 'this space'}` : 'for you'} and its source?`)) return false; const revision = editingInstall?.plugin_id === parsed.id && (editingInstall.principal === 'space') === forSpace ? editingInstall.updated_at : previous?.updated_at ?? null; const bundled = pluginCatalog.find(entry => { const candidate = installedPluginManifest.safeParse(entry.manifest); return candidate.success && JSON.stringify(candidate.data) === JSON.stringify(parsed) && entry.source === source; }); const provenance = imported?.manifest === manifest && imported.source === source ? imported.provenance : bundled ? {kind:'bundled' as const,ref:`@canopy/catalog/${parsed.id}`,resolved:parsed.version} : undefined; await savePlugin(parsed, source, revision, forSpace, parsed.capabilities, provenance); setEditingInstall(null); setManifest(''); setSource(''); setImported(null); setApproved(false); })}>{updatingInstall ? 'Save plugin changes' : 'Install plugin'}</Button>
    </details>
    <div><h3 className="font-medium">Available plugins</h3><p className="text-xs text-muted-foreground">Browse bundled viewers and editors, then approve their access before installing.</p></div>
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="Plugin categories">{categories.map(value => <button key={value} type="button" aria-pressed={category === value} onClick={() => { setCategory(value); setConfirming(null); }} className={cn('rounded-full px-3 py-1 text-xs font-medium transition-colors', category === value ? 'bg-primary text-primary-foreground' : 'bg-secondary text-secondary-foreground hover:bg-secondary/70')}>{value}</button>)}</div>
    <div className="grid gap-3 sm:grid-cols-2">{available.map(entry => <section key={entry.manifest.id} aria-label={entry.manifest.name} className="flex min-w-0 flex-col gap-2.5 rounded-lg border p-3.5">
      <div className="flex items-start justify-between"><span className="grid size-11 place-items-center rounded-md" style={{ backgroundColor: `${entry.color}24`, color: entry.color }}><Icon name={entry.icon} size={20} /></span><span className="flex flex-wrap justify-end gap-1">{plugins.filter(row => row.plugin_id === entry.manifest.id).map(row => <span key={row.id} className="rounded-full bg-secondary px-2 py-0.5 text-[11px]">{catalogInstallStatus(row, row.principal === 'space' ? `in ${spaceName ?? 'this space'}` : 'for you')}</span>)}</span></div>
      <div><h4 className="font-medium">{entry.manifest.name}</h4><p className="text-xs text-muted-foreground">{entry.category}</p></div>
      <p className="flex-1 text-sm text-muted-foreground">{entry.manifest.description}</p>
      {confirming?.id === entry.manifest.id && canInstallCatalog(entry.manifest.id, confirming.space) ? <div role="group" aria-label={`Confirm ${entry.manifest.name}`} className="space-y-2 rounded-md border bg-secondary/40 p-2.5 text-sm">
        <p className="font-medium">Install {entry.manifest.name} {confirming.space ? `for everyone in ${spaceName ?? 'this space'}` : 'for you'}? It will be able to:</p>
        <ul className="list-disc pl-5">{entry.manifest.capabilities.map(cap => <li key={`${cap.kind}:${cap.hosts?.join(',') ?? ''}`}>{capabilityText(cap)}</li>)}</ul>
        <p className="text-xs text-muted-foreground">A plugin that can read a file can send its contents outside Canopy. Install only plugins you trust.</p>
        <div className="flex gap-2"><Button size="sm" disabled={!canChangeInstall} onClick={() => installCatalog(entry, confirming.space)}>Confirm install</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button></div>
      </div> : <><p className="text-xs text-muted-foreground">Access: {entry.manifest.capabilities.map(capabilityText).join('; ') || 'None'}. File-read plugins can share opened files outside Canopy.{entry.manifest.capabilities.some(cap => cap.kind === 'net:fetch') ? ' Listed hosts serve code that runs with the opened file.' : ''}</p>
      <div className="flex flex-wrap gap-2">
        {canInstallCatalog(entry.manifest.id, false) ? <Button disabled={busy} onClick={() => setConfirming({ id: entry.manifest.id, space: false })}>Install</Button> : null}
        {canInstallCatalog(entry.manifest.id, true) ? <Button variant="outline" disabled={busy} onClick={() => setConfirming({ id: entry.manifest.id, space: true })}>Install for everyone in {spaceName ?? 'this space'}</Button> : null}
        {plugins.filter(row => row.plugin_id === entry.manifest.id && (row.principal !== 'space' || canManage) && isOutdated(row, entry)).map(row => <Button key={`update:${row.id}`} disabled={!canChangeInstall} onClick={() => updateCatalog(row, entry)}>{row.principal === 'space' ? `Update for everyone in ${spaceName ?? 'this space'}` : 'Update'}</Button>)}
        {plugins.filter(row => row.plugin_id === entry.manifest.id && (row.principal !== 'space' || canManage)).map(row => <Button key={row.id} variant="outline" disabled={!canChangeInstall} onClick={() => uninstall(row)}>{row.principal === 'space' ? `Uninstall for everyone in ${spaceName ?? 'this space'}` : 'Uninstall'}</Button>)}
        <Button variant="ghost" aria-label={`View ${entry.manifest.name} source`} disabled={busy} onClick={() => reviewCatalog(entry, false)}>View source</Button></div></>}
    </section>)}</div>
    {showImageViewer ? <section aria-label="Image viewer" className="space-y-2 rounded border p-3">
      <h4 className="font-medium">Image viewer</h4><p className="text-sm">Preview images with zoom and keyboard controls.</p>
      <p className="text-xs text-muted-foreground">Built in · Trusted Canopy component · No editing</p>
      <p role="status">{enabled ? 'Enabled' : 'Disabled'}</p>
      <Button size="sm" variant="outline" onClick={() => setImageViewerEnabled(!enabled)}>{enabled ? 'Disable image viewer' : 'Enable image viewer'}</Button>
    </section> : null}
    {available.length === 0 && !showImageViewer ? <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">No available plugins match this search.</p> : null}
    <h3 className="font-medium">Active file viewers</h3>
    {visibleBuiltInViewers.length || activeRuntimeViewers.length ? <ul className="space-y-2">{visibleBuiltInViewers.map(plugin => <li key={`${plugin.pluginId}:${plugin.id}`} className="rounded border p-2">
      <p>{plugin.pluginId} / {plugin.id}</p><p className="text-xs text-muted-foreground">Handles: {plugin.match.join(', ')}</p>
    </li>)}{activeRuntimeViewers.map(({ row, viewer, name }) => <li key={`${row.id}:${viewer.id}`} className="rounded border p-2">
      <p>{viewer.title ?? name} <span className="text-xs text-muted-foreground">· {row.principal === 'space' ? 'This space' : 'For you'}</span></p>
      <p className="text-xs text-muted-foreground">Handles: {viewer.match.join(', ')}</p>
    </li>)}</ul> : <p>No optional viewers are enabled.</p>}
    <p className="text-xs text-muted-foreground">Preferences apply to this browser, including its other open tabs.</p>
  </DialogContent></Dialog>;
}
