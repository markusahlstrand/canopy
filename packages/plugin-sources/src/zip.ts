import type { PluginEntry, PluginManifest, PluginSourceRef, ResolvedPlugin } from "@canopy/core";
import { strFromU8 } from "fflate";
import { plainPath } from "./plain-path";
import { unpackZip } from "./unpack-zip";
import { effectiveZipLimits, type ZipLimits } from "./zip-limits";

// Everything that needs fflate lives here, so a worker only pays for it when a zip is unpacked.

export function resolveZipBytes(bytes: Uint8Array, source: PluginSourceRef, options: Partial<ZipLimits> = {}): ResolvedPlugin {
  const limits = effectiveZipLimits(options);
  if (bytes.byteLength > limits.maxArchiveBytes) throw new Error("zip exceeds archive byte limit");
  let totalBytes = 0;
  const seen = new Set<string>();
  const files = unpackZip(bytes, file => {
    if (seen.has(file.name)) throw new Error(`zip has duplicate entry: ${file.name}`);
    seen.add(file.name);
    if (seen.size > limits.maxEntries) throw new Error("zip exceeds entry count limit");
    // Bound declared output allocations and compressed processing before inflation.
    if (!Number.isSafeInteger(file.originalSize) || file.originalSize < 0 ||
        file.originalSize > limits.maxEntryBytes || file.size > limits.maxEntryBytes) throw new Error("zip exceeds entry byte limit");
    totalBytes += Math.max(file.originalSize, file.size);
    if (totalBytes > limits.maxTotalBytes) throw new Error("zip exceeds total byte limit");
    if (!plainPath(file.name.endsWith("/") ? file.name.slice(0, -1) : file.name)) throw new Error(`zip has an invalid path: ${file.name}`);
  });
  const keys = Object.keys(files);
  const manifests = keys.filter(key => key === "canopy.json" || key.endsWith("/canopy.json"));
  if (!manifests.length) throw new Error("zip has no canopy.json");
  if (manifests.length !== 1) throw new Error("zip has multiple canopy.json manifests");
  const manifestKey = manifests[0]!;
  const baseDir = manifestKey.slice(0, manifestKey.length - "canopy.json".length);
  const manifest = JSON.parse(strFromU8(files[manifestKey]!)) as PluginManifest;

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("zip manifest must be an object");
  const entryPath = manifest.entry ?? "index.js";
  if (typeof entryPath !== "string" || !plainPath(entryPath) || entryPath.endsWith("/")) {
    throw new Error("zip entry must be a plain relative file path");
  }
  const entryKey = baseDir + entryPath;
  const entryBytes = Object.hasOwn(files, entryKey) ? files[entryKey] : undefined;
  if (!entryBytes) throw new Error(`zip missing entry "${manifest.entry ?? "index.js"}"`);

  const modules: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    if (k !== entryKey && k.startsWith(baseDir) && k.endsWith(".js")) modules[k.slice(baseDir.length)] = strFromU8(v);
  }
  const entry: PluginEntry = { code: strFromU8(entryBytes), modules: Object.keys(modules).length ? modules : undefined };
  return { manifest, entry, version: manifest.version, source };
}

