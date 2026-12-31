import { useRef, useState } from 'react';
import { resolveZipBytes } from '@canopy/plugin-sources/zip';
import { installedPluginManifest, MAX_VIEWER_BYTES } from '@canopy/scope-drive/spec/model';
import type { z } from 'zod';
import { importGithubPlugin, importNpmPlugin, keepViewer, type PluginProvenance } from '../../api';
import { pluginCatalog } from '../../plugin-catalog';
import { holdReload } from '../../updated';
import type { Space } from '../data';
import type { OwnViewer } from '../documents/viewers/own';
import { Modal } from '../ui';
import { why } from './why';

type Manifest = z.infer<typeof installedPluginManifest>;
type Found = {
  manifest: Manifest;
  source: string;
  provenance: PluginProvenance;
  /** For one from a site: the space the server vouches for it in, and how to have it vouched for in another. */
  site?: { slug: string; fetch: (slug: string) => Promise<Found> };
};

/** Those that show what Canopy cannot by itself, or show it better. */
const READY = [
  { id: 'eml-viewer', title: 'Mail', about: 'Reads a saved mail (.eml): who, when, the text and what was attached.' },
  { id: 'univer-office', title: 'Spreadsheets', about: 'Excel, OpenDocument and CSV, with sheets and formatting. To look at, not to change.' },
  { id: 'locked-notes', title: 'Locked notes', about: 'Text files locked with a password (.locked), opened and saved only in your browser. A lost password cannot be recovered.' },
  { id: 'code-editor', title: 'Code', about: 'Source code in colour, in dozens of languages.' },
].flatMap((one) => pluginCatalog.filter((e) => e.manifest.id === one.id).map((e) => ({ ...e, ...one })));

function checked(manifest: unknown, source: string, provenance: PluginProvenance): Found {
  const read = installedPluginManifest.safeParse(manifest);
  if (!read.success) {
    const { path, message } = read.error.issues[0]!;
    throw new Error(`Its description (canopy.json) is not right: ${path.join('.') || 'the whole'}: ${message}`);
  }
  if (!read.data.contributes.viewers?.length) throw new Error('This plugin shows no files, so it is not a viewer.');
  if (!read.data.capabilities.some((c) => c.kind === 'item:read')) throw new Error('This viewer does not ask to read files, so it could show nothing.');
  if (!source.trim()) throw new Error('The code is empty.');
  if (new Blob([source]).size > MAX_VIEWER_BYTES) throw new Error('A viewer may be up to 5 MB.');
  return { manifest: read.data, source, provenance };
}

/** A zip, or a manifest and its code side by side. A lone script says nothing about itself: that is asked for. */
async function fromFiles(files: File[]): Promise<Found | { script: string; name: string }> {
  const large = files.find((f) => f.size > 8 * 1024 * 1024);
  if (large) throw new Error(`${large.name} is too large.`);
  const zip = files.find((f) => /\.zip$/i.test(f.name));
  if (zip) {
    const read = resolveZipBytes(new Uint8Array(await zip.arrayBuffer()), { type: 'zip', key: zip.name });
    if (!('code' in read.entry) || (read.entry.modules && Object.keys(read.entry.modules).length)) throw new Error('The code is in several files. Bundle it into one first.');
    return checked(read.manifest, read.entry.code, { kind: 'zip', ref: zip.name, resolved: read.version });
  }
  const script = files.find((f) => /\.m?js$/i.test(f.name));
  if (!script) throw new Error('Choose a .zip, or a .js file.');
  const about = files.find((f) => /\.json$/i.test(f.name));
  const source = await script.text();
  if (!about) return { script: source, name: script.name };
  let manifest: unknown;
  try {
    manifest = JSON.parse(await about.text());
  } catch {
    throw new Error(`${about.name} could not be read.`);
  }
  return checked(manifest, source, { kind: 'inline', ref: script.name, resolved: '' });
}
/** `owner/repo`, a link to it, or a link to a folder in it. */
export function repository(text: string): { repo: string; ref?: string; path?: string } | undefined {
  const found = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/\s]+)(?:\/(.+?))?)?\/?$/i.exec(text.trim());
  return found ? { repo: found[1]!, ref: found[2], path: found[3]?.replace(/\/canopy\.json$/, '') } : undefined;
}
const asId = (name: string) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export default function AddViewer({ spaces, current, viewers, onClose }: { spaces: Space[]; current?: Space; viewers: OwnViewer[]; onClose: () => void }) {
  const [found, setFound] = useState<Found>();
  const [script, setScript] = useState<{ script: string; name: string }>();
  const [site, setSite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const files = useRef<HTMLInputElement>(null);
  const work = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    fail('');
    const letGo = holdReload();
    try {
      await task();
    } catch (e) {
      fail(why(e));
    } finally {
      letGo();
      setBusy(false);
    }
  };
  const close = () => !busy && onClose();
  const review = (what: Found) => {
    setScript(undefined);
    setFound(what);
  };
  if (found) return <Review key={found.manifest.id} {...{ found, spaces, current, viewers, busy, error, work }} back={() => { setFound(undefined); fail(''); }} onClose={close} done={onClose} />;
  return (
    <Modal title="Add a viewer" onClose={close}>
      <div className="add-viewer">
        {script ? (
          <About script={script} back={() => setScript(undefined)} go={(manifest) => void work(async () => review(checked(manifest, script.script, { kind: 'inline', ref: script.name, resolved: '' })))} />
        ) : (
          <>
            <section aria-labelledby="add-ready">
              <h3 id="add-ready">Ready to add</h3>
              <ul>
                {READY.map((e) => (
                  <li key={e.manifest.id}>
                    <div>
                      <strong>{e.title}</strong>
                      <small>{e.about}</small>
                    </div>
                    <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => void work(async () => review(checked({ ...e.manifest, name: e.title, description: e.about }, e.source, { kind: 'bundled', ref: 'Canopy', resolved: '' })))}>
                      {viewers.some((v) => v.row.plugin_id === e.manifest.id) ? 'Add again' : 'Add'}
                      <span className="wa-visually-hidden">{e.title}</span>
                    </wa-button>
                  </li>
                ))}
              </ul>
            </section>
            <section aria-labelledby="add-file">
              <h3 id="add-file">From your computer</h3>
              <p className="muted">A .zip with canopy.json and its code, or just the code as one .js file.</p>
              <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => files.current?.click()}>
                Choose files
              </wa-button>
              <input
                ref={files}
                hidden
                multiple
                type="file"
                accept=".zip,.js,.mjs,.json"
                aria-label="Files of the viewer"
                onChange={(e) => {
                  const chosen = Array.from(e.currentTarget.files ?? []);
                  e.currentTarget.value = '';
                  if (chosen.length)
                    void work(async () => {
                      const read = await fromFiles(chosen);
                      if ('script' in read) setScript(read);
                      else review(read);
                    });
                }}
              />
            </section>
            <form
              aria-labelledby="add-site"
              onSubmit={(e) => {
                e.preventDefault();
                void work(async () => {
                  const npm = /^npm:(\S+?)(?:@([^@/\s]+))?$/.exec(site.trim());
                  const at = npm ? undefined : repository(site);
                  if (!npm && !at) throw new Error('Write owner/repository, a link to GitHub, or npm:package.');
                  const fetch = async (slug: string): Promise<Found> => {
                    const read = npm ? await importNpmPlugin(npm[1]!, npm[2], slug) : await importGithubPlugin(at!.repo, at!.ref, at!.path, slug);
                    return { ...checked(read.manifest, read.source, read.provenance), site: { slug, fetch } };
                  };
                  review(await fetch((current ?? spaces[0])!.site.slug));
                });
              }}
            >
              <h3 id="add-site">From GitHub or npm</h3>
              <div className="tools">
                <input type="text" aria-labelledby="add-site" placeholder="owner/repository or npm:package" autoComplete="off" spellCheck={false} value={site} onChange={(e) => setSite(e.currentTarget.value)} />
                <wa-button type="submit" size="small" appearance="outlined" disabled={busy || !site.trim() || !spaces.length}>
                  {busy ? 'Fetching…' : 'Fetch'}
                </wa-button>
              </div>
            </form>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </Modal>
  );
}

/** What a script does not say about itself. */
function About({ script, back, go }: { script: { name: string }; back: () => void; go: (manifest: unknown) => void }) {
  const [name, setName] = useState(() => script.name.replace(/\.m?js$/i, '').replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase()));
  const [kinds, setKinds] = useState('');
  const match = kinds.split(/[\s,;]+/).filter(Boolean).map((k) => (k.includes('/') || k.startsWith('.') ? k : '.' + k).toLowerCase());
  return (
    <form
      className="viewer-about"
      onSubmit={(e) => {
        e.preventDefault();
        go({ id: asId(name) || 'my-viewer', name: name.trim(), version: '1', capabilities: [{ kind: 'item:read' }], contributes: { viewers: [{ id: 'view', match, fill: true }] } });
      }}
    >
      <p className="muted">{script.name} says nothing about itself.</p>
      <label>
        Name
        <input type="text" required maxLength={100} value={name} onChange={(e) => setName(e.currentTarget.value)} />
      </label>
      <label>
        Kinds of file it shows
        <input type="text" required placeholder=".dwg, .dxf" value={kinds} onChange={(e) => setKinds(e.currentTarget.value)} />
      </label>
      <div className="dialog-actions">
        <wa-button onClick={back}>Back</wa-button>
        <wa-button type="submit" variant="brand" disabled={!name.trim() || !match.length}>
          Next
        </wa-button>
      </div>
    </form>
  );
}

type ReviewProps = { found: Found; spaces: Space[]; current?: Space; viewers: OwnViewer[]; busy: boolean; error: string; work: (task: () => Promise<void>) => Promise<void>; back: () => void; onClose: () => void; done: () => void };
/** What it is, what it may do, and where it is kept. Nothing is added before this is agreed to. */
function Review({ found, spaces, current, viewers, busy, error, work, back, onClose, done }: ReviewProps) {
  const { manifest, source, provenance } = found;
  const before = viewers.find((v) => v.row.plugin_id === manifest.id && !v.everyone);
  const [slug, setSlug] = useState((before?.space ?? current ?? spaces[0])?.site.slug ?? '');
  const asksToSave = manifest.capabilities.some((c) => c.kind === 'item:write');
  const [maySave, letSave] = useState(!!before?.saves);
  const hosts = manifest.capabilities.flatMap((c) => (c.kind === 'net:fetch' ? c.hosts : []));
  const match = manifest.contributes.viewers!.flatMap((v) => v.match);
  const plays = manifest.contributes.viewers!.some((v) => v.stream);
  const space = before?.space ?? spaces.find((s) => s.site.slug === slug);
  return (
    <Modal title={`${before ? 'Replace' : 'Add'} ${manifest.name}`} onClose={onClose}>
      <div className="add-viewer review">
        {manifest.description && <p>{manifest.description}</p>}
        <dl>
          <dt>Shows</dt>
          <dd>{match.join(', ')}</dd>
          <dt>Is given</dt>
          <dd>The file you open with it, and nothing else. It cannot see your sign-in or other documents.</dd>
          <dt>Network</dt>
          <dd>{hosts.length ? `Fetches from ${hosts.join(', ')}. What is in the file could be sent there too, so add it only if you trust who made it.` : 'None. What it is shown stays here.'}</dd>
          {asksToSave && (
            <>
              <dt>Changes</dt>
              <dd>
                <label className="may-save">
                  <input type="checkbox" checked={maySave} disabled={busy} onChange={(e) => letSave(e.currentTarget.checked)} />
                  <span>Let it save the files you open with it</span>
                </label>
                <small>For text files. Each save is a new version, and those before it stay in History.</small>
              </dd>
            </>
          )}
          {plays && (
            <>
              <dt>Large files</dt>
              <dd>Plays them from an address. For a file kept only in your own storage it is a link to that one file there, which runs out in minutes.</dd>
            </>
          )}
          <dt>From</dt>
          <dd>{provenance.ref}</dd>
        </dl>
        {!before && spaces.length > 1 && (
          <label>
            Keep it in
            <select value={slug} disabled={busy} onChange={(e) => setSlug(e.currentTarget.value)}>
              {spaces.map((s) => (
                <option key={s.site.slug} value={s.site.slug}>
                  {s.site.name}
                </option>
              ))}
            </select>
            <small>It works in all your spaces, and goes away with this one.</small>
          </label>
        )}
        {before && <p className="muted">You have version {before.manifest.version || '?'} already. This one, {manifest.version}, takes its place.</p>}
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <wa-button disabled={busy} onClick={back}>
            Back
          </wa-button>
          <wa-button
            variant="brand"
            disabled={busy || !space}
            onClick={() =>
              void work(async () => {
                const kept = found.site && found.site.slug !== space!.site.slug ? await found.site.fetch(space!.site.slug) : found;
                if (kept.source !== source || JSON.stringify(kept.manifest) !== JSON.stringify(manifest)) throw new Error('It has changed since you looked. Go back and fetch it again.');
                await keepViewer({ manifest, source, acceptCapabilities: manifest.capabilities.filter((c) => c.kind !== 'item:write' || maySave), provenance: kept.provenance, expectedRevision: before?.row.updated_at ?? null }, space!.site.slug);
                space!.refresh();
                done();
              })
            }
          >
            {busy ? 'Adding…' : before ? 'Replace' : 'Add'}
          </wa-button>
        </div>
      </div>
    </Modal>
  );
}
