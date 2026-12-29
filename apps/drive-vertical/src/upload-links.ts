/**
 * Upload links: how an assistant's agent sends a file's bytes without passing them through the
 * model (`drive_create-upload-link`, then a plain `PUT`).
 *
 * A link is one file, into one folder of one space, under one name, for ten minutes, once. It is
 * stored only as its token's SHA-256 (like app passwords and invites; 256 random bits need nothing
 * slower) and names a SUBJECT, never a principal: redeeming it resolves the login to its principal
 * in the space again, so someone removed in the meantime is refused.
 *
 * The rows live in the tenant's identity DO beside app passwords, created on first use like them.
 *
 * A FOLDER link (`drive_create-upload-folder-link`) is the same for many files: one folder and what is
 * beneath it, for two hours, up to a number of files said when it is made. It can be ended early.
 */
import type { DirectorySql } from './space-creation';
import { UPLOAD_FOLDER_LINK_TTL_MS, UPLOAD_LINK_TTL_MS, type UploadFolderLink, type UploadLink } from './upload.js';

/** Live (unused, unexpired) links one login may hold at once. */
export const MAX_LIVE_UPLOAD_LINKS = 20;

/** Live folder links one login may hold at once. */
export const MAX_LIVE_UPLOAD_FOLDER_LINKS = 5;

const ensure = (sql: DirectorySql) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS canopy_upload_links (
    token_hash TEXT PRIMARY KEY, sub TEXT NOT NULL, scope_id TEXT NOT NULL, folder_id TEXT NOT NULL, name TEXT NOT NULL,
    also_in TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`);
  sql.exec('CREATE INDEX IF NOT EXISTS canopy_upload_links_sub ON canopy_upload_links (sub)');
};

/**
 * Store a new link, good for `UPLOAD_LINK_TTL_MS` from `now` (the store's clock: module code
 * reads none). Spent and expired links are pruned first; too many live ones is `limit`.
 */
export function createUploadLink(
  sql: DirectorySql,
  input: Omit<UploadLink, 'expiresAt'> & { tokenHash: string; now: number },
): { ok: true; expiresAt: number } | { error: 'limit' } {
  const link = { ...input, expiresAt: input.now + UPLOAD_LINK_TTL_MS };
  ensure(sql);
  sql.exec('DELETE FROM canopy_upload_links WHERE used_at IS NOT NULL OR expires_at <= ?', link.now);
  const [count] = [...sql.exec('SELECT COUNT(*) AS n FROM canopy_upload_links WHERE sub = ?', link.sub)];
  if (Number(count?.n ?? 0) >= MAX_LIVE_UPLOAD_LINKS) return { error: 'limit' };
  sql.exec(
    'INSERT INTO canopy_upload_links (token_hash, sub, scope_id, folder_id, name, also_in, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
    link.tokenHash, link.sub, link.scopeId, link.folderId, link.name, JSON.stringify(link.alsoIn), link.now, link.expiresAt,
  );
  return { ok: true, expiresAt: link.expiresAt };
}

/** The link a token hash names, if it can still be used at `now`. */
export function peekUploadLink(sql: DirectorySql, tokenHash: string, now: number): UploadLink | null {
  ensure(sql);
  const [row] = [...sql.exec('SELECT * FROM canopy_upload_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?', tokenHash, now)];
  if (!row) return null;
  const alsoIn = JSON.parse(String(row.also_in)) as unknown;
  return {
    sub: String(row.sub), scopeId: String(row.scope_id), folderId: String(row.folder_id), name: String(row.name),
    alsoIn: Array.isArray(alsoIn) ? alsoIn.filter((v): v is string => typeof v === 'string') : [],
    expiresAt: Number(row.expires_at),
  };
}

/** Spend a link: true for exactly one caller, while it is unused and unexpired. */
export function claimUploadLink(sql: DirectorySql, tokenHash: string, now: number): boolean {
  ensure(sql);
  if (!peekUploadLink(sql, tokenHash, now)) return false;
  sql.exec('UPDATE canopy_upload_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL', now, tokenHash);
  return true;
}

const ensureFolderLinks = (sql: DirectorySql) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS canopy_upload_folder_links (
    token_hash TEXT PRIMARY KEY, sub TEXT NOT NULL, scope_id TEXT NOT NULL, folder_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, files_left INTEGER NOT NULL)`);
  sql.exec('CREATE INDEX IF NOT EXISTS canopy_upload_folder_links_sub ON canopy_upload_folder_links (sub)');
};

/** Store a new folder link, good for `UPLOAD_FOLDER_LINK_TTL_MS` from `now` and for `filesLeft` files. */
export function createUploadFolderLink(
  sql: DirectorySql,
  link: Omit<UploadFolderLink, 'expiresAt'> & { tokenHash: string; now: number },
): { ok: true; expiresAt: number } | { error: 'limit' } {
  const expiresAt = link.now + UPLOAD_FOLDER_LINK_TTL_MS;
  ensureFolderLinks(sql);
  sql.exec('DELETE FROM canopy_upload_folder_links WHERE files_left <= 0 OR expires_at <= ?', link.now);
  const [count] = [...sql.exec('SELECT COUNT(*) AS n FROM canopy_upload_folder_links WHERE sub = ?', link.sub)];
  if (Number(count?.n ?? 0) >= MAX_LIVE_UPLOAD_FOLDER_LINKS) return { error: 'limit' };
  sql.exec(
    'INSERT INTO canopy_upload_folder_links (token_hash, sub, scope_id, folder_id, created_at, expires_at, files_left) VALUES (?, ?, ?, ?, ?, ?, ?)',
    link.tokenHash, link.sub, link.scopeId, link.folderId, link.now, expiresAt, link.filesLeft,
  );
  return { ok: true, expiresAt };
}

/** The folder link a token hash names, if it can still be used at `now`. */
export function peekUploadFolderLink(sql: DirectorySql, tokenHash: string, now: number): UploadFolderLink | null {
  ensureFolderLinks(sql);
  const [row] = [...sql.exec('SELECT * FROM canopy_upload_folder_links WHERE token_hash = ? AND files_left > 0 AND expires_at > ?', tokenHash, now)];
  return row ? {
    sub: String(row.sub), scopeId: String(row.scope_id), folderId: String(row.folder_id),
    filesLeft: Number(row.files_left), expiresAt: Number(row.expires_at),
  } : null;
}

/** Take one file off a folder link: how many are left after it, or null when it can't be used. */
export function claimUploadFolderLink(sql: DirectorySql, tokenHash: string, now: number): number | null {
  const link = peekUploadFolderLink(sql, tokenHash, now);
  if (!link) return null;
  sql.exec('UPDATE canopy_upload_folder_links SET files_left = files_left - 1 WHERE token_hash = ?', tokenHash);
  return link.filesLeft - 1;
}

/** End a folder link before its time. */
export function endUploadFolderLink(sql: DirectorySql, tokenHash: string): void {
  ensureFolderLinks(sql);
  sql.exec('DELETE FROM canopy_upload_folder_links WHERE token_hash = ?', tokenHash);
}
