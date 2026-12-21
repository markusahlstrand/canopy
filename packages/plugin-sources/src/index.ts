import type { PluginEntry, PluginManifest, PluginSourceRef, ResolvedPlugin } from "@canopy/core";
import { plainPath } from "./plain-path";
import { effectiveZipLimits, type ZipLimits } from "./zip-limits";
import { normalizeNpmRegistry, readNpmTarball } from "./npm-tarball";
export { normalizeNpmRegistry };

const encodePath = (p: string) => p.split("/").filter(Boolean).map(encodeURIComponent).join("/");

async function fetchJson<T>(url: string, maxBytes?: number, options: {headers?: Record<string,string>; label?: string; fetcher?: typeof fetch} = {}): Promise<T> {
  const res = await (options.fetcher ?? fetch)(url, { headers: { "User-Agent": "canopy", ...options.headers } });
  if (!res.ok) throw new Error(`fetch ${url} → ${res.status}`);
  if (maxBytes === undefined) return (await res.json()) as T;
  const label = options.label ?? "plugin manifest";
  if (Number(res.headers.get("content-length")) > maxBytes) throw new Error(`${label} exceeds size limit`);
  if (!res.body) throw new Error(`${label} has no body`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error(`${label} exceeds size limit`); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as T;
}

// ── GitHub: repo folder with a canopy.json + entry module (public repos) ──────

function ghBase(repo: string, ref: string, path: string) {
  const [owner, name] = repo.split("/");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(repo) || !plainPath(repo)) throw new Error("invalid GitHub repository");
  if (!plainPath(ref)) throw new Error("invalid GitHub ref");
  if (path && !plainPath(path)) throw new Error("invalid GitHub plugin path");
  const dir = path;
  const raw = (file: string) => {
    if (typeof file !== "string" || !plainPath(file)) throw new Error("GitHub entry must be a plain relative file path");
    return `https://raw.githubusercontent.com/${owner}/${name}/${encodeURIComponent(ref)}/${encodePath([dir, file].filter(Boolean).join("/"))}`;
  };
  return { raw };
}

async function githubCommit(ref: Extract<PluginSourceRef, { type: "github" }>, opts: ResolveOptions): Promise<string> {
  const gitRef = ref.ref || "main";
  ghBase(ref.repo, gitRef, ref.path ?? "");
  if (/^[a-f0-9]{40}$/i.test(gitRef)) return gitRef.toLowerCase();
  const url = `https://api.github.com/repos/${ref.repo}/commits/${encodeURIComponent(gitRef)}`;
  const headers: Record<string, string> = { "User-Agent": "canopy", Accept: "application/vnd.github.sha" };
  if (opts.githubToken) headers.Authorization = `Bearer ${opts.githubToken}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
      const reset = res.headers.get("x-ratelimit-reset");
      const delay = res.headers.get("retry-after");
      throw new Error(`GitHub rate limit reached (${res.status}); retry ${delay ? `after ${delay} seconds` : reset ? `after Unix time ${reset}` : "later"}`);
    }
    throw new Error(`fetch ${url} → ${res.status}`);
  }
  const commit = (await res.text()).trim();
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error("GitHub ref did not resolve to a commit SHA");
  return commit.toLowerCase();
}

async function resolveGithub(ref: Extract<PluginSourceRef, { type: "github" }>, opts: ResolveOptions): Promise<ResolvedPlugin> {
  const commit = await githubCommit(ref, opts);
  const { raw } = ghBase(ref.repo, commit, ref.path ?? "");
  const manifest = await fetchJson<PluginManifest>(raw("canopy.json"), 64 * 1024);
  const entry: PluginEntry = { url: raw(manifest.entry ?? "index.js") };
  return { manifest, entry, version: commit, source: ref, resolvedSource: { ...ref, ref: commit } };
}

// ── npm: registry version + integrity-verified package archive ────────────────

interface NpmMeta {
  "dist-tags": Record<string, string>;
  versions: Record<string, {dist?: {tarball?: string; integrity?: string}}>;
}

async function npmRegistryVersion(name: string, version?: string, checkingUpdate = false, fetcher: typeof fetch = fetch, registry?: string) {
  // Names are URL path data, never query/fragment syntax or traversal segments.
  if (name.length > 214 || !/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/.test(name)) {
    throw new Error(`Invalid npm package name: ${name}`);
  }
  const meta = await fetchJson<NpmMeta>(`${normalizeNpmRegistry(registry)}/${name}`, 4 * 1024 * 1024, {
    headers: {Accept: 'application/vnd.npm.install-v1+json'}, label: 'npm registry metadata', fetcher,
  });
  // Exact pins can discover newer latest releases. Tag installs stay on their
  // channel, so a prerelease install is not offered stable latest as a downgrade.
  const requested = checkingUpdate && version !== undefined && Object.hasOwn(meta.versions, version)
    ? "latest" : version ?? "latest";
  if (Object.hasOwn(meta.versions, requested)) return {version: requested, details: meta.versions[requested]!};
  const resolved = Object.hasOwn(meta["dist-tags"], requested) ? meta["dist-tags"][requested] : undefined;
  if (typeof resolved === "string" && Object.hasOwn(meta.versions, resolved)) return {version: resolved, details: meta.versions[resolved]!};
  throw new Error(`${name}: npm version or tag "${requested}" is unavailable`);
}

async function npmResolveVersion(name: string, version?: string, checkingUpdate = false, opts: ResolveOptions = {}): Promise<string> {
  return (await npmRegistryVersion(name, version, checkingUpdate, opts.fetch, opts.npmRegistry)).version;
}

async function resolveNpm(ref: Extract<PluginSourceRef, { type: "npm" }>, opts: ResolveOptions): Promise<ResolvedPlugin> {
  const {version, details} = await npmRegistryVersion(ref.name, ref.version, false, opts.fetch, opts.npmRegistry);
  const {tarball, integrity} = details.dist ?? {};
  if (!tarball || !integrity) throw new Error(`${ref.name}@${version} has no verified npm archive.`);
  const {manifest, source} = await readNpmTarball(tarball, integrity, opts.fetch ?? fetch, opts.npmRegistry);
  return { manifest: {...manifest, version}, entry: {code: source}, version, integrity, source: ref,
    resolvedSource: {...ref, version} };
}

// ── zip: unpacked archive (manifest + inline code) ────────────────────────────
// The unpacking itself is in ./zip: it needs fflate, whose tables are built at import.
export { DEFAULT_ZIP_LIMITS, type ZipLimits } from "./zip-limits";

// ── unified API ───────────────────────────────────────────────────────────────

export interface ResolveOptions {
  /** Injectable fetch for npm archive resolution. */
  fetch?: typeof fetch;
  /** Operator-chosen registry base URL (https, or loopback http); defaults to https://registry.npmjs.org. Tarballs must live under it. */
  npmRegistry?: string;
  /** Used only for GitHub API lookups, never forwarded to raw URLs. */
  githubToken?: string;
  /** Required for zip refs. Enforce maxBytes while reading (size check or capped stream),
   * before buffering the whole object. Upload routes must enforce the same ceiling. */
  readZip?: (key: string, options: { maxBytes: number }) => Promise<Uint8Array>;
  zipLimits?: Partial<ZipLimits>;
}

export async function resolvePlugin(ref: PluginSourceRef, opts: ResolveOptions = {}): Promise<ResolvedPlugin> {
  switch (ref.type) {
    case "github":
      return resolveGithub(ref, opts);
    case "npm":
      return resolveNpm(ref, opts);
    case "zip": {
      if (!opts.readZip) throw new Error("zip source requires a readZip provider");
      const limits = effectiveZipLimits(opts.zipLimits);
      const { resolveZipBytes } = await import("./zip");
      return resolveZipBytes(await opts.readZip(ref.key, { maxBytes: limits.maxArchiveBytes }), ref, limits);
    }
  }
}

/** Returns the available update, or null if the installed version is current. */
export async function checkUpdate(
  ref: PluginSourceRef,
  installedVersion: string,
  opts: ResolveOptions = {},
): Promise<{ current: string; latest: string } | null> {
  let latest: string;
  if (ref.type === "npm") latest = await npmResolveVersion(ref.name, ref.version, true, opts);
  else if (ref.type === "github") latest = await githubCommit(ref, opts);
  else return null; // zip: immutable upload, no remote to check
  return latest === installedVersion ? null : { current: installedVersion, latest };
}
