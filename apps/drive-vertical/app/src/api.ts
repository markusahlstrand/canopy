/**
 * The vertical's own API, as the browser sees it.
 *
 * Every path here is derived from an operation declared in
 * `packages/scope-drive/spec/model.ts` — `mountOperations` builds the routes from
 * the same `http` block, so a path that drifts here is a path that drifts from
 * the declaration. Kept in ONE small file deliberately: the drive's write path is
 * being split into ensure-file → put bytes → record-version, so this is the file
 * that changes when it lands, and nothing else is.
 *
 * No generated client yet. The demos in the substrat repo generate one from the
 * operation table (`substrat.client` in package.json); that is the right end
 * state here too, and this hand-written seam is the shape it would replace.
 */

import { offlineSessionEpoch } from './offline-content';
import type { AssistantMessage, AssistantReply } from '../../src/assistant-contract';
import type { GithubAccountStatus } from '../../src/github-accounts';
import type { FlowPreview } from '../../src/flow-contract';

/** Every derived route sits under `/api` — `mountOperations`' default base path. */
const API = '/api';

/**
 * Which space this tab is looking at, as a slug the install's own registry knows.
 *
 * It rides as `x-site` on every call rather than living in the URL. The worker takes
 * the TENANT from the router's assertion and never from a header, and re-checks the
 * (tenant, scope) pair, so the worst a tampered value can name is another space of the
 * same tenant — which the checker then refuses unless the caller holds a role there.
 *
 * `null` means "whatever the hostname routed to", which is the right default: a person
 * with one space should never see a switcher decide anything.
 */
let site: string | null = null;
const SITE_KEY = 'canopy.site';

/**
 * The URL wins over the stored selection.
 *
 * `?site=` is how a selection survives a reload when storage refused to hold it (see
 * `selectSite`), so it has to outrank the stale value storage may still have. It is also
 * the more explicit of the two: a link someone followed, against a preference from
 * whenever.
 */
try {
  site = new URL(window.location.href).searchParams.get('site');
} catch {
  // No URL to read: a non-browser runtime loading this module.
}
if (!site) {
  try {
    site = localStorage.getItem(SITE_KEY);
  } catch {
    // Private mode, blocked site data: the hostname's own space is the fallback.
  }
}

export const currentSite = (): string | null => site;

/** A space that is gone must not stay selected, in this tab or in what the next one reads. */
export function unselectSite(slug: string): void {
  if (site === slug) site = null;
  try {
    if (localStorage.getItem(SITE_KEY) === slug) localStorage.removeItem(SITE_KEY);
  } catch {
    // Storage that cannot be read holds no selection either.
  }
}

/** The last verified principal is an offline hint for this routed site only. */
export const offlineSiteKey = (slug = currentSite()): string => JSON.stringify([window.location.origin, slug]);

/**
 * Select a space, and say whether the choice will survive a reload.
 *
 * `false` means storage refused us. The caller has to carry the slug some other way,
 * because a selection that only exists in this module's memory is gone the moment the
 * page reloads — and reloading is how a space change takes effect.
 */
export function selectSite(slug: string | null): boolean {
  site = slug;
  try {
    if (slug) localStorage.setItem(SITE_KEY, slug);
    else localStorage.removeItem(SITE_KEY);
    return true;
  } catch {
    // Selection still applies to this tab; it just will not survive a reload.
    return false;
  }
}

/**
 * The root folder's id, created with the schema rather than by a first write, so
 * a fresh scope always has somewhere to read. Mirrors `ROOT_FOLDER_ID` in
 * `packages/scope-drive/src/migrations.ts`.
 */
export const ROOT_FOLDER_ID = 'root';

export interface DriveFile {
  id: string;
  folder_id: string;
  name: string;
  current_version_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** Names to show beside `name` (`names.ts`). Absent on rows cached before they existed. */
  suggested_name?: string | null;
  suggested_version_id?: string | null;
  pinned_name?: string | null;
  original_name?: string | null;
}

export interface DriveFolder {
  id: string;
  parent_id: string;
  name: string;
  path: string;
  /** No live file at or below it. Only the online listing says; elsewhere it is unknown. */
  empty?: boolean;
}

/** A metadata invalidation from the scope's event spine, hydrated to current state. */
export type DriveChange =
  | { id: string; type: string; entityType: 'file'; entityId: string; file: DriveFile | null }
  | { id: string; type: string; entityType: 'folder'; entityId: string; folder: DriveFolder | null };

export interface DriveChanges {
  changes: DriveChange[];
  /** Exclusive event-id cursor; null before the first event. */
  cursor: string | null;
  hasMore: boolean;
}

export const changes = (after: string | null, limit = 100) =>
  call<DriveChanges>(`/changes?limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ''}`);

export interface Site {
  icon?: string; color?: string;
  slug: string;
  name: string;
  /**
   * This is the space the request was answered in.
   *
   * The server decides it, because the client cannot: with no selection the space comes
   * from the hostname the router resolved, and only the worker can say which slug that
   * was. A selection makes it follow the selection.
   */
  current: boolean;
}

export interface FileVersion {
  keep: number;
  id: string;
  file_id: string;
  source: string;
  blob_ref: string | null;
  mime: string;
  size: number | null;
  created_at: string;
}

/**
 * The file's bytes as text, bounded.
 *
 * Only for a type the browser would show as text anyway. The bound is not politeness:
 * this lands in a React state and then in the DOM, and a 40MB log rendered into a `<pre>`
 * is a hung tab. What is cut says so rather than trailing off silently.
 */
export const TEXT_PREVIEW_LIMIT = 200_000;

/**
 * The most text a save may carry, in UTF-16 code units (`string.length`). It mirrors
 * `MAX_EDIT_CHARS` in `src/text-content.ts`, which refuses `text.length` above it, so
 * the editor must count the same unit: UTF-8 bytes would refuse non-Latin text the
 * server accepts.
 */
export const TEXT_EDIT_LIMIT = 200_000;

export class TextEncodingError extends Error {
  constructor() { super('This version is not UTF-8 text. Download it to view its contents.'); this.name = 'TextEncodingError'; }
}

export async function fileBodyAsText(fileId: string, versionId?: string, selectedSite = site): Promise<{ text: string; truncated: boolean }> {
  const res = await checkedApiFetch(versionId ? versionContentUrl(fileId, versionId, selectedSite) : contentUrl(fileId, selectedSite), { credentials: 'same-origin' }, selectedSite);
  // HTTP/2 carries no status text; an empty message would hide the failure from the preview.
  if (!res.ok) throw new ApiError(res.status, res.statusText || `Could not read this file (HTTP ${res.status}).`);

  // Read as a STREAM and stop at the limit. `res.text()` would download and decode the
  // whole file first and then throw most of it away — so a 2GB log is 2GB through the
  // tab's memory to show its first 200k characters, which is the opposite of a bound.
  if (!res.body) {
    // No stream to read: a runtime or a test double that only implements `text()`.
    const whole = await res.text();
    return whole.length > TEXT_PREVIEW_LIMIT
      ? { text: whole.slice(0, TEXT_PREVIEW_LIMIT), truncated: true }
      : { text: whole, truncated: false };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: !!versionId });
  const decode = (bytes?: Uint8Array, options?: TextDecodeOptions) => {
    try { return decoder.decode(bytes, options); } catch { throw new TextEncodingError(); }
  };
  let text = '';
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decode(value, { stream: true });
      if (text.length >= TEXT_PREVIEW_LIMIT) {
        truncated = true;
        await reader.cancel();
        break;
      }
    }
    if (!truncated) text += decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }

  return { text: text.slice(0, TEXT_PREVIEW_LIMIT), truncated };
}

/**
 * A failed call, carrying the status so a caller can tell "nobody is signed in"
 * from "this went wrong" without parsing prose. 401 is not an error condition in
 * this app — it is the logged-out state — so it has to stay distinguishable.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function siteHeaders(extra?: HeadersInit, selectedSite = site): HeadersInit {
  return { ...(selectedSite ? { 'x-site': selectedSite } : {}), ...extra };
}

/** A refusal ends cached access too, but an old scope/login cannot revoke a newer cache. */
export async function checkedApiFetch(url: string, init?: RequestInit, selectedSite = site, revoke = true): Promise<Response> {
  // Start the epoch read alongside transport; it must not delay or block network requests.
  const epoch = revoke ? offlineSessionEpoch().catch(() => null) : null;
  const response = await fetch(url, init);
  if (response.status === 401 && epoch && selectedSite === site) {
    const captured = await epoch;
    if (captured !== null && captured === await offlineSessionEpoch().catch(() => null)) {
      await import('./scope-mirror').then(module => module.clearMirror()).catch(() => {});
    }
  }
  return response;
}

async function request(path: string, init?: RequestInit, selectedSite = site): Promise<Response> {
  const res = await checkedApiFetch(`${API}${path}`, {
    ...init,
    // The session is a cookie the worker set on /api/auth/callback; without this
    // every call is anonymous and the app renders a permanent logged-out state.
    credentials: 'same-origin',
    headers: siteHeaders(
      init?.body ? { 'content-type': 'application/json', ...init?.headers } : init?.headers,
      selectedSite,
    ),
  }, selectedSite, !['/me', '/claim-owner', '/accept-invite'].includes(path));
  if (!res.ok) {
    // The platform answers errors as RFC 9457 problem documents; fall back to the
    // status line for anything that is not one (a proxy, a cold start).
    const problem = await res.json().catch(() => null);
    const detail =
      problem && typeof problem === 'object' && 'detail' in problem
        ? String((problem as { detail: unknown }).detail)
        : res.statusText;
    throw new ApiError(res.status, detail);
  }
  return res;
}

async function call<T>(path: string, init?: RequestInit, selectedSite = site): Promise<T> {
  const res = await request(path, init, selectedSite);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/**
 * Who am I, in the shape the shell reads.
 *
 * `user` is null when nobody is signed in, which is a state rather than an error: the
 * worker answers 401 for an unauthenticated caller and the shell renders its signed-out
 * form. The portal's `Me` carried plan and quota fields this install has no source for.
 */
export interface Me {
  user: { name?: string; email?: string } | null;
  principal?: string;
}

/**
 * Who am I — the first call the app makes, and the one that decides which shell renders.
 *
 * `principal` is null for a login that is signed in but bound to no space here (#365):
 * the worker answers 401 only when nobody is signed in at all.
 *
 * `selectedSite` asks about a space before selecting it: a principal is per space, and
 * an in-place switch has to know it before anything on screen reads the new space.
 */
export const whoami = (selectedSite = site) => call<{ principal: string | null; user?: NonNullable<Me['user']> }>('/me', undefined, selectedSite);

/**
 * Redeem an owner-claim link. The token arrives in the URL as `?claim=` (the platform
 * mints the link, the dashboard hands it over) and leaves in a POST body — a credential
 * in a query string lands in logs, history and the `Referer` of everything the page
 * loads next, and this one is live until it is consumed.
 *
 * Requires a session: the claim binds whoever is signed in to the seat it opens.
 */
export const claimOwner = (token: string, selectedSite = site) =>
  call<{ principal: string }>('/claim-owner', {
    method: 'POST',
    body: JSON.stringify({ token }),
  }, selectedSite);

/**
 * An open invitation, as the directory records it.
 *
 * `principal` is pre-minted and already holds its role, so it is the id a revoke names —
 * the person it is for may not exist yet. One with an `email` is accepted only by someone whose
 * sign-in has verified that address; one without, by whoever has the link.
 */
export interface Invite {
  principal: string;
  roleKey: string;
  email: string | null;
  createdAt?: string;
}

/**
 * A person this install has seen in this space.
 *
 * `principal` is what a grant names; the rest is what a human recognises. Both nullable,
 * because an issuer need not release either claim — a row with neither is a principal and
 * nothing more, which the UI has to render as such rather than as a blank.
 */
export interface Person {
  principal: string;
  email: string | null;
  name: string | null;
  seen_at: string;
}

/**
 * The people seen in this space — a projection of sign-ins, NOT the roster of record.
 *
 * Membership is a role the kernel holds; this is only what to call someone. A member who
 * has never signed in here is absent while still being a member, so nothing may present
 * this as everyone.
 */
export const listPeople = (selectedSite = site) => call<{ people: Person[] }>('/people', undefined, selectedSite);

/**
 * A share as the drive recorded it, with the roster's name joined on.
 *
 * `permission` is a kernel key, one row per key — so somebody who may edit AND share a
 * folder is two rows. `sharesByPerson` below is what turns that into something to render.
 */
export interface Share {
  folder_id: string;
  principal: string;
  permission: string;
  granted_at: string;
  granted_by: string;
  email: string | null;
  name: string | null;
}

/**
 * What a person can do with a shared folder, as a UI offers it.
 *
 * The kernel's three keys are INDEPENDENT — `drive:manage` is the authority to share a
 * folder and delete what is in it, and does not include putting anything in it. The ladder
 * canopy came from was nested (viewer ⊂ editor ⊂ owner), so the two have to be mapped
 * rather than assumed equal: "can edit and share" is two grants, and this is where that
 * fact is turned into one choice instead of being left to whoever writes the dialog.
 */
export type ShareLevel = 'edit' | 'manage';

const LEVEL_KEYS: Record<ShareLevel, string[]> = {
  edit: ['drive:write'],
  manage: ['drive:write', 'drive:manage'],
};

/** One row per person, with the level their keys add up to. */
export interface PersonShare {
  principal: string;
  email: string | null;
  name: string | null;
  level: ShareLevel;
}

export function sharesByPerson(shares: Share[]): PersonShare[] {
  const byPrincipal = new Map<string, PersonShare>();
  for (const share of shares) {
    const seen = byPrincipal.get(share.principal);
    // Manage wins: it is the higher of the two offered levels, so a person holding both
    // keys reads as the level that includes them.
    const level: ShareLevel =
      share.permission === 'drive:manage' || seen?.level === 'manage' ? 'manage' : 'edit';
    byPrincipal.set(share.principal, {
      principal: share.principal,
      email: share.email,
      name: share.name,
      level,
    });
  }
  return [...byPrincipal.values()];
}

/** Who this folder is shared with — the drive's own record, not the kernel's. */
export const listFolderShares = (folderId: string) =>
  call<{ shares: Share[] }>(`/folders/${encodeURIComponent(folderId)}/shares`);

/**
 * Share a folder with somebody who is not in the space yet: invite, then grant.
 *
 * The portal could share with an address it had never seen — its grants took an `email`
 * subject, resolved server-side later. A grant here names a PRINCIPAL, so the equivalent is
 * two steps: an invitation pre-mints a principal (holding the member role, bindable when they
 * accept), and the share goes to that principal. They get one link; opening it makes them a
 * member, and the folder is already theirs to edit.
 *
 * Returns the accept link, because that link IS the invitation — nothing is emailed.
 *
 * A share that fails after the invitation was made is UNDONE, not left for a retry to pile on.
 * By then the seat holds the member role and maybe the first of the level's two keys; a
 * failure reported over a live invitation would leave both standing, and trying again would
 * mint a second seat beside it. So the invitation is revoked first — that alone makes the seat
 * unreachable, since nobody can bind to a principal whose invitation is gone — and then the
 * seat is removed like any person, which takes the role and whatever grants landed. Both are
 * idempotent. If the undo fails too, the error says what is still open and where to close it.
 */
export async function shareFolderWithEmail(folderId: string, email: string, level: ShareLevel) {
  const invited = await createInvite(MEMBER_ROLE_FALLBACK, email);
  try {
    await shareFolder(folderId, invited.principal, level);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    try {
      await revokeInvite(invited.principal);
    } catch {
      throw new Error(
        `${reason} — and the invitation for ${email} could not be withdrawn. Revoke it from People.`,
      );
    }
    // Tidying only: with the invitation gone, what is left of the seat is held by nobody.
    await removePerson(invited.principal).catch(() => undefined);
    throw new Error(`${reason} — nothing was shared and ${email} was not invited.`);
  }
  return { acceptUrl: invited.acceptUrl, principal: invited.principal, email };
}

/**
 * The role an invitation made from the share dialog carries.
 *
 * The People dialog reads the roles the server allows and uses what comes back; this path has
 * no list in hand and one role is all the worker offers (see `MEMBER_ROLE_KEY` there for why
 * that is a safety property). A wrong key is a 400 from the route rather than a silent
 * mis-grant, which is the right failure for a constant that drifts.
 */
const MEMBER_ROLE_FALLBACK = 'member';

/**
 * Share a folder at a level, which is one call per key the level carries.
 *
 * Sequential, and not `Promise.all`: two grants on one folder, and a failure halfway leaves
 * the person with the first key rather than with a half-applied pair nobody can reason
 * about. The keys are applied in order, so the weaker one lands first.
 */
export async function shareFolder(folderId: string, principal: string, level: ShareLevel) {
  for (const permission of LEVEL_KEYS[level]) {
    await call<Share>(`/folders/${encodeURIComponent(folderId)}/shares`, {
      method: 'POST',
      body: JSON.stringify({ principal, permission }),
    });
  }
}

/**
 * Withdraw access — by default all of it, or exactly the keys named.
 *
 * Withdrawing a key nobody holds is not an error (the operation answers rather than
 * refusing), so "Remove" does not need to know which keys somebody had.
 *
 * The named form exists for LOWERING a level, and the reason is worth stating: taking
 * everything away and granting the lower level back is two operations where the second can
 * fail — a network error, or a sharer who holds `drive:manage` but not `drive:write`, whom
 * `ctx.grant` would refuse. Either way the person ends with nothing when the intent was to
 * leave them editing. Removing only the surplus key cannot fail that way, because there is
 * nothing to put back.
 */
export async function unshareFolder(
  folderId: string,
  principal: string,
  permissions: readonly string[] = ['drive:manage', 'drive:write'],
) {
  for (const permission of permissions) {
    // Derived DELETE routes take their declared input from the query, unlike
    // POST/PUT/PATCH. A JSON body was ignored and made every revocation a 400.
    const query = new URLSearchParams({ principal, permission });
    await call<unknown>(`/folders/${encodeURIComponent(folderId)}/shares?${query}`, { method: 'DELETE' });
  }
}

/**
 * Remove somebody from this space: their folder grants, their role, their binding.
 *
 * A worker route rather than a derived one, because only the worker can do all three — the
 * drive owns the grants and the platform owns the rest, and doing one alone leaves a member
 * who still reads everything. Refuses removing yourself: somebody has to be left who can
 * administer the space.
 */
export const removePerson = (principal: string, selectedSite = site) =>
  call<{ principal: string; revoked: number; unbound: number }>(
    `/people/${encodeURIComponent(principal)}`,
    { method: 'DELETE' },
    selectedSite,
  );

export type { Member } from '../../src/members-route';
/** Everyone who can get into a space, at what role, and the roles this person may give. Only for who manages it. */
export const listMembers = (selectedSite: string) =>
  call<{ members: import('../../src/members-route').Member[]; roles: string[] }>('/members', undefined, selectedSite);
export const setMemberRole = (principal: string, role: string, selectedSite: string) =>
  call<import('../../src/members-route').Member>(`/members/${encodeURIComponent(principal)}`, { method: 'PUT', body: JSON.stringify({ role }) }, selectedSite);

/** Whether this login administers the people in this space — `drive/people-access`. */
export const peopleAccess = () => call<{ canManage: boolean }>('/people/access');

/** The open invitations, and the roles a teammate may be invited at. Owner only. */
export const listInvites = (selectedSite = site) => call<{ roles: string[]; invites: Invite[] }>('/invites', undefined, selectedSite);

/**
 * Invite someone, at a role. Owner only.
 *
 * The answer carries `acceptUrl`, which is the whole product of this call: the invitation
 * IS that link. Nothing is emailed — the platform verifies no address here, so the link
 * is handed to whoever is inviting and they pass it on.
 */
export const createInvite = (roleKey: string, email?: string, selectedSite = site) =>
  call<{ principal: string; roleKey: string; email: string | null; acceptUrl: string }>('/invites', {
    method: 'POST',
    body: JSON.stringify(email ? { roleKey, email } : { roleKey }),
  }, selectedSite);

/** Withdraw an invitation. The pre-minted principal loses its role with the row. */
export const revokeInvite = (principal: string, selectedSite = site) =>
  call<void>(`/invites/${encodeURIComponent(principal)}/revoke`, { method: 'POST' }, selectedSite);

/**
 * Accept an invitation — the same shape as `claimOwner` and for the same reasons.
 *
 * The token arrives as `?invite=` and leaves in a POST body: a live credential in a query
 * string lands in history, logs and the `Referer` of everything the page loads next.
 * Requires a session, because accepting binds whoever is signed in to the invited seat.
 */
export const acceptInvite = (token: string, selectedSite = site) =>
  call<{ ok: true; principal: string }>('/accept-invite', {
    method: 'POST',
    body: JSON.stringify({ token }),
  }, selectedSite);

/**
 * The files directly inside a folder.
 *
 * A paged read's BODY is a bare array — the walk rides in a `Link` header, which
 * is why this is not `{ entries: [...] }`. One page is enough to render, and the
 * header is where the next one would come from when this grows a "load more".
 */
export const listFolder = (folderId: string) =>
  call<DriveFile[]>(`/folders/${encodeURIComponent(folderId)}/files`);

export const createFolder = (parentId: string, name: string, selectedSite = site) =>
  call<DriveFolder>(`/folders/${encodeURIComponent(parentId)}/folders`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  }, selectedSite);

/** Create the file row, or return the one already at this (folder, name). */
export const ensureFile = (folderId: string, name: string) =>
  call<DriveFile>(`/folders/${encodeURIComponent(folderId)}/files`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });

/** One file and the version it currently points at — what a preview resolves through. */
export const getFile = (fileId: string) =>
  call<{ file: DriveFile; version: FileVersion | null; canWrite: boolean }>(`/files/${encodeURIComponent(fileId)}`);

/**
 * What extraction found, or `null` for "nobody has looked".
 *
 * The text itself is not here: the operation omits it, because the row is what a screen
 * needs and the body is what the FTS index is for. `status` carries the useful
 * distinction — `empty` is "we looked and there was nothing", which is a different
 * sentence to `unsupported` and a very different one to `null`.
 */
export const fileText = (fileId: string) =>
  call<FileTextRow | null>(`/files/${encodeURIComponent(fileId)}/text`);

export interface FileTextRow {
  /** The attachment whose text this is: the current version's bytes. */
  id: string;
  file_id: string;
  version_id: string;
  /** `pending`: queued, and the kernel has not read the file yet. */
  status: 'pending' | 'indexed' | 'empty' | 'unsupported' | 'failed';
  chars: number;
  /** The text was cut at the per-file limit; the rest is not searchable. */
  truncated: boolean;
  extracted_at: string | null;
  detail: string | null;
}

export interface FileComment {
  id: string; file_id: string; author: string; body: string; created_at: string;
  deleted_at: string | null; authorLabel: string; canDelete: boolean;
}
export const commentPage = (fileId: string, next: string | null = null) => readPage<FileComment>(`/files/${encodeURIComponent(fileId)}/comments`, next);
export const postComment = (fileId: string, body: string) => call<FileComment>(`/files/${encodeURIComponent(fileId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
export const deleteComment = (fileId: string, commentId: string) => call(`/files/${encodeURIComponent(fileId)}/comments/${encodeURIComponent(commentId)}`, { method: 'DELETE' });

export interface FileCategory { id: string | null; confidence: number | null; source: 'ai' | 'person'; versionId: string | null }
/** A send to the space's source still out, and how its last try went. */
/** `waiting`: held until someone signs the space in to its source again; it then goes by itself. */
export interface SourceSend { state: 'sending' | 'failed' | 'waiting'; error: string | null; failedAt: string | null; attempts: number; provider?: string; /** The unsent version is in the file's history; restoring it sends it, a retry can't. */ inHistory?: boolean; /** Nothing was heard of it for too long: it may be there. */ unconfirmed?: boolean }
export interface FileOrigin { flowId: string; sourceScope: string; sourceFileId: string; createdAt: string }
export interface FileDetails {
  fileId: string; description: string; labels: string[]; revision: number; canWrite: boolean;
  category?: FileCategory | null; send?: SourceSend | null; origin?: FileOrigin | null;
}
/** Put a file in one of the space's categories, or (null) hand it back to Document AI. */
/** Pin a name to show for a file, or `null` to unpin it and show Document AI's suggestion again. */
export const setFileName = (fileId: string, name: string | null) =>
  call<{ fileId: string; file: DriveFile; changed: boolean }>(`/files/${encodeURIComponent(fileId)}/display-name`, { method: 'PUT', body: JSON.stringify({ name, source: 'person' }) });
export const setFileCategory = (fileId: string, category: string | null) =>
  call<{ fileId: string; category: FileCategory | null; changed: boolean }>(`/files/${encodeURIComponent(fileId)}/category`, { method: 'PUT', body: JSON.stringify({ category, source: 'person' }) });
/** Send a file whose send to the space's source failed, again. */
export const retrySourceSend = (fileId: string) => call(`/files/${encodeURIComponent(fileId)}/retry-send`, { method: 'POST', body: '{}' });

export type {
  FlowCondition, FlowDelivery, FlowEdge, FlowGraph, FlowNode, FlowNodeType, StoredFlow, DeliveryState, GraphProblem,
} from '@canopy/scope-drive/spec/model';
export type { DecisionResult, DeliveryDecision, DeliveryDetail, DeliveryView, FlowList, FlowSave, FlowSpace, FlowView } from '../../src/flow-contract';

// Flows belong to the install, not to the space this tab is in: these routes ignore the selected space.

/** The flows the caller sees (they own every space each touches), and the spaces they may use in one. */
export const listFlows = () => call<import('../../src/flow-contract').FlowList>('/flows');
export const saveFlow = (flow: import('../../src/flow-contract').FlowSave) =>
  call<import('../../src/flow-contract').FlowView>('/flows', { method: 'PUT', body: JSON.stringify(flow) });
export const deleteFlow = (id: string) => call(`/flows/${encodeURIComponent(id)}`, { method: 'DELETE' });
/** Run a flow over the documents already in the spaces it watches. */
export const runFlow = (id: string) => call<{ started: boolean }>(`/flows/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
/** Which documents already in the watched spaces a flow (saved or not) would reach, and how many reach each step. */
export const previewFlow = (flow: { id?: string; graph: import('@canopy/scope-drive/spec/model').FlowGraph }) =>
  call<FlowPreview>('/flows/preview', { method: 'POST', body: JSON.stringify({ ...(flow.id ? { id: flow.id } : {}), graph: flow.graph }) });
/** What flows did, newest first, across the spaces of the flows the caller sees. */
export const flowDeliveries = (query: { flowId?: string; state?: string; limit?: number } = {}) => {
  const params = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  return call<{ deliveries: import('../../src/flow-contract').DeliveryView[] }>(`/flow-deliveries${params.size ? `?${params}` : ''}`).then((r) => r.deliveries);
};
export const decideDelivery = (key: { space: string; flowId: string; fileId: string; versionId: string }, decision: 'approve' | 'dismiss' | 'retry') =>
  call<import('@canopy/scope-drive/spec/model').FlowDelivery>('/flow-deliveries/decide', { method: 'POST', body: JSON.stringify({ ...key, decision }) });
/**
 * Several decisions in one request (at most `DECIDE_BATCH_LIMIT`): each answered in order, ok or
 * refused with why. A request that fails as a whole throws, as `call` does.
 */
export const decideDeliveries = (items: import('../../src/flow-contract').DeliveryDecision[]) =>
  call<import('../../src/flow-contract').DecisionResults>('/flow-deliveries/decide', { method: 'POST', body: JSON.stringify({ items }) }).then((r) => r.results);
export const fileDetails = (fileId: string) => call<FileDetails>(`/files/${encodeURIComponent(fileId)}/details`);
export const updateFileDetails = (fileId: string, description: string, labels: string[], expectedRevision: number) =>
  call<FileDetails>(`/files/${encodeURIComponent(fileId)}/details`, { method: 'PATCH', body: JSON.stringify({ description, labels, expectedRevision }) });

export interface ListingPage<T> { entries: T[]; next: string | null }

/** Follow the server's page link, retaining filters and rejecting another route/origin. */
async function readPage<T>(route: string, next: string | null, label = 'listing', selectedSite = site): Promise<ListingPage<T>> {
  const path = `${API}${route}`;
  const origin = window.location.origin;
  const continuation = (link: string) => {
    const url = new URL(link, origin);
    if (url.origin !== origin || url.pathname !== path) throw new Error(`Invalid ${label} continuation.`);
    return url;
  };
  const url = next ? continuation(next) : new URL(path, origin);
  const res = await request(`${url.pathname.slice(API.length)}${url.search}`, undefined, selectedSite);
  const entries = await res.json() as T[];
  const match = res.headers.get('Link')?.match(/<([^>]+)>;\s*rel="next"/);
  const following = match ? continuation(match[1]!).toString() : null;
  if (following && following === next) throw new Error('Listing did not advance. Try refreshing.');
  return { entries, next: following };
}

export function appendRows<T extends { id: string }>(rows: T[], incoming: T[]): T[] {
  const seen = new Set(rows.map(row => row.id));
  return [...rows, ...incoming.filter(row => { if (seen.has(row.id)) return false; seen.add(row.id); return true; })];
}

/** History is a bare array with its continuation in Link; never infer the end from row count. */
export async function fileVersionsPage(fileId: string, next: string | null = null, selectedSite = site): Promise<{ versions: FileVersion[]; next: string | null }> {
  const page = await readPage<FileVersion>(`/files/${encodeURIComponent(fileId)}/versions`, next, 'version-history', selectedSite);
  return { versions: page.entries, next: page.next };
}

export const keepVersion = (fileId: string, versionId: string, keep: boolean) =>
  call<FileVersion>(`/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}`, { method: 'PATCH', body: JSON.stringify({ keep }) });

export const restoreVersion = (fileId: string, versionId: string) =>
  call<DriveFile>(`/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/restore`, { method: 'POST' });

/** The spaces this login is bound in, one of them flagged as the one in view. */
/** `current` marks the space asked about: with `null`, the install's home space. */
export const listSites = (selectedSite = site) => call<Site[]>('/sites', undefined, selectedSite);

/** The folders directly inside a folder. Paged, so a bare array like the file listing. */
export const listFolders = (folderId: string) =>
  call<DriveFolder[]>(`/folders/${encodeURIComponent(folderId)}/folders`);

export const listFolderPage = (folderId: string, next: string | null = null, selectedSite = site) =>
  readPage<DriveFile>(`/folders/${encodeURIComponent(folderId)}/files`, next, 'listing', selectedSite);

export const listTrashPage = (next: string | null = null) => readPage<DriveFile>('/trash', next);

export const listFoldersPage = (folderId: string, next: string | null = null, selectedSite = site) =>
  readPage<DriveFolder>(`/folders/${encodeURIComponent(folderId)}/folders`, next, 'listing', selectedSite);

/** A file in the flat all-files view: where it sits, its labels, its category and its type. */
export interface SubtreeFile extends DriveFile {
  folder_path: string; labels: string[];
  category: string | null; category_source: 'ai' | 'person' | null; mime: string | null;
}
/** Every live file at or below a folder; `next` is the last id of the page. */
export const listSubtreeFilesPage = (folderId: string, next: string | null = null) =>
  call<ListingPage<SubtreeFile>>(`/folders/${encodeURIComponent(folderId)}/all-files${next ? `?after=${encodeURIComponent(next)}` : ''}`);

export interface SharedFolder extends DriveFolder { siteSlug: string; siteName: string; current: boolean }
export const listSharedFolders = () => call<{ folders: SharedFolder[] }>('/shared-folders');

/**
 * A folder by its path, or null. `null` is also the answer for a folder the caller may
 * not read — the worker refuses indistinguishably on purpose, so a path cannot be used
 * to probe the tree one guess at a time.
 */
export const getFolder = (folderId: string) => call<DriveFolder & { canManage: boolean }>(`/folders/${encodeURIComponent(folderId)}/metadata`);

export const folderByPath = (path: string) =>
  call<DriveFolder | null>(`/folders/by-path?path=${encodeURIComponent(path)}`);

export const renameFile = (fileId: string, name: string, selectedSite = site) =>
  call<DriveFile>(`/files/${encodeURIComponent(fileId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  }, selectedSite);

export const renameFolder = (folderId: string, name: string, selectedSite = site) =>
  call<DriveFolder>(`/folders/${encodeURIComponent(folderId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  }, selectedSite);

/**
 * Move a file or a folder. Access follows: a grant above the destination reaches it
 * afterwards, and one above where it left does not (#75).
 */
export const moveFile = (fileId: string, folderId: string, selectedSite = site) =>
  call<DriveFile>(`/files/${encodeURIComponent(fileId)}/move`, {
    method: 'POST',
    body: JSON.stringify({ folderId }),
  }, selectedSite);

export const moveFolder = (folderId: string, parentId: string, selectedSite = site) =>
  call<DriveFolder>(`/folders/${encodeURIComponent(folderId)}/move`, {
    method: 'POST',
    body: JSON.stringify({ parentId }),
  }, selectedSite);

/** Recoverable: the bytes stay, and `restoreFile` puts it back under the same name. */
export const trashFile = (fileId: string, selectedSite = site) =>
  call<DriveFile>(`/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' }, selectedSite);

export const restoreFile = (fileId: string, selectedSite = site) =>
  call<DriveFile>(`/files/${encodeURIComponent(fileId)}/restore`, { method: 'POST' }, selectedSite);

/**
 * Find files by name or by what is inside them.
 *
 * `via` is the half that content extraction bought: a hit that matched the document's
 * text reads differently to one that matched its name, and a result list that hides the
 * difference is back to being a filename search with extra steps.
 *
 * The term has a two-character floor in the declaration, so a caller below it is a 400
 * rather than a scan of the whole index — the screen holds its request until then.
 */
export const SEARCH_MIN = 2;

export const search = (term: string, limit?: number, via?: SearchHit['via']) =>
  call<{ hits: SearchHit[] }>(
    `/search?term=${encodeURIComponent(term)}${limit ? `&limit=${limit}` : ''}${via ? `&via=${encodeURIComponent(via)}` : ''}`,
  );

export type { AssistantMessage, AssistantReply, AssistantSource } from '../../src/assistant-contract';
export type { FlowPreview, PreviewMatch } from '../../src/flow-contract';

/**
 * Ask the ⌘K assistant. The whole conversation rides each request — the worker keeps no
 * transcript — and it searches every space this login can enter, not just this one.
 */
export const askAssistant = (messages: AssistantMessage[]) =>
  call<AssistantReply>('/assistant', { method: 'POST', body: JSON.stringify({ messages }) });

export interface SearchHit extends DriveFile {
  snippet?: string | null;
  via: 'name' | 'content' | 'metadata';
}

/** What is in the trash, scope-wide — a trashed file's folder is where it goes back to. */
export const listTrash = () => call<DriveFile[]>('/trash');

/**
 * Upload bytes and record the version that names them, in one call the worker
 * composes: ensure-file → attachment upload → record-version. The size and type the
 * version records come from the stored bytes, not from anything said here.
 *
 * `alsoIn` names more folders to file the document under too; only an a3doc space, whose
 * folders are categories, takes them.
 */
export async function uploadFile(folderId: string, file: File, selectedSite: string | null = currentSite(), signal?: AbortSignal, createOnly = false,
  { alsoIn = [] }: { alsoIn?: string[] } = {}): Promise<DriveFile> {
  const extra = alsoIn.map(id => `&alsoIn=${encodeURIComponent(id)}`).join('');
  const res = await checkedApiFetch(
    `${API}/folders/${encodeURIComponent(folderId)}/content?name=${encodeURIComponent(file.name)}${createOnly ? '&create=only' : ''}${extra}`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': file.type || 'application/octet-stream', ...(selectedSite ? { 'x-site': selectedSite } : {}) },
      body: file,
      signal,
    },
    selectedSite,
  );
  if (!res.ok) {
    const problem = await res.json().catch(() => null);
    const detail =
      problem && typeof problem === 'object' && 'detail' in problem
        ? String((problem as { detail: unknown }).detail)
        : // Refused by something in front of Canopy, in no words of its own.
          res.status === 413 ? 'The file is too large to upload.' : res.statusText || `Canopy did not take the file and gave no reason (${res.status}). Try again.`;
    throw new ApiError(res.status, detail);
  }
  return (await res.json()) as DriveFile;
}

/** A new file from a plugin's starter template; refused when the name already has content. */
export const createFile = (folderId: string, name: string, template: string, mime?: string) =>
  uploadFile(folderId, new File([template], name, { type: mime ?? '' }), currentSite(), undefined, true);

/**
 * Where a file's bytes are, as a URL the browser can follow directly.
 *
 * A plain link, so the browser streams it rather than the app buffering it — which
 * also means the `x-site` header cannot ride along. The query parameter is the same
 * selection said in the one place a link can carry it.
 */
export function contentUrl(fileId: string, selectedSite = site): string {
  const q = selectedSite ? `?site=${encodeURIComponent(selectedSite)}` : '';
  return `${API}/files/${encodeURIComponent(fileId)}/content${q}`;
}

/** Stream an immutable version through the same selected-space attachment gate. */
export function versionContentUrl(fileId: string, versionId: string, selectedSite = site): string {
  const q = selectedSite ? `?site=${encodeURIComponent(selectedSite)}` : '';
  return `${API}/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/content${q}`;
}

/** The relying-party routes the worker mounts. Full page loads: the issuer owns the redirect. */
export const LOGIN_URL = `${API}/auth/login`;
export const LOGOUT_URL = `${API}/auth/logout`;

/** Conditional text save: the server preserves MIME and compares the version atomically. */
export function saveText(fileId: string, expectedVersion: string, text: string, selectedSite = site): Promise<DriveFile> {
  return call(`/files/${encodeURIComponent(fileId)}/content?expectedVersion=${encodeURIComponent(expectedVersion)}`, {
    method: 'PUT', headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text,
  }, selectedSite);
}

export interface SpaceRequest { id: string; slug: string; name: string; status: 'pending' | 'done' | 'failed'; error: string | null; requestedAt?: string }
export const requestSpace = (name: string, slug: string, settings?: import('../../src/space-settings').SpaceSettings) => call<{ id: string; slug: string; name: string }>('/sites', { method: 'POST', body: JSON.stringify({ name, slug, settings }) });
export const spaceRequests = () => call<{ requests: SpaceRequest[] }>('/site-requests');

/** What a request to label a file or folder with Document AI queued (`POST /api/label`). */
export interface LabelResult { queued: number; skipped: number; more: boolean; next?: string }
/** Label one file now, or the files under a folder — those without labels, or all with `relabel`. */
export const labelWithAi = (target: { fileId: string } | { folderId: string; relabel?: boolean; after?: string }, selectedSite = site) =>
  call<LabelResult>('/label', { method: 'POST', body: JSON.stringify(target) }, selectedSite);
/** What a request to read people and companies from a file or folder queued (`POST /api/extract-entities`). */
export type ExtractResult = LabelResult;
/** Read one file again now, or the files under a folder that have not been read yet. */
export const extractEntities = (target: { fileId: string } | { folderId: string; after?: string }, selectedSite = site) =>
  call<ExtractResult>('/extract-entities', { method: 'POST', body: JSON.stringify(target) }, selectedSite);

/** One background run in the space — reading text, Document AI, people and companies, a flow (`GET /api/processing`). */
export type ProcessingRun = import('../../src/processing-routes').ProcessingRun;
export type ProcessingList = import('../../src/processing-routes').ProcessingList;
/** What the space is working on, and what it finished lately — only runs on files you can read. */
export const getProcessing = (selectedSite?: string | null) => call<ProcessingList>('/processing', undefined, selectedSite ?? undefined);

export type GraphClaim = import('@canopy/scope-drive/spec/model').GraphClaim;
export type GraphEntity = import('@canopy/scope-drive/spec/model').GraphEntity;
export interface GraphConnection { entity: GraphEntity; depth: number; via: string[] }
/** What was read from a file: open suggestions and what has been decided. */
export const fileGraph = (fileId: string) => call<{ claims: GraphClaim[]; readings: import('@canopy/scope-drive/spec/model').DocumentReading[]; canWrite: boolean }>(`/files/${encodeURIComponent(fileId)}/graph`);
/** Decide a reviewed selection, optionally spanning several source files. */
export const decideGraphClaims = (fileId: string, claimIds: string[], decision: import('@canopy/scope-drive/spec/model').GraphDecision, guard?: {sourceFiles?: string[]; expected: string[]; replaceCurrent?: boolean}) =>
  call<{ changed: number; claims: GraphClaim[] }>(`/files/${encodeURIComponent(fileId)}/graph/decisions`, { method: 'POST', body: JSON.stringify({ claimIds, decision, ...guard }) });
/** The space's open suggestions in review order. */
export const graphSuggestions = (limit = 50) => call<{ claims: GraphClaim[] }>(`/graph/suggestions?limit=${limit}`);
/** One entity, what is said about it, and who or what it connects to. */
export const graphEntity = (entityId: string) =>
  call<{ entity: GraphEntity; claims: GraphClaim[]; appearances?: GraphClaim[]; connections: GraphConnection[] }>(`/graph/entities/${encodeURIComponent(entityId)}`);
/** An entity as the merge list shows it: how many of your readable documents name it. */
export interface GraphEntitySummary { entity: GraphEntity; documents: number }
/** The people, companies and places this space's documents name, and whether you may merge them. */
export const graphEntities = (limit = 500) => call<{ entities: GraphEntitySummary[]; canMerge: boolean }>(`/graph/entities?limit=${limit}`);
/** `mergeIds` are the same as `entityId`: everything said about them moves to it. */
export const mergeGraphEntities = (entityId: string, mergeIds: string[]) =>
  call<{ entity: GraphEntity; merged: number; moved: number; superseded: number }>(
    `/graph/entities/${encodeURIComponent(entityId)}/merge`, { method: 'POST', body: JSON.stringify({ mergeIds }) });
export type Task = import('@canopy/scope-drive/spec/model').Task;
export type TaskStatus = import('@canopy/scope-drive/spec/model').TaskStatus;
export type TaskRecurrence = import('@canopy/scope-drive/spec/model').TaskRecurrence;
export type TaskFrequency = import('@canopy/scope-drive/spec/model').TaskFrequency;
export type UpdatedTask = import('@canopy/scope-drive/spec/model').UpdatedTask;
export type TaskList = import('@canopy/scope-drive/spec/model').TaskList;
export type TaskListKind = import('@canopy/scope-drive/spec/model').TaskListKind;
export type TaskSettings = import('@canopy/scope-drive/spec/model').TaskSettings;
export type CalendarEvent = import('@canopy/scope-drive/spec/model').CalendarEvent;
export type Project = import('@canopy/scope-drive/spec/model').Project;
export type ProjectStatus = import('@canopy/scope-drive/spec/model').ProjectStatus;
export type Store = import('@canopy/scope-drive/spec/model').Store;
export type StoreType = import('@canopy/scope-drive/spec/model').StoreType;
export type ShoppingRead = import('@canopy/scope-drive/spec/model').ShoppingRead;
/**
 * The space's tasks: open ones soonest due first; `all` adds the most recently finished. `me` is
 * who the caller is in this space, which is what a task's `assignee` is compared against.
 */
export const listTasks = (show: 'open' | 'all' = 'open', listId?: string, selectedSite = site, projectId?: string) =>
  call<{ tasks: Task[]; steps: Task[]; lists: TaskList[]; settings: TaskSettings; canWrite: boolean; me: string }>(
    `/tasks?show=${show}${listId ? `&listId=${encodeURIComponent(listId)}` : ''}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`, undefined, selectedSite);
export type { AllTasks, SpaceTasks, TaskPerson } from '../../src/task-routes';
/** The tasks of every space this login can enter, each with who the caller is there and who a task can go to. */
export const listAllTasks = (show: 'open' | 'all' = 'open', selectedSite = site) =>
  call<import('../../src/task-routes').AllTasks>(`/all-tasks?show=${show}`, undefined, selectedSite);
/** `assignee` is a principal of the space the task goes to; a principal means nothing in another space. */
export interface NewTask {
  /** Added as the last step of this task. */
  parentId?: string;
  title: string; notes?: string; due?: string | null; recurrence?: TaskRecurrence | null; assignee?: string | null; listId?: string | null;
  projectId?: string | null; milestone?: boolean; storeType?: StoreType | null; storeId?: string | null;
  showFrom?: string | null;
  /** How long before it is due it shows: `P3D`, `P2W`, `always`; null follows the space. */
  showBefore?: string | null;
}
export const createTask = (input: NewTask, selectedSite = site) =>
  call<Task>('/tasks', { method: 'POST', body: JSON.stringify(input) }, selectedSite);
/** Change a task as read: a 409 means someone changed it since, so read it again. */
export interface TaskChange {
  title?: string; notes?: string; due?: string | null; status?: TaskStatus; recurrence?: TaskRecurrence | null; assignee?: string | null; listId?: string | null;
  projectId?: string | null; milestone?: boolean; storeType?: StoreType | null; storeId?: string | null;
  showFrom?: string | null;
  showBefore?: string | null;
}
/** How many days before it is due the space shows a task that names no show-from date of its own. */
export const updateTaskSettings = (settings: TaskSettings, selectedSite = site) =>
  call<TaskSettings>('/task-settings', { method: 'PUT', body: JSON.stringify(settings) }, selectedSite);
export const updateTask = (taskId: string, revision: number, change: TaskChange, selectedSite = site) =>
  call<UpdatedTask>(`/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: JSON.stringify({ revision, ...change }) }, selectedSite);
export const deleteTask = (taskId: string, selectedSite = site) => call<{ ok: true }>(`/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }, selectedSite);

// A task's steps, log and links (`spec/task-work.ts` in `@canopy/scope-drive`).
export type TaskActivity = import('@canopy/scope-drive/spec/model').TaskActivity;
export type TaskLink = import('@canopy/scope-drive/spec/model').TaskLink;
export interface TaskDetail { task: Task; steps: Task[]; links: TaskLink[]; activity: TaskActivity[]; activityCursor: string | null; hasMoreActivity: boolean; canWrite: boolean }
const taskPath = (taskId: string) => `/tasks/${encodeURIComponent(taskId)}`;
/** A task with its steps, links and log. */
export const getTask = (taskId: string, selectedSite = site) => call<TaskDetail>(taskPath(taskId), undefined, selectedSite);
export const reorderSteps = (taskId: string, order: string[], selectedSite = site) =>
  call<{ steps: Task[] }>(`${taskPath(taskId)}/steps`, { method: 'PUT', body: JSON.stringify({ order }) }, selectedSite);
export const addTaskNote = (taskId: string, body: string, fileId?: string, selectedSite = site) =>
  call<TaskActivity>(`${taskPath(taskId)}/notes`, { method: 'POST', body: JSON.stringify({ body, ...(fileId ? { fileId } : {}) }) }, selectedSite);
export const deleteTaskNote = (taskId: string, noteId: string, selectedSite = site) =>
  call<{ ok: true }>(`${taskPath(taskId)}/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' }, selectedSite);
export const linkTask = (taskId: string, fileId: string, selectedSite = site) =>
  call<TaskLink>(`${taskPath(taskId)}/links`, { method: 'POST', body: JSON.stringify({ kind: 'file', ref: fileId }) }, selectedSite);
export const unlinkTask = (taskId: string, linkId: string, selectedSite = site) =>
  call<{ ok: true }>(`${taskPath(taskId)}/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' }, selectedSite);
/** The tasks a document is linked to. */
export const fileTasks = (fileId: string) =>
  call<{ tasks: (Task & { linkId: string })[]; canWrite: boolean }>(`/files/${encodeURIComponent(fileId)}/tasks`);
/** Every task's log after `after`, oldest first. */
export const taskActivity = (after: string | null, selectedSite = site) =>
  call<{ entries: TaskActivity[]; cursor: string | null; hasMore: boolean }>(`/task-activity?limit=500${after ? `&after=${after}` : ''}`, undefined, selectedSite);
/** A further list for the space: of things to do, or a shopping list. */
export const createTaskList = (name: string, kind: TaskListKind) =>
  call<TaskList>('/task-lists', { method: 'POST', body: JSON.stringify({ name, kind }) });
export const updateTaskList = (listId: string, revision: number, change: { name?: string; kind?: TaskListKind }) =>
  call<TaskList>(`/task-lists/${encodeURIComponent(listId)}`, { method: 'PATCH', body: JSON.stringify({ revision, ...change }) });
/** Removes the list and everything on it. */
export const deleteTaskList = (listId: string) => call<{ ok: true }>(`/task-lists/${encodeURIComponent(listId)}`, { method: 'DELETE' });
export type ListSuggestions = import('@canopy/scope-drive/spec/model').ListSuggestions;
/** What a shopping list suggests buying again, and everything bought on it before. */
export const listSuggestions = (listId: string) => call<ListSuggestions>(`/task-lists/${encodeURIComponent(listId)}/suggestions`);
/** "Not now" for a suggested item: held back for about one of its rhythms, unless bought. */
export const snoozeSuggestion = (listId: string, key: string) =>
  call<{ until: string }>(`/task-lists/${encodeURIComponent(listId)}/snoozes`, { method: 'POST', body: JSON.stringify({ key }) });
/** What the calendar shows between two local dates (`to` exclusive): events, and open tasks due then. */
export const readCalendar = (from: string, to: string, selectedSite = site) =>
  call<{ events: CalendarEvent[]; tasks: Task[]; canWrite: boolean; me: string }>(`/calendar?from=${from}&to=${to}`, undefined, selectedSite);
export interface EventInput { title: string; notes?: string; location?: string; allDay: boolean; start: string; end: string; timeZone?: string | null }
export const createEvent = (input: EventInput, selectedSite = site) => call<CalendarEvent>('/events', { method: 'POST', body: JSON.stringify(input) }, selectedSite);
export const updateEvent = (eventId: string, revision: number, change: Partial<EventInput>, selectedSite = site) =>
  call<CalendarEvent>(`/events/${encodeURIComponent(eventId)}`, { method: 'PATCH', body: JSON.stringify({ revision, ...change }) }, selectedSite);
export const deleteEvent = (eventId: string, selectedSite = site) => call<{ ok: true }>(`/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' }, selectedSite);
/** The selected space's settings, or (for a flow's categories) another space's the caller can read. */
export const getSpaceSettings = (selectedSite = site) => call<import('../../src/space-settings').SpaceSettings>('/space-settings', undefined, selectedSite);
/** The space's saved metadata views, which any member may read and only an owner edits. */
export const getSpaceViews = (selectedSite = site) => call<import('./space-views').SpaceViews>('/space-views', undefined, selectedSite);
export const updateSpaceSettings = (settings: import('../../src/space-settings').SpaceSettings, selectedSite = site) => call<import('../../src/space-settings').SpaceSettings>('/space-settings', {method:'PATCH',body:JSON.stringify(settings)}, selectedSite);
export type DriveSource = import('../../src/source-routes').DriveSource;
/** The a3doc folder a space mirrors, or null; any member may read it, to know what the space allows. */
/** Delete a space this login owns. The platform archives it; it leaves the switcher at once. */
export const deleteSite = (slug: string) => call<void>(`/sites/${encodeURIComponent(slug)}`, { method: 'DELETE' });
/** The source wants a person to sign in again: nothing syncs until someone who manages the space does. */
export type SourceSignIn = import('../../src/source-routes').SourceSignIn;
/** `waiting`: how many files are held until then. */
export type ConnectedSource = DriveSource & { signIn?: SourceSignIn; waiting?: number };
export const getSource = () => call<{ source: DriveSource | null; signIn?: SourceSignIn; waiting?: number }>('/source')
  .then(({ source, signIn, waiting }): ConnectedSource | null => source && signIn ? { ...source, signIn, ...(waiting ? { waiting } : {}) } : source);
export interface SourceSyncReport { at: string; complete: boolean; total: number; read: number; skipped: number; skippedContainers: number[]; files: number }
/** `backup`: an S3 space's backup folders (see `SourceBackup`); `null` copies everything, or the source has none. */
export interface SourceStatus { source: DriveSource | null; binding: { status: string; lastSyncedAt: string | null; lastError: { at: string; message: string } | null } | null; report?: SourceSyncReport | null; signIn?: SourceSignIn | null; waiting?: number; backup?: string[] | null }
export const getSourceStatus = (selectedSite = currentSite()) => call<SourceStatus>('/source/status', undefined, selectedSite);
/** Where something is connected: a space (`/source`, with its site), or the caller's own inbox (`/messages`). */
export interface ConnectPlace { prefix: '/source' | '/messages'; site?: string }
/** A connection under way (`src/connect-routes.ts`). `formUrl` is the platform's form, the only place a credential is typed. */
export type Connect = import('../../src/connect-routes').Connect;
export interface NewConnect {
  provider: string;
  /** A space's source: the folder it mirrors, and for a bucket the folders copied into Canopy. */
  folder?: string; backup?: string[];
  /** The same account with a new credential, or (`stored`) with the one the platform holds. */
  again?: boolean; stored?: boolean;
  /** An account of the person's own: which one gets a new credential, how far back to read, and whose repositories. */
  sourceId?: string; backfillDays?: number; owner?: string;
}
export const startConnect = (at: ConnectPlace, input: NewConnect) => call<Connect>(`${at.prefix}/connects`, { method: 'POST', body: JSON.stringify(input) }, at.site);
export const listConnects = (at: ConnectPlace) => call<{ connects: Connect[] }>(`${at.prefix}/connects`, undefined, at.site);
export const answerConnectCode = (at: ConnectPlace, { id, provider }: Pick<Connect, 'id' | 'provider'>, address: string) =>
  call<Connect>(`${at.prefix}/connects/${encodeURIComponent(id)}/code`, { method: 'POST', body: JSON.stringify({ provider, address }) }, at.site);
export const cancelConnect = (at: ConnectPlace, id: string) => call<void>(`${at.prefix}/connects/${encodeURIComponent(id)}`, { method: 'DELETE' }, at.site);
/** Sets an S3 space's backup folders: only their files are copied into Canopy's storage. */
export const setSourceBackup = (backup: string[]) => call<{ backup: string[] | null }>('/source/backup', { method: 'PUT', body: JSON.stringify({ backup }) });
export const disconnectSource = (selectedSite = currentSite()) => call<void>('/source', { method: 'DELETE' }, selectedSite);

/** The space's mail address (#357), as the platform keeps it, beside what this drive has filed. */
export interface SpaceMail {
  address: { address: string; allowlist: string[]; createdAt: string; stats: { received: number; delivered: number; rejected: number; deadLettered: number; pending: number; lastReceivedAt: string | null; lastRejectReason: string | null } } | null;
  connected: boolean;
  messages: number;
  lastReceivedAt: string | null;
  /** A change is still with the platform. */
  pending?: boolean;
}
export const getSpaceMail = (selectedSite = site) => call<SpaceMail>('/mail', undefined, selectedSite);
export const changeSpaceMail = (body: { action: 'request' | 'rotate'; allowlist?: string[] } | { action: 'revoke' }, selectedSite = site) =>
  call<SpaceMail>('/mail', { method: 'POST', body: JSON.stringify(body) }, selectedSite);
export type SourceSyncOutcome = import('../../src/source-routes').SourceSyncOutcome;
/** **Sync now**: poll the space's a3doc binding at once; the platform allows one a minute. */
export const syncSource = (selectedSite = currentSite()) => call<SourceSyncOutcome>('/source/sync', { method: 'POST' }, selectedSite);
export type FolderRefresh = import('../../src/source-routes').FolderRefresh;
export type FolderRefreshAnswer = import('../../src/source-routes').FolderRefreshAnswer;
/**
 * Check one folder of a connected space against its source: asked on opening it, and with `force`
 * by its refresh button. Cheap to repeat: the server asks the source only when the folder is not
 * fresh and no check is under way, and answers the folder's state either way.
 */
export const refreshSourceFolder = (folderId: string, force = false) =>
  call<FolderRefreshAnswer>(`/source/folders/${encodeURIComponent(folderId)}/refresh`, { method: 'POST', body: JSON.stringify({ force }) });
export interface PluginInstall { id: string; plugin_id: string; principal: string; manifest_json: string; source?: string; source_kind?: string; source_ref?: string; resolved?: string; source_sha256?: string; code_ref?: string | null; used_for_json?: string; granted_capabilities?: string; enabled: number; updated_at: string }
export const listPlugins = () => call<{ plugins: PluginInstall[] }>('/plugins');
export type PluginProvenance = { kind: 'inline' | 'github' | 'npm' | 'zip' | 'bundled'; ref: string; resolved: string; token?: string };
export const importGithubPlugin = (repo: string, ref?: string, path?: string, selectedSite = site) => call<{manifest: unknown; source: string; provenance: PluginProvenance}>('/plugin-import/github', {method:'POST', body:JSON.stringify({repo,ref:ref || undefined,path:path || undefined})}, selectedSite);
export const importNpmPlugin = (name: string, version?: string, selectedSite = site) => call<{manifest: unknown; source: string; provenance: PluginProvenance}>('/plugin-import/npm', {method:'POST', body:JSON.stringify({name,version:version || undefined})}, selectedSite);
export const savePlugin = (manifest: unknown, source: string, expectedRevision: string | null, forSpace = false, acceptCapabilities?: unknown, provenance?: PluginProvenance) => call<PluginInstall>('/plugins', {method: 'PUT', body: JSON.stringify({manifest, source, expectedRevision, forSpace, acceptCapabilities, importToken: provenance?.token})});
export const togglePlugin = (id: string, enabled: boolean) => call<PluginInstall>(`/plugins/${encodeURIComponent(id)}`, {method: 'PATCH', body: JSON.stringify({enabled})});
export const removePlugin = (id: string, selectedSite = site) => call<{id: string}>(`/plugins/${encodeURIComponent(id)}`, {method: 'DELETE'}, selectedSite);

/** The code of an install, by its fingerprint: that address never answers anything else. */
export async function viewerCode(id: string, sha256: string, selectedSite = site): Promise<string> {
  return (await request(`/plugins/${encodeURIComponent(id)}/code/${encodeURIComponent(sha256)}`, undefined, selectedSite)).text();
}
export async function pluginSource(id: string, revision: string): Promise<PluginInstall & { source: string }> {
  const row = await call<PluginInstall & { source: string }>(`/plugins/${encodeURIComponent(id)}/source?revision=${encodeURIComponent(revision)}`);
  // One added in the new Canopy keeps its code in the store and not in the row.
  return row.code_ref ? { ...row, source: await viewerCode(id, row.source_sha256!) } : row;
}
/** Add a viewer of one's own to a space, or replace the one there with the same id. */
export const keepViewer = (viewer: { manifest: unknown; source: string; acceptCapabilities: unknown; provenance?: PluginProvenance; expectedRevision: string | null }, selectedSite: string) =>
  call<{ id: string }>('/viewers', { method: 'PUT', body: JSON.stringify({ ...viewer, importToken: viewer.provenance?.token }) }, selectedSite);
/** The kinds of file a viewer is always used for, and whether it may save them. */
export const setViewerKinds = (id: string, kinds: string[], selectedSite: string, maySave?: boolean) =>
  call<{ kinds: string[] }>(`/plugins/${encodeURIComponent(id)}/kinds`, { method: 'PUT', body: JSON.stringify({ kinds, maySave }) }, selectedSite);

/** A WebDAV app password as listed: the secret itself is only returned once, at creation. */
export interface AppPassword { id: string; name: string; created_at: number; last_used_at: number | null }
export const listAppPasswords = () => call<{ passwords: AppPassword[] }>('/app-passwords');
export const createAppPassword = (name: string) =>
  call<AppPassword & { password: string }>('/app-passwords', { method: 'POST', body: JSON.stringify({ name }) });
export const revokeAppPassword = (id: string) => call<void>(`/app-passwords/${encodeURIComponent(id)}`, { method: 'DELETE' });
/** Where a WebDAV client connects. Every space this login can enter is a folder under it. */
export const webdavUrl = () => `${window.location.origin}/dav/`;

// ---------------------------------------------------------------------------------------------
// Projects and stores (`spec/projects.ts`)

/** The space's projects, active first, each with what is done and still to buy. */
export const listProjects = (selectedSite = site) =>
  call<{ projects: Project[]; canWrite: boolean; me: string }>('/projects', undefined, selectedSite);
export const getProject = (projectId: string, selectedSite = site) => call<Project>(`/projects/${encodeURIComponent(projectId)}`, undefined, selectedSite);
export interface NewProject {
  name: string; description?: string; status?: ProjectStatus; startDate?: string | null; targetDate?: string | null; emoji?: string | null; color?: string | null;
}
export type ProjectChange = Partial<NewProject> & { notes?: string };
export const createProject = (input: NewProject, selectedSite = site) => call<Project>('/projects', { method: 'POST', body: JSON.stringify(input) }, selectedSite);
/** Change a project as read: a 409 means someone changed it since. */
export const updateProject = (projectId: string, revision: number, change: ProjectChange, selectedSite = site) =>
  call<Project>(`/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify({ revision, ...change }) }, selectedSite);
/** Removes the project only: its tasks, list and folder stay. */
export const deleteProject = (projectId: string, selectedSite = site) =>
  call<{ ok: true }>(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }, selectedSite);

export const listStores = () => call<{ stores: Store[]; canWrite: boolean }>('/stores');
export const createStore = (name: string, types: StoreType[], selectedSite = site) =>
  call<Store>('/stores', { method: 'POST', body: JSON.stringify({ name, types }) }, selectedSite);
export const updateStore = (storeId: string, revision: number, change: { name?: string; types?: StoreType[] }, selectedSite = site) =>
  call<Store>(`/stores/${encodeURIComponent(storeId)}`, { method: 'PATCH', body: JSON.stringify({ revision, ...change }) }, selectedSite);
/** Items pinned to it keep their type. */
export const deleteStore = (storeId: string, selectedSite = site) =>
  call<{ ok: true }>(`/stores/${encodeURIComponent(storeId)}`, { method: 'DELETE' }, selectedSite);
/** Every open thing to buy in the space, with the lists, projects and stores to sort it by store. */
export const readShopping = (selectedSite = site, after: string | null = null) =>
  call<ShoppingRead>(`/shopping${after ? `?after=${encodeURIComponent(after)}` : ''}`, undefined, selectedSite);

/**
 * A person's inbox for their GitHub (and later Slack) conversations: a space of their own that no
 * list of spaces shows. Messages are read from it with the generated client (`x-site: <slug>`);
 * these calls find it, make it, and connect accounts to it (`src/message-routes.ts`).
 */
export interface MessageInbox { slug: string; ready: boolean }
export const getMessageInbox = () => call<{ inbox: MessageInbox | null }>('/messages/inbox');
/** Takes someone who manages a space, any space: `selectedSite` only says which one proves it. */
export const createMessageInbox = (selectedSite = site) => call<{ inbox: MessageInbox }>('/messages/inbox', { method: 'POST' }, selectedSite);
export type { GithubAccountStatus as GithubAccount } from '../../src/github-accounts';
/** What each connected GitHub token is for, when it expires, and whether GitHub still takes it. */
export const getGithubAccounts = () => call<{ accounts: GithubAccountStatus[] }>('/messages/github');
/** GitHub is asked in a moment, so the answer is there the next time the accounts are read. */
export const checkGithubAccount = (sourceId: string) =>
  call<{ account: GithubAccountStatus | null }>(`/messages/github/${encodeURIComponent(sourceId)}/check`, { method: 'POST' });
export const disconnectMessageSource = (sourceId: string, keep: boolean) =>
  call<{ id: string }>(`/messages/sources/${encodeURIComponent(sourceId)}${keep ? '?keep=1' : ''}`, { method: 'DELETE' });
export const syncMessages = () =>
  call<{ synced: { sourceId: string; outcome: string; error?: string }[] }>('/messages/sync', { method: 'POST' });
