import { errorCodeOf, substratError } from '@substrat-run/contracts';
import { connectors } from './connectors.js';
import { hasFolderChecks } from './folder-checks.js';
import { declareConnectorEvents } from '@substrat-run/vertical-host/connectors';
import { mountMemberRemoval } from './member-removal-route.js';
import { mountMembers } from './members-route.js';
import { claimSafeInvite, claimSafeInviteByCapability, unbindProtectedPrincipal, mountInviteGuards, projectedInviteRoles } from './invite-safety.js';
import { mountForgetCached } from './forget-cached-route';
import { mountInviteSite } from './invite-site-route.js';
import { mountSpaceSettings, mountSpaceViews } from './space-settings-routes.js';
import { mountSource, type DriveSource } from './source-routes.js';
import { switchAwareFetch } from './source-switch.js';
import { mountMessages } from './message-routes.js';
import { mountMail } from './mail-routes.js';
import { spaceSettingsSchema, parseSpaceSettings, provisionSpaceSettings, type SpaceSettings } from './space-settings.js';
import { bindSpaceCreator, reserveSpaceCreation } from './space-creation.js';
import { importGithubPlugin } from './github-plugin-import.js';
import { importNpmPlugin } from './npm-plugin-import.js';
import { normalizeNpmRegistry } from '@canopy/plugin-sources';
import { mountViewers } from './viewer-routes.js';
import { signPluginImport, verifyPluginImport } from './plugin-import-attestation.js';
import { defaultAttachmentExtractors } from '@substrat-run/attachment-extractors';
import { createModelHost } from '@substrat-run/vertical-host/model';
import { reportUsage } from './model-usage.js';
import { AUTO_LABEL_JOB, autoLabelJob, DEFAULT_DOCUMENT_AI_MODEL, latestWrote, manualInstance, MAX_TEXT_CHARS, planRun, settledBy, type AutoLabelPayload } from './document-ai.js';
import { mountLabel } from './label-routes.js';
import { mountProcessing, type RunRecord } from './processing-routes.js';
import { alreadyReadBy, EXTRACT_ENTITIES_JOB, extractEntitiesJob, manualExtractInstance, type ExtractPayload } from './entity-extraction.js';
import { mountExtract } from './extract-routes.js';
import { isLockedName } from './editable-text.js';
import { DEFAULT_SORTING_MODEL, SORT_INSTANCE, SORT_JOB, SORT_TEXT_CHARS, sortJob, SUGGEST_JOB, suggestJob, type SortingModel, type SpacePayload } from './sorting.js';
import { mountSorting } from './sorting-routes.js';
import { AUTOMATION_JOB, automationJob, DISPATCH_INSTANCE, FLOW_BACKFILL_JOB, flowBackfillJob, FLOW_RUN_JOB, flowRunJob, type AutomationDeps, type Bytes } from './automation.js';
import { mountFlows, type FlowAccess } from './flow-routes.js';
import { mountTasks, refused } from './task-routes.js';
import { keepFromTokens, readInboxAccess, writeInboxAccess, type InboxAccessLevel } from './inbox-assistants.js';
import { calledByAssistant } from './assistant-caller.js';
import { assistantAccess, mountAssistantMcp } from './assistant-mcp.js';
import * as flowDirectory from './flow-directory.js';
import type { DirectoryFlow, FlowScopes, SaveFlow } from './flow-directory.js';
import { driveOperations, scheduleDue, triggerOf } from '@canopy/scope-drive/spec/model';
import { DEFAULT_ASSISTANT_MODEL, mountAssistant } from './assistant.js';
/**
 * The drive as a deployable Substrat vertical — sandbox-clean and control-plane-less:
 * the shape `substrat push` deploys into the platform's dispatch namespace.
 *
 * Its only durable stores are its own DO classes: `SCOPE` (kernel + the drive module,
 * bundled — one per space), `AUTH` (the tenant's identity directory) and `SWEEPER`
 * (this deployment's own timer). No control-plane binding, no service bindings — the
 * platform refuses those, and a vertical that needed one would be asking to reach
 * outside its own tenancy.
 *
 * `substrat push` derives the deploy config from `substrat.runtimeNeeds` in
 * package.json; no wrangler config is authored for the hosted path. `wrangler.jsonc`
 * exists for local `wrangler dev` only.
 *
 * ── The auth seam ───────────────────────────────────────────────────────────────
 * One path, in every environment: the configured OIDC issuer verifies the request
 * and hands back a subject; the tenant's `IdentityDO` maps that subject to a
 * principal in THIS scope. There is deliberately no dev header — a header naming the
 * caller is an impersonation bypass one environment variable away from being live,
 * and canopy already learned that lesson on its own API.
 *
 * The issuer is per-install configuration, not code: an install points this at
 * authhero (canopy's own issuer) or at anything else that speaks OIDC.
 * ─────────────────────────────────────────────────────────────────────────────────
 */
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import {
  blobStoreBindingName,
  moduleId,
  principalId,
  scopeId,
  tenantId,
  type PrincipalId,
  type ScopeId,
  type TenantId,
} from '@substrat-run/contracts';
import {
  CloudflareScopeHost,
  defineScopeDO,
  defineScopeSweeperDO,
  SCOPE_SWEEPER_NAME,
  type ScopeSweeperDo,
} from '@substrat-run/adapter-cloudflare';
import type { DurableObjectNamespace, DurableObjectStub } from '@cloudflare/workers-types';
import { ulid, type FetchLike, type ScopeStub } from '@substrat-run/kernel';
import { invocationLog, kickFlags, mountLiveReads, mountPlatformSurface, mountSourceItemOpen, mountSourceUpload, problemResponse, readRoutedNode, RouterAssertionError } from '@substrat-run/vertical-host';
import {
  AuthConfigError,
  IdentityDO as PlatformIdentityDO,
  instanceAuthFor,
  mintOwnerClaimLink,
  observePlace,
  placesReporter,
  reportScopeMembers,
  resetPlacesMemo,
  sha256Hex,
  type AuthProvider,
  type IdentityStub,
  type InstanceAuth,
} from '@substrat-run/vertical-auth';
/**
 * The subpath, not the barrel. `mountInviteRoutes` is the one module in `vertical-auth`
 * that imports `hono` at runtime, and the package keeps it off its index so a consumer
 * wanting only an `AuthProvider` does not resolve a peer it never uses.
 */
import { mountInviteRoutes } from '@substrat-run/vertical-auth/invite-routes';
import { mountOwnerClaim } from '@substrat-run/vertical-auth/owner-claim-routes';
import { mountApi } from '@canopy/scope-drive/routes';
import { placesFetch } from './places-fetch.js';
import { takeUpload } from './upload-limit';
import { appPasswordName, createAppPassword, listAppPasswords, mintAppPassword, revokeAppPassword, verifyAppPassword, type AppPassword } from './app-passwords';
import { mountWebdav } from './webdav';
import { claimUploadFolderLink, claimUploadLink, createUploadFolderLink, createUploadLink, endUploadFolderLink, peekUploadFolderLink, peekUploadLink } from './upload-links.js';
import { isConnected, mountUploadFolderLinks, mountUploadLinks, uploadToFolder, type UploadFolderLink, type UploadLink, type UploadTarget } from './upload.js';
import { mountFileContent, type FileContentRecord } from './file-content.js';
import { mountTextContent, type TextContentRecord } from './text-content.js';
import { INVITABLE_ROLE_KEYS, MODULES, OWNER_ROLE_KEY, ROLES } from './provision.js';
import { DIRECT_UPLOAD_STEPS, driveManifest, DRIVE_PERM, OPEN_FROM_SOURCE } from '@canopy/scope-drive';


/**
 * The scope-DO class = the app binary: kernel + the drive module, bundled. One
 * instance per space, and the reason a space's data is reachable only through it.
 */
export const ScopeDO = defineScopeDO(MODULES, {});

/** The tenant's identity directory: subject → principal, and the owner seat. */
/** The tenant-local owner handoff for spaces created by a signed-in user. */
export class IdentityDO extends PlatformIdentityDO {
  override async unbindPrincipal(scope: string, principal: string): Promise<string[]> {
    return this.ctx.storage.transactionSync(()=>unbindProtectedPrincipal(this.ctx.storage.sql,scope,principal));
  }
  async existingBinding(scope: string, subject: string): Promise<string | null> {
    return this.ctx.storage.sql.exec<{principal:string}>('SELECT principal FROM identity WHERE scope_id = ? AND sub = ?',scope,subject).toArray()[0]?.principal ?? null;
  }
  override async claimInvite(scope: string, subject: string, hash: string): Promise<string | null> {
    return this.ctx.storage.transactionSync(()=>claimSafeInvite(this.ctx.storage.sql,scope,subject,hash));
  }
  /** The capability-era accept gets the same protection as the legacy one: never rebind a login. */
  override async claimInviteByCapability(scope: string, subject: string, capabilityId: string, principal: string): Promise<string | null> {
    return this.ctx.storage.transactionSync(()=>claimSafeInviteByCapability(this.ctx.storage.sql,scope,subject,capabilityId,principal));
  }
  async readSpaceSettings(scope: string): Promise<SpaceSettings | null> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_space_settings (scope_id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.ctx.storage.sql.exec<{value: string}>('SELECT value FROM canopy_space_settings WHERE scope_id = ?', scope).toArray()[0];
    return parseSpaceSettings(row?.value);
  }
  async deleteSpaceSettings(scope: string): Promise<void> {
    this.ctx.storage.sql.exec('DELETE FROM canopy_space_settings WHERE scope_id = ?', scope);
  }
  async writeSpaceSettings(scope: string, value: SpaceSettings): Promise<void> {
    const settings = spaceSettingsSchema.parse(value);
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_space_settings (scope_id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT INTO canopy_space_settings (scope_id, value) VALUES (?, ?) ON CONFLICT(scope_id) DO UPDATE SET value=excluded.value', scope, JSON.stringify(settings));
  }
  async deferSite(scope: string, slug: string, name: string): Promise<void> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_pending_sites (scope_id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO canopy_pending_sites VALUES (?, ?, ?)', scope, slug, name);
  }
  override async resolvePrincipal(scope: string, subject: string): Promise<string | null> {
    const principal = await super.resolvePrincipal(scope, subject);
    if (principal) {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_pending_sites (scope_id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL)');
      const site = this.ctx.storage.sql.exec<{slug:string;name:string}>('SELECT slug, name FROM canopy_pending_sites WHERE scope_id = ?', scope).toArray()[0];
      if (site) { await this.recordSite(scope, site.slug, site.name); this.ctx.storage.sql.exec('DELETE FROM canopy_pending_sites WHERE scope_id = ?', scope); }
    }
    return principal;
  }
  async bindCreatingOwner(scope: string, owner: string, subject: string): Promise<void> {
    this.ctx.storage.transactionSync(() => bindSpaceCreator(this.ctx.storage.sql, scope, owner, subject));
  }
  async reserveSpace(slug: string, subject: string, owner: string): Promise<{owner:string;error?:'cap'|'rate'|'conflict'}> {
    return this.ctx.storage.transactionSync(() => reserveSpaceCreation(this.ctx.storage.sql, slug, subject, owner, Date.now()));
  }
  /**
   * Each login's inbox: the space its GitHub and Slack conversations land in
   * (`communication-sources.md` §2). One per login, claimed before it is asked for, so two tabs
   * asking at once make one. It is a space only to the platform; no list of spaces shows it.
   */
  private inboxes() {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_inboxes (subject TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE)');
    return this.ctx.storage.sql;
  }
  async claimInbox(subject: string, slug: string): Promise<string> {
    const sql = this.inboxes();
    sql.exec('INSERT OR IGNORE INTO canopy_inboxes (subject, slug) VALUES (?, ?)', subject, slug);
    return sql.exec<{ slug: string }>('SELECT slug FROM canopy_inboxes WHERE subject = ?', subject).toArray()[0]!.slug;
  }
  async forgetInbox(subject: string, slug: string): Promise<void> {
    this.inboxes().exec('DELETE FROM canopy_inboxes WHERE subject = ? AND slug = ?', subject, slug);
  }
  async inboxOf(subject: string): Promise<string | null> {
    return this.inboxes().exec<{ slug: string }>('SELECT slug FROM canopy_inboxes WHERE subject = ?', subject).toArray()[0]?.slug ?? null;
  }
  /**
   * Whether a scope is somebody's inbox. An inbox is unlisted and unshareable (decision A,
   * `communication-sources.md` §2): nobody is invited into it, so every people route refuses it.
   * One inbox per login, so the walk is over a household's handful.
   */
  async isInbox(scope: string): Promise<boolean> {
    for (const { slug } of this.inboxes().exec<{ slug: string }>('SELECT slug FROM canopy_inboxes').toArray()) {
      if (await this.resolveSiteScope(slug) === scope) return true;
    }
    return false;
  }
  /** What this login lets its assistants do in its inbox (`inbox-assistants.ts`). */
  async inboxAssistants(subject: string): Promise<InboxAccessLevel> {
    return readInboxAccess(this.ctx.storage.sql, subject);
  }
  async setInboxAssistants(subject: string, access: InboxAccessLevel): Promise<void> {
    writeInboxAccess(this.ctx.storage.sql, subject, access);
  }
  /** The same for a scope: closed in anyone else's inbox, and null where it is no inbox at all. */
  async inboxAssistantsIn(scope: string, subject: string): Promise<InboxAccessLevel | null> {
    const mine = await this.inboxOf(subject);
    if (mine && await this.resolveSiteScope(mine) === scope) return readInboxAccess(this.ctx.storage.sql, subject);
    return await this.isInbox(scope) ? 'off' : null;
  }
  /** The spaces, without anyone's inbox: the switcher, the assistant and every cross-space list read this. */
  override async listSites() {
    const inboxes = new Set(this.inboxes().exec<{ slug: string }>('SELECT slug FROM canopy_inboxes').toArray().map((r) => r.slug));
    return (await super.listSites()).filter((site) => !inboxes.has(site.slug));
  }
  async rememberSpaceCreator(owner: string, subject: string): Promise<void> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_space_creators (owner TEXT PRIMARY KEY, subject TEXT NOT NULL)');
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO canopy_space_creators (owner, subject) VALUES (?, ?)', owner, subject);
  }
  async spaceCreator(owner: string): Promise<string | null> {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS canopy_space_creators (owner TEXT PRIMARY KEY, subject TEXT NOT NULL)');
    return this.ctx.storage.sql.exec<{ subject: string }>('SELECT subject FROM canopy_space_creators WHERE owner = ?', owner).toArray()[0]?.subject ?? null;
  }
  async createAppPassword(id: string, subject: string, name: string, tokenHash: string): Promise<AppPassword | { error: 'limit' }> {
    return this.ctx.storage.transactionSync(() => createAppPassword(this.ctx.storage.sql, { id, sub: subject, name, tokenHash, now: Date.now() }));
  }
  async listAppPasswords(subject: string): Promise<AppPassword[]> {
    return listAppPasswords(this.ctx.storage.sql, subject);
  }
  async revokeAppPassword(subject: string, id: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => revokeAppPassword(this.ctx.storage.sql, subject, id));
  }
  async verifyAppPassword(tokenHash: string): Promise<string | null> {
    return verifyAppPassword(this.ctx.storage.sql, tokenHash, Date.now());
  }
  // Upload links for assistants (`upload-links.ts`): per login, beside its app passwords.
  async createUploadLink(link: Omit<UploadLink, 'expiresAt'> & { tokenHash: string }): Promise<{ ok: true; expiresAt: number } | { error: 'limit' }> {
    return this.ctx.storage.transactionSync(() => createUploadLink(this.ctx.storage.sql, { ...link, now: Date.now() }));
  }
  async peekUploadLink(tokenHash: string): Promise<UploadLink | null> {
    return peekUploadLink(this.ctx.storage.sql, tokenHash, Date.now());
  }
  async claimUploadLink(tokenHash: string): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => claimUploadLink(this.ctx.storage.sql, tokenHash, Date.now()));
  }
  async createUploadFolderLink(link: Omit<UploadFolderLink, 'expiresAt'> & { tokenHash: string }): Promise<{ ok: true; expiresAt: number } | { error: 'limit' }> {
    return this.ctx.storage.transactionSync(() => createUploadFolderLink(this.ctx.storage.sql, { ...link, now: Date.now() }));
  }
  async peekUploadFolderLink(tokenHash: string): Promise<UploadFolderLink | null> {
    return peekUploadFolderLink(this.ctx.storage.sql, tokenHash, Date.now());
  }
  async claimUploadFolderLink(tokenHash: string): Promise<number | null> {
    return this.ctx.storage.transactionSync(() => claimUploadFolderLink(this.ctx.storage.sql, tokenHash, Date.now()));
  }
  async endUploadFolderLink(tokenHash: string): Promise<void> {
    endUploadFolderLink(this.ctx.storage.sql, tokenHash);
  }
  // Flows belong to the install, so they live here beside its spaces (`flow-directory.ts`).
  async listFlows(): Promise<{ flow: DirectoryFlow; scopes: FlowScopes }[]> {
    return flowDirectory.listFlows(this.ctx.storage.sql);
  }
  async flowsWatching(scope: string): Promise<DirectoryFlow[]> {
    return flowDirectory.flowsWatching(this.ctx.storage.sql, scope);
  }
  async saveFlow(input: SaveFlow, create: boolean): Promise<DirectoryFlow | { error: 'limit' | 'not_found' }> {
    return this.ctx.storage.transactionSync(() => flowDirectory.saveFlow(this.ctx.storage.sql, input, create));
  }
  async importFlow(input: Parameters<typeof flowDirectory.importFlow>[1]): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => flowDirectory.importFlow(this.ctx.storage.sql, input));
  }
  async deleteFlow(id: string): Promise<void> {
    this.ctx.storage.transactionSync(() => flowDirectory.deleteFlow(this.ctx.storage.sql, id));
  }
  async recordFlowOutcome(id: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void> {
    flowDirectory.recordOutcome(this.ctx.storage.sql, id, outcome);
  }
  async flowLastRun(id: string, scope: string): Promise<string | null> {
    return flowDirectory.lastRun(this.ctx.storage.sql, id, scope);
  }
  async markFlowRan(id: string, scope: string, at: string): Promise<void> {
    flowDirectory.markRan(this.ctx.storage.sql, id, scope, at);
  }
  async forgetFlowScope(scope: string): Promise<void> {
    this.ctx.storage.transactionSync(() => flowDirectory.forgetScope(this.ctx.storage.sql, scope));
  }
}

/**
 * This deployment's own timer: a roster-keeping singleton whose alarm runs each
 * provisioned scope's due recurring work. Empty roster costs nothing, and the drive
 * will need it the moment indexing arrives.
 */
const sweeperConfig = {
  versionId: (env) => env.SUBSTRAT_VERSION_ID ?? null,
  intervalMs: 120_000,
  host: hostFor,
  runJobs: true,
  /**
   * Before each pass drives due runs: start the space's automation dispatcher when it has queued
   * arrivals (a connector's sync lands them with no worker code in the way), flows of its own to
   * move out to the install, or a flow watching it whose schedule is due here.
   * Cheap counts first, so a quiet space starts nothing.
   */
  startJobs: async (sweepHost, tenant, scope) => {
    const host = sweepHost as unknown as CloudflareScopeHost;
    const env = envOf.get(host);
    if (!env) return;
    const owner = await ownerScopeFor(env, host, { tenantId: tenant, scopeId: scope });
    if (!owner) return;
    // Model usage lines the pending cap held back go out once the platform has drained, with no new model call needed.
    await owner.invoke('drive/release-model-usage', {}).catch((error: unknown) => {
      console.error('drive.model-usage.release-failed', { error: error instanceof Error ? error.message : String(error) });
    });
    const pending = await owner.invoke<{ queued: number; legacyFlows: number }>('drive/automation-pending');
    if (pending.queued || pending.legacyFlows || await scheduleDueIn(env, { tenantId: tenant, scopeId: scope })) {
      await kickAutomation(host, { tenantId: tenant, scopeId: scope });
    }
  },
  jobStartIntervalMs: 60_000,
} satisfies Parameters<typeof defineScopeSweeperDO<Env>>[0];
export const SweeperDO = defineScopeSweeperDO<Env>(sweeperConfig);

export interface Env {
  SUBSTRAT_VERSION_ID?: string;
  /** One DO per scope — a space's whole database. */
  SCOPE: DurableObjectNamespace;
  /**
   * The per-tenant blob stores attachment bytes live in, bound as `BLOBS__<tenantId>`
   * — one bucket per tenant, minted in the tenant lifecycle rather than at deploy,
   * which is why this is an index signature and not a named binding.
   */
  [blobBinding: string]: unknown;
  /** Per-tenant identity directory. */
  AUTH: DurableObjectNamespace<IdentityDO>;
  /** The roster-keeping sweep singleton. */
  SWEEPER: DurableObjectNamespace;
  /** Local `wrangler dev` only: address an instance when no router asserted one. */
  ALLOW_DEV_NODE?: string;
  ROUTER_SECRET?: string;
  PLATFORM_SECRET?: string;
  /** The control plane's origin, injected on every pushed vertical; the connection relay lives there. */
  CONTROL_PLANE_URL?: string;
  /**
   * Workers AI. The platform binds it on every pushed vertical (#1054); absent under a
   * plain `wrangler dev`, where Document AI logs that it has no model and does nothing.
   */
  AI?: unknown;
  /** Document AI's model as `provider:model`. Default: {@link DEFAULT_DOCUMENT_AI_MODEL}. */
  DOCUMENT_AI_MODEL?: string;
  /** What sorts documents into categories, a decision model. Default: {@link DEFAULT_SORTING_MODEL}. */
  SORTING_AI_MODEL?: string;
  /** Entity extraction's model as `provider:model`. Default: Document AI's. */
  ENTITY_AI_MODEL?: string;
  /** The ⌘K assistant's model as `provider:model`. Default: {@link DEFAULT_ASSISTANT_MODEL}. */
  ASSISTANT_MODEL?: string;
  /** Optional token for GitHub commit lookups during public plugin imports. */
  GITHUB_TOKEN?: string;
  /** Optional npm registry base URL for plugin imports (https, or loopback http for local acceptance). Default: registry.npmjs.org. */
  NPM_REGISTRY_URL?: string;
  /**
   * How long a connected space's folder counts as freshly checked against its source, in ms:
   * opening it again within this asks the source nothing. Default 60 000; never under 10 000.
   */
  SOURCE_FOLDER_REFRESH_MS?: string;
  /** The install's issuer. Absent ⇒ nothing authenticates, which is the honest default. */
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
}

/** The sweep singleton's stub — one roster and one alarm per deployment. */
function sweeper(env: Env): DurableObjectStub & ScopeSweeperDo {
  return env.SWEEPER.get(env.SWEEPER.idFromName(SCOPE_SWEEPER_NAME)) as DurableObjectStub &
    ScopeSweeperDo;
}

interface Node {
  tenantId: TenantId;
  scopeId: ScopeId;
}

/**
 * The local-dev node. An ADDRESS, not an identity: it says which instance an
 * un-routed request belongs to and grants nobody anything.
 */
const DEV_NODE: Node = {
  tenantId: tenantId.parse('01JZ00000000000000000DEV01'),
  scopeId: scopeId.parse('01JZ00000000000000000DEV02'),
};

/**
 * The (tenant, HOME space) the router asserted — no app-level selection applied.
 *
 * This is what identity keys on: one `IdentityDO` per TENANT, and the delivered auth
 * config belongs to the install the hostname routed to. It is also the registry the
 * space switcher reads, which is why it must not move when the app selects a space.
 */
function baseNode(req: Request, env: Env): Node {
  let routed;
  try {
    routed = readRoutedNode(req.headers, {
      expectedSecret: env.ROUTER_SECRET,
      allowUnsigned: env.ALLOW_DEV_NODE === 'true',
    });
  } catch (e) {
    if (e instanceof RouterAssertionError) throw new HTTPException(400, { message: e.message });
    throw e;
  }
  if (routed) return { tenantId: routed.tenantId, scopeId: routed.scopeId };
  if (env.ALLOW_DEV_NODE === 'true') return DEV_NODE;
  throw new HTTPException(503, { message: 'no scope was asserted for this request' });
}

/**
 * Which (tenant, SPACE) this request is for — the routed one, or another of the SAME
 * tenant that the app selected.
 *
 * Canopy's spaces are scopes, and a person is usually in several. One install therefore
 * has to serve more than the space its hostname named, or every space needs its own
 * hostname. The platform's answer (`multi-scope-manyfold.md`, epic #360) is this: the
 * app names the space it wants, by scope id (`x-scope`) or by the slug its own registry
 * knows (`x-site`) — or, where a header cannot ride, a `?site=` query parameter.
 *
 * The query parameter exists for exactly one shape: a plain link the browser follows
 * itself, like a download. `fetch` can set a header and an `<a href>` cannot, and
 * buffering a file through the app to send one would defeat the point of streaming it.
 * It is no weaker than the header for the reason below — both name an ADDRESS, and
 * neither grants anything — and the header wins when both are present, because the
 * app's own calls should not be steerable by something left in a URL.
 *
 * What makes it safe is what it does NOT do. The tenant always comes from the router's
 * assertion and is never taken from a header, the slug is resolved through the
 * PER-TENANT registry, and `getScope` re-checks the (tenant, scope) pair — so the worst
 * a forged header can name is another space of the same tenant, which the kernel's
 * checker then refuses unless the caller holds a role in it. A header cannot reach
 * another tenant, and it grants nothing anywhere.
 */
async function nodeFor(req: Request, env: Env): Promise<Node> {
  const base = baseNode(req, env);

  const byId = req.headers.get('x-scope');
  const parsed = byId ? scopeId.safeParse(byId) : null;
  if (parsed?.success) return { tenantId: base.tenantId, scopeId: parsed.data };

  const slug = req.headers.get('x-site') ?? new URL(req.url).searchParams.get('site');
  if (slug) {
    const resolved = await identityDo(env, base).resolveSiteScope(slug);
    const bySlug = resolved ? scopeId.safeParse(resolved) : null;
    if (bySlug?.success) return { tenantId: base.tenantId, scopeId: bySlug.data };
  }
  return base;
}

function hostFor(env: Env): CloudflareScopeHost {
  const host = new CloudflareScopeHost({
    scope: env.SCOPE,
    // Text, HTML, Office and PDF: the kernel's extraction is the drive's content search (#169).
    attachmentExtractors: defaultAttachmentExtractors(),
    // The byte side. The vertical never names a bucket: the platform mints one per
    // tenant and attaches it under a derived name, and this resolves that name. The
    // per-SCOPE isolation inside the store is the kernel's key prefix, not ours.
    attachmentBuckets: (tid) => env[blobStoreBindingName('BLOBS', tid)] as R2Bucket | undefined,
  });
  for (const m of MODULES) host.registerModule(m);
  declareConnectorEvents(host, connectors);
  // Registered on every host, so whichever drives the scope's jobs — an upload's
  // `runDueJobs` or the sweeper's pass — can run a queued Document AI run.
  host.registerJob(DRIVE_MODULE_ID, AUTO_LABEL_JOB, documentAiFor(env, host));
  host.registerJob(DRIVE_MODULE_ID, EXTRACT_ENTITIES_JOB, entityExtractionFor(env, host));
  host.registerJob(DRIVE_MODULE_ID, SORT_JOB, sortJob({ ...sortingDeps(env, host), model: (p) => sorterFor(env, p, 'drive/sort-documents') }));
  host.registerJob(DRIVE_MODULE_ID, SUGGEST_JOB, suggestJob({ ...sortingDeps(env, host), model: (p) => suggesterFor(env, p) }));
  const automation = automationDeps(env, host);
  host.registerJob(DRIVE_MODULE_ID, AUTOMATION_JOB, automationJob(automation));
  host.registerJob(DRIVE_MODULE_ID, FLOW_RUN_JOB, flowRunJob(automation));
  host.registerJob(DRIVE_MODULE_ID, FLOW_BACKFILL_JOB, flowBackfillJob(automation));
  envOf.set(host, env);
  return host;
}

/** The env a host was built from: the sweeper's `startJobs` is handed the host, not the env. */
const envOf = new WeakMap<CloudflareScopeHost, Env>();

/** The space as its owner of record, or null before anyone owns it. */
async function ownerScopeFor(env: Env, host: CloudflareScopeHost, node: Node): Promise<ScopeStub | null> {
  const owner = await identityDo(env, node).getOwnerOfRecord(node.scopeId);
  return owner ? host.getScope(principalId.parse(owner), node.tenantId, node.scopeId) : null;
}

/** Whether a flow watching this space is due to run on its schedule here. */
async function scheduleDueIn(env: Env, node: Node): Promise<boolean> {
  const directory = identityDo(env, node);
  const now = Date.now();
  for (const flow of await directory.flowsWatching(node.scopeId)) {
    if (!flow.enabled || flow.pausedReason || triggerOf(flow.graph).on !== 'schedule') continue;
    if (scheduleDue(flow.graph, await directory.flowLastRun(flow.id, node.scopeId), now)) return true;
  }
  return false;
}

/** Start (or join) the space's automation dispatcher. */
async function kickAutomation(host: CloudflareScopeHost, node: Node): Promise<void> {
  await host.startJobRun(node.tenantId, node.scopeId, {
    moduleId: DRIVE_MODULE_ID, job: AUTOMATION_JOB, instance: DISPATCH_INSTANCE, payload: { tenantId: node.tenantId, scopeId: node.scopeId },
  });
}

/** What the automation jobs need, over this worker's bindings. */
function automationDeps(env: Env, host: CloudflareScopeHost): AutomationDeps {
  const nodeOf = (n: { tenantId: string; scopeId: string }): Node => ({ tenantId: tenantId.parse(n.tenantId), scopeId: scopeId.parse(n.scopeId) });
  return {
    directory: (tenant) => {
      const directory = identityDo(env, nodeOf({ tenantId: tenant, scopeId: DEV_NODE.scopeId }));
      return {
        flowsWatching: (scope) => directory.flowsWatching(scope),
        recordOutcome: (id, outcome) => directory.recordFlowOutcome(id, outcome),
        lastRun: (id, scope) => directory.flowLastRun(id, scope),
        markRan: (id, scope, at) => directory.markFlowRan(id, scope, at),
        importFlow: (input) => directory.importFlow(input),
        slugOf: async (scope) => (await directory.listSites()).find((site) => site.scopeId === scope)?.slug ?? null,
      };
    },
    ownerScope: (n) => ownerScopeFor(env, host, nodeOf(n)),
    ownerPrincipal: async (n) => identityDo(env, nodeOf(n)).getOwnerOfRecord(n.scopeId),
    principalIn: async (n, sub) => identityDo(env, nodeOf(n)).resolvePrincipal(n.scopeId, sub),
    scopeAs: (n, principal) => host.getScope(principalId.parse(principal), nodeOf(n).tenantId, nodeOf(n).scopeId),
    bytesAs: async (n, principal) => {
      const attachments = await host.attachments(principalId.parse(principal), nodeOf(n).tenantId, nodeOf(n).scopeId);
      return {
        // A stream, so a large statement is never held whole in memory on its way across.
        open: (blobRef) => attachments.openStream(blobRef),
        upload: (input) => attachments.upload({ ...input, visibility: 'internal', body: input.body as Parameters<typeof attachments.upload>[0]['body'] }),
      } satisfies Bytes;
    },
    spaceBySlug: async (tenant, slug) => identityDo(env, nodeOf({ tenantId: tenant, scopeId: DEV_NODE.scopeId })).resolveSiteScope(slug),
    queueLabel: (n, principal, file) => labelSoon(env, host, nodeOf(n), principalId.parse(principal), file),
    queueExtract: (n, principal, file) => extractSoon(env, host, nodeOf(n), principalId.parse(principal), file),
    start: async (n, job, instance, payload) => {
      await host.startJobRun(nodeOf(n).tenantId, nodeOf(n).scopeId, { moduleId: DRIVE_MODULE_ID, job, instance, payload });
    },
    model: (n) => env.AI ? modelFor(env, env.AI, {
      spec: env.DOCUMENT_AI_MODEL || DEFAULT_DOCUMENT_AI_MODEL,
      sent: 'The first 8,000 characters of a document a flow asks a question about, its file name and the question',
      usageEvent: 'drive.flow.usage',
      operation: 'drive/flow-question',
      tenant: nodeOf(n).tenantId,
      scope: nodeOf(n).scopeId,
    }) : null,
    now: () => Date.now(),
    log: (event, fields) => console.log(event, fields),
  };
}

const DRIVE_MODULE_ID = moduleId.parse(driveManifest.id);

/**
 * A governed model call over this worker's Workers AI binding (`env.AI`, checked by the caller).
 * Each usage line is logged so spend stays visible per space. Logging is not the ledger: the host does
 * not report a line to the platform, so every caller hands the line it gets back to
 * `reportUsage` (`model-usage.ts`).
 */
function modelFor(env: Env, ai: unknown, o: { spec: string; sent: string; usageEvent: string; operation: string; tenant: TenantId; scope: ScopeId }) {
  return {
    host: createModelHost({
      env: env as unknown as Record<string, string | undefined>,
      aiBinding: ai,
      sent: o.sent,
      record: (line) => { console.log(o.usageEvent, line); },
    }),
    spec: o.spec,
    attribution: { tenant: o.tenant, scope: o.scope, vertical: driveManifest.id, version: driveManifest.version, operation: o.operation },
  };
}

/** Document AI's run body, over this worker's bindings and the host driving it. */
function documentAiFor(env: Env, host: CloudflareScopeHost) {
  const nodeOf = (p: AutoLabelPayload): Node => ({ tenantId: tenantId.parse(p.tenantId), scopeId: scopeId.parse(p.scopeId) });
  return autoLabelJob({
    scopeFor: (p) => host.getScope(principalId.parse(p.principal), tenantId.parse(p.tenantId), scopeId.parse(p.scopeId)),
    enabled: async (p) => (await identityDo(env, nodeOf(p)).readSpaceSettings(p.scopeId))?.autoLabel === true,
    categories: async (p) => (await identityDo(env, nodeOf(p)).readSpaceSettings(p.scopeId))?.categories ?? [],
    sorter: (p) => sorterFor(env, p, 'drive/auto-label'),
    settled: async (p, versionId) => settledBy(await labelRuns(host, nodeOf(p), p.fileId), versionId),
    model: (p) => env.AI ? modelFor(env, env.AI, {
      spec: env.DOCUMENT_AI_MODEL || DEFAULT_DOCUMENT_AI_MODEL,
      sent: `The first ${MAX_TEXT_CHARS.toLocaleString('en')} characters of each uploaded document’s extracted text, and its file name`,
      usageEvent: 'drive.document-ai.usage',
      operation: 'drive/auto-label',
      tenant: tenantId.parse(p.tenantId),
      scope: scopeId.parse(p.scopeId),
    }) : null,
    now: () => Date.now(),
    log: (event, fields) => console.log(event, fields),
  });
}

type InSpace = Pick<SpacePayload, 'tenantId' | 'scopeId'>;
/** What sorts documents, charged to the space they are in. */
const sorterFor = (env: Env, p: InSpace, operation: string): SortingModel | null => env.AI ? modelFor(env, env.AI, {
  spec: env.SORTING_AI_MODEL || DEFAULT_SORTING_MODEL,
  sent: `The first ${SORT_TEXT_CHARS.toLocaleString('en')} characters of each document’s text, its file name and folder, and the space’s categories`,
  usageEvent: 'drive.sorting.usage',
  operation,
  tenant: tenantId.parse(p.tenantId),
  scope: scopeId.parse(p.scopeId),
}) : null;
/** What finds the categories a space could use. It writes, so it is the model that reads documents. */
const suggesterFor = (env: Env, p: InSpace): SortingModel | null => env.AI ? modelFor(env, env.AI, {
  spec: env.DOCUMENT_AI_MODEL || DEFAULT_DOCUMENT_AI_MODEL,
  sent: 'The tags and file names of documents that fit no category, and the space’s categories',
  usageEvent: 'drive.category-suggestions.usage',
  operation: 'drive/suggest-categories',
  tenant: tenantId.parse(p.tenantId),
  scope: scopeId.parse(p.scopeId),
}) : null;

/** What the two jobs over a whole space need, over this worker's bindings. */
function sortingDeps(env: Env, host: CloudflareScopeHost) {
  const settings = (p: SpacePayload) => identityDo(env, { tenantId: tenantId.parse(p.tenantId), scopeId: scopeId.parse(p.scopeId) }).readSpaceSettings(p.scopeId);
  return {
    scopeFor: (p: SpacePayload) => host.getScope(principalId.parse(p.principal), tenantId.parse(p.tenantId), scopeId.parse(p.scopeId)),
    enabled: async (p: SpacePayload) => (await settings(p))?.autoLabel === true,
    categories: async (p: SpacePayload) => (await settings(p))?.categories ?? [],
    refused: async (p: SpacePayload) => (await settings(p))?.refusedCategories ?? [],
    log: (event: string, fields: Record<string, unknown>) => console.log(event, fields),
  };
}

/** The model entity extraction reads with. */
const entityModelSpec = (env: Env) => env.ENTITY_AI_MODEL || env.DOCUMENT_AI_MODEL || DEFAULT_DOCUMENT_AI_MODEL;

/** Entity extraction's run body, over this worker's bindings and the host driving it. */
function entityExtractionFor(env: Env, host: CloudflareScopeHost) {
  const nodeOf = (p: ExtractPayload): Node => ({ tenantId: tenantId.parse(p.tenantId), scopeId: scopeId.parse(p.scopeId) });
  return extractEntitiesJob({
    scopeFor: (p) => host.getScope(principalId.parse(p.principal), tenantId.parse(p.tenantId), scopeId.parse(p.scopeId)),
    enabled: async (p) => (await identityDo(env, nodeOf(p)).readSpaceSettings(p.scopeId))?.extractEntities === true,
    alreadyRead: async (p, versionId) => alreadyReadBy(await extractRuns(host, nodeOf(p), p.fileId), versionId),
    model: (p) => env.AI ? modelFor(env, env.AI, {
      spec: entityModelSpec(env),
      sent: `The first ${MAX_TEXT_CHARS.toLocaleString('en')} characters of each document’s extracted text, and its file name`,
      usageEvent: 'drive.entity-extraction.usage',
      operation: 'drive/extract-entities',
      tenant: tenantId.parse(p.tenantId),
      scope: scopeId.parse(p.scopeId),
    }) : null,
    now: () => Date.now(),
    log: (event, fields) => console.log(event, fields),
  });
}

/**
 * The identity DO's callable surface, widened by the four site-registry methods.
 *
 * `IdentityDO` implements and documents them; the exported `IdentityStub` TYPE just does
 * not list them, so a consumer outside the platform repo cannot call them without this.
 * Nothing here adds a capability — it names one the class already has. Filed as
 * substrat-run/substrat#1802; delete the intersection when the exported type carries them.
 */
type SiteRegistry = {
  recordSite(scopeId: string, slug: string, name: string): Promise<void>;
  forgetSite(scopeId: string): Promise<void>;
  listSites(): Promise<{ scopeId: string; slug: string; name: string }[]>;
  resolveSiteScope(slug: string): Promise<string | null>;
  readSpaceSettings(scope: string): Promise<SpaceSettings | null>;
  deleteSpaceSettings(scope: string): Promise<void>;
  writeSpaceSettings(scope: string, value: SpaceSettings): Promise<void>;
  existingBinding(scope: string, subject: string): Promise<string | null>;
  deferSite(scope: string, slug: string, name: string): Promise<void>;
  bindCreatingOwner(scope: string, owner: string, subject: string): Promise<void>;
  reserveSpace(slug: string, subject: string, owner: string): Promise<{owner:string;error?:'cap'|'rate'|'conflict'}>;
  rememberSpaceCreator(owner: string, subject: string): Promise<void>;
  spaceCreator(owner: string): Promise<string | null>;
  claimInbox(subject: string, slug: string): Promise<string>;
  forgetInbox(subject: string, slug: string): Promise<void>;
  inboxOf(subject: string): Promise<string | null>;
  isInbox(scope: string): Promise<boolean>;
  inboxAssistants(subject: string): Promise<InboxAccessLevel>;
  setInboxAssistants(subject: string, access: InboxAccessLevel): Promise<void>;
  inboxAssistantsIn(scope: string, subject: string): Promise<InboxAccessLevel | null>;
  createAppPassword(id: string, subject: string, name: string, tokenHash: string): Promise<AppPassword | { error: 'limit' }>;
  listAppPasswords(subject: string): Promise<AppPassword[]>;
  revokeAppPassword(subject: string, id: string): Promise<boolean>;
  verifyAppPassword(tokenHash: string): Promise<string | null>;
  createUploadLink(link: Omit<UploadLink, 'expiresAt'> & { tokenHash: string }): Promise<{ ok: true; expiresAt: number } | { error: 'limit' }>;
  peekUploadLink(tokenHash: string): Promise<UploadLink | null>;
  claimUploadLink(tokenHash: string): Promise<boolean>;
  createUploadFolderLink(link: Omit<UploadFolderLink, 'expiresAt'> & { tokenHash: string }): Promise<{ ok: true; expiresAt: number } | { error: 'limit' }>;
  peekUploadFolderLink(tokenHash: string): Promise<UploadFolderLink | null>;
  claimUploadFolderLink(tokenHash: string): Promise<number | null>;
  endUploadFolderLink(tokenHash: string): Promise<void>;
  listFlows(): Promise<{ flow: DirectoryFlow; scopes: FlowScopes }[]>;
  flowsWatching(scope: string): Promise<DirectoryFlow[]>;
  saveFlow(input: SaveFlow, create: boolean): Promise<DirectoryFlow | { error: 'limit' | 'not_found' }>;
  importFlow(input: Parameters<typeof flowDirectory.importFlow>[1]): Promise<boolean>;
  deleteFlow(id: string): Promise<void>;
  recordFlowOutcome(id: string, outcome: { ok: true } | { ok: false; error: string }): Promise<void>;
  flowLastRun(id: string, scope: string): Promise<string | null>;
  markFlowRan(id: string, scope: string, at: string): Promise<void>;
  forgetFlowScope(scope: string): Promise<void>;
};

const identityDo = (env: Env, node: Node): IdentityStub & SiteRegistry =>
  env.AUTH.get(env.AUTH.idFromName(node.tenantId)) as unknown as IdentityStub & SiteRegistry;

/**
 * The provider this INSTALL's configuration selects.
 *
 * The identity choice is delivered as ONE JSON value under `substrat:auth` — issuer,
 * client id and secret, audience, cookie domain — so parsing it is the platform's job
 * and not ours: `instanceAuthFor` reads the delivered map and the tenant's DO-minted
 * session secret in a single hop, and `provider()` selects from them. Reading
 * `env.OIDC_ISSUER` directly instead is the bug this replaces — a binding is shared by
 * every install of one serving script, so it would be the same issuer for all of them
 * no matter what any tenant saved.
 *
 * A deployment-level `AUTH_PROVIDER=oidc` + `OIDC_ISSUER` remains the standalone
 * fallback, and nothing configured at all throws `AuthConfigError`, which is the honest
 * answer: a fresh install authenticates nobody until it is given an issuer.
 */
async function providerFor(env: Env, node: Node): Promise<AuthProvider> {
  return providerOf(await instanceFor(env, node));
}

/**
 * The reporter for this install, or null when it has no issuer to report to. The
 * guard above rides with it, so no call site can forget it.
 */
function reporterFor(identity: InstanceAuth['identity']) {
  return identity?.issuer ? placesReporter({ identity, fetch: placesFetch(identity.issuer) }) : null;
}

/**
 * The install's delivered identity, read once. Split from `providerFor` because two
 * callers need more than the provider: `/api/me` and the provision hook both hand
 * `instance.identity` to the places reporter, and reading the config twice would be
 * a second identity-DO round trip on the request every screen makes first.
 */
function instanceFor(env: Env, node: Node): Promise<InstanceAuth> {
  return instanceAuthFor({
    directory: identityDo(env, node),
    scopeId: node.scopeId,
    // No declared settings of our own; the auth choice rides the delivered map.
    envSpec: [],
    env: env as unknown as Record<string, unknown>,
  });
}

function providerOf(instance: InstanceAuth): AuthProvider {
  try {
    return instance.provider();
  } catch (e) {
    if (e instanceof AuthConfigError) throw new HTTPException(e.status, { message: e.message });
    throw e;
  }
}

/**
 * Run `work` after the response where the runtime allows it, and inline where it does
 * not. Hono's `c.executionCtx` is a getter that THROWS when there is no execution
 * context (a test harness, a direct `app.fetch`) rather than returning undefined, so
 * `if (c.executionCtx)` is not a check — it is the throw.
 */
async function defer(c: Pick<Context, 'executionCtx'>, work: Promise<unknown>): Promise<void> {
  let ctx: Context['executionCtx'] | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  if (ctx) ctx.waitUntil(work);
  else await work;
}

/** Subject → principal in this scope, or null for nobody. */
async function principalFor(env: Env, req: Request): Promise<PrincipalId | null> {
  const provider = await providerFor(env, baseNode(req, env));
  const subject = await provider.resolve(req.headers);
  if (!subject) return null;
  const node = await nodeFor(req, env);
  const principal = await identityDo(env, node).resolvePrincipal(node.scopeId, subject.sub);
  return principal ? principalId.parse(principal) : null;
}

/** Whether an assistant is asking and not the person in the app, as the same sign-in tells it (`calledByAssistant`). */
async function assistantAsks(env: Env, req: Request): Promise<boolean> {
  const provider = await providerFor(env, baseNode(req, env));
  return calledByAssistant(req.headers, (headers) => provider.resolve(headers));
}

const app = new Hono<{ Bindings: Env }>();
// First, so it wraps every route: one tenant-stamped line per request for the dashboard's
// logs. A deployed request is already stamped by the platform and this steps aside; under
// `wrangler dev` it writes the line itself.
app.use('*', invocationLog<Env>({
  routerSecret: (env) => env.ROUTER_SECRET,
  allowUnsigned: (env) => env.ALLOW_DEV_NODE === 'true',
}));
app.use('/api/*', async (c, next) => {
  const jsonMutation = ['POST','PUT','PATCH'].includes(c.req.method) && /^\/api\/(sites|space-settings|plugins(?:\/[^/]+(?:\/kinds)?)?|viewers|plugin-import\/(?:github|npm)|invites|source|accept-invite|claim-owner|app-passwords|assistant|messages\/assistants|flows(?:\/preview|\/[^/]+\/run)?|flow-deliveries\/decide|label|members\/[^/]+)$/.test(c.req.path);
  if (jsonMutation && c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new HTTPException(415, {message:'Use application/json for this request.'});
  const origin = c.req.header('origin');
  if (jsonMutation && origin && origin !== new URL(c.req.url).origin) throw new HTTPException(403, {message:'Cross-origin mutations are not allowed.'});
  await next();
});
app.use('/api/*', keepFromTokens<{ Bindings: Env }>({
  byToken: (c) => assistantAsks(c.env, c.req.raw),
  intoInbox: async (c) => { const node = await nodeFor(c.req.raw, c.env); return identityDo(c.env, node).isInbox(node.scopeId); },
}));

/**
 * The platform's side of the contract: provision, configure, reconcile, export,
 * restore, delete. Generic — the only vertical-specific facts it needs are the role
 * table and which role an installing owner holds.
 */
mountPlatformSurface<Env>(app, {
  connectors,
  platformSecret: (env) => env.PLATFORM_SECRET,
  hostFor,
  roles: ROLES,
  ownerRoleKey: OWNER_ROLE_KEY,
  /**
   * Two facts a new install cannot discover for itself.
   *
   * The **pending owner** is the one the platform names at provision. Without it the
   * identity DO has no subject mapping to claim on first sign-in, so the installer
   * signs in successfully and resolves to nobody — a scope only its creator should
   * reach, that its creator cannot.
   *
   * The **roster** is what this deployment's alarm walks. A scope that never joins it
   * has no retry drain and no schedules; the sweeper sits with an empty roster and
   * nothing ever arms it.
   */
  onProvision: async (env, b) => {
    const node = { tenantId: b.tenantId, scopeId: b.scopeId };
    const host = hostFor(env);
    const directory = identityDo(env, node);
    const creator = await directory.spaceCreator(b.owner);
    if (creator) await directory.bindCreatingOwner(b.scopeId, b.owner, creator);
    else await directory.setPendingOwner(b.scopeId, b.owner);
    // This space, in the vertical's OWN per-tenant registry (M2 of
    // `multi-scope-manyfold.md`). It is what lets the app list and switch spaces
    // without reaching the control plane — which a sandbox-clean vertical cannot do.
    // Idempotent, and re-run by every reconcile, so a lost record repairs itself.
    const settings = await provisionSpaceSettings(directory, b.scopeId, b.owner);
    if (b.slug && b.name) {
      if ((await directory.ownerSeat(b.scopeId)).state === 'claimed') await directory.recordSite(b.scopeId, b.slug, settings?.name ?? b.name);
      else await directory.deferSite(b.scopeId, b.slug, settings?.name ?? b.name);
    }
    await sweeper(env).noteScope(b.tenantId, b.scopeId);
    // The places repair (substrat#1670): the WHOLE set of logins bound in this space,
    // sent to the identity pool it signs in at, so a login's "Your places" list on the
    // issuer's own origin is right again after any report that went missing. This hook
    // also runs on `/internal/reconcile`, which is what makes it a repair rather than a
    // one-off. A no-op before the install has an issuer, and for an issuer that keeps no
    // index; it never throws.
    const { identity } = await instanceFor(env, node);
    await reportScopeMembers(identityDo(env, node), reporterFor(identity), b.scopeId);
  },
  onDeleteScope: async (env, s) => {
    await sweeper(env).forgetScope(s);
    // The space registry is per TENANT and this hook may not be handed one; the delete
    // route (`DELETE /api/sites/:slug`) forgets the entry, with the tenant in hand.
  },
  // Per-instance config delivery (the dashboard's Env and Identity tabs). WITHOUT this
  // hook `/internal/configure` answers 501 for the life of the app: the dashboard saves
  // the issuer, reports `delivered: false`, and the worker 401s on everything forever.
  onConfigure: (env, b) =>
    identityDo(env, { tenantId: b.tenantId, scopeId: b.scopeId }).setScopeConfig(b.scopeId, b.entries),
  // Who the install belongs to, read from the directory the provision hook writes —
  // never from the role table, which says what an owner may do, not which person they are.
  resolveOwner: async (env, ref) => {
    const owner = await identityDo(env, ref).getOwnerOfRecord(ref.scopeId);
    return owner ? principalId.parse(owner) : null;
  },
  ownerSeat: (env, ref) => identityDo(env, ref).ownerSeat(ref.scopeId),
  // The recovery path once the first-sign-in window has closed. Without it an install
  // whose owner never signed in is unclaimable, and the seat stays empty forever.
  mintOwnerClaim: (env, ref, input) =>
    mintOwnerClaimLink({ directory: identityDo(env, ref), host: hostFor(env) }, ref, input.origin, input.actor),
});

/**
 * The relying-party flow: login, callback, logout. This vertical runs no credential
 * store and hosts no sign-up — the issuer owns the password — but the cookie session
 * every other route reads is established HERE, and without these three routes there is
 * no way for a browser to acquire one.
 */
app.on(['GET', 'POST'], '/api/auth/*', async (c) =>
  (await providerFor(c.env, baseNode(c.req.raw, c.env))).handle(c.req.raw),
);

/**
 * Who is in this space, and how someone else gets in (#79).
 *
 * Four routes, mounted rather than written: list the open invites, create one, revoke
 * one, accept one. Canopy had its own invite flow against the shared database; this is
 * the same feature as a platform contract, and the contract does the part that is easy
 * to get wrong — the token is stored only as a hash, the role is granted BEFORE the row
 * is written, and a row that then fails to write takes the grant back rather than
 * leaving a principal nobody can bind to holding a role.
 *
 * What the vertical owns is the gate, because only the vertical knows what "may manage
 * the people here" means. Ours is `drive/people-access`, which is an OPERATION for a
 * reason: an app-side `ScopeStub` can only `invoke`, so a route has no way to ask the
 * kernel a permission question except by invoking something that does. The alternative
 * would be re-deciding authorization out here from a role name — the hand-rolled check
 * beside the enforced one, which is the failure this platform exists to remove.
 *
 * The server offers bounded viewer/editor roles and retains legacy member invites.
 */
/**
 * The gate on every people route, and it answers WHO is asking.
 *
 * The decision itself is `drive/people-access` — an operation, because an app-side stub can
 * only invoke and the alternative is re-deciding authorization out here from a role name. The
 * principal comes back because the removal route needs it: to act as somebody, and to refuse
 * removing them.
 */
async function requirePeopleAdmin(c: Context<{ Bindings: Env }>): Promise<PrincipalId> {
  const principal = await principalFor(c.env, c.req.raw);
  // 401 and 403 are different answers and these routes let us say which: nobody is signed in,
  // versus signed in and not the person who administers this space.
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, c.env);
  // An inbox is its person's alone: no invite, no role, no link into it (`communication-sources.md` §2).
  if (await identityDo(c.env, node).isInbox(node.scopeId)) {
    throw new HTTPException(403, { message: 'An inbox is yours alone and cannot be shared.' });
  }
  const stub = await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId);
  const { canManage } = await stub.invoke<{ canManage: boolean }>('drive/people-access');
  if (!canManage) {
    throw new HTTPException(403, { message: 'only an owner can manage the people in this space' });
  }
  return principal;
}

/** The roles this person may give in this space: those an older space lacks are left out. */
const offeredRoles = (env: Env, node: Node, principal: PrincipalId) =>
  projectedInviteRoles(INVITABLE_ROLE_KEYS, (role) => hostFor(env).canAssign(node.tenantId, node.scopeId, principal, role));
mountInviteGuards(app, async c => offeredRoles(c.env, await nodeFor(c.req.raw, c.env), await requirePeopleAdmin(c)),async c => {
 const node=await nodeFor(c.req.raw,c.env),subject=await(await providerFor(c.env,baseNode(c.req.raw,c.env))).resolve(c.req.raw.headers);
 return !!subject && !!await identityDo(c.env,node).existingBinding(node.scopeId,subject.sub);
});
mountInviteSite(app, requirePeopleAdmin, async (c) => {
  const node = await nodeFor(c.req.raw, c.env);
  return { base: baseNode(c.req.raw, c.env).scopeId, scope: node.scopeId, sites: () => identityDo(c.env, node).listSites() };
});
mountInviteRoutes<Env, Node>(app, {
  nodeFor,
  requireAdmin: async (c) => ({ principal: await requirePeopleAdmin(c) }),
  // A withdrawal is bounded by the roles the invitee holds now (#1150).
  revokeScopeRolesBounded: (env, node, caller, principal) =>
    hostFor(env).revokeScopeRolesBounded(node.tenantId, node.scopeId, caller, principal),
  // Invite links are single-use `become` capabilities in the scope (#1686).
  mintBecomeCapabilityBounded: (env, node, caller, input) =>
    hostFor(env).mintBecomeCapabilityBounded(node.tenantId, node.scopeId, caller, input),
  revokeBecomeCapability: (env, node, capabilityId, by) =>
    hostFor(env).revokeBecomeCapability(node.tenantId, node.scopeId, capabilityId, by),
  becomeLinkStates: (env, node, ids) => hostFor(env).becomeLinkStates(node.tenantId, node.scopeId, ids),
  exchangeCapability: (env, node, secret) =>
    hostFor(env).exchangeCapability(node.tenantId, node.scopeId, secret, { mode: 'become' }),
  assignScopeRoleBounded: (env, node, caller, assignee, roleKey) =>
    hostFor(env).assignScopeRoleBounded(node.tenantId, node.scopeId, caller, assignee, roleKey),
  roles: INVITABLE_ROLE_KEYS,
  directory: (env, node) => identityDo(env, node),
  // Scope-local, no control plane: the bounded grant lands where the checker reads.
  revokeScopeRole: (env, scopeId, principal, roleKey) =>
    hostFor(env).revokeScopeRole(scopeId, principal, roleKey),
  // The INSTALL's provider, never the selected space's: identity is the install's and
  // membership is the space's, the same split `/api/me` documents.
  authProvider: (env, req) => providerFor(env, baseNode(req, env)),
});

/**
 * Remove somebody from this space (#79) — all three parts of it, in the order that fails safe.
 *
 * Membership is not one fact. A person reaches this drive through a subject bound to a
 * principal, a role held at the scope, and whatever folder grants they were given — and the
 * drive owns only the last of those. Doing one and not the others is the failure mode worth
 * designing against: until now nothing removed anybody at all, and the People dialog had to
 * say so.
 *
 * The ORDER is the safety property, because any step can fail — and this order is the SECOND
 * one, because the first was wrong:
 *
 *  1. **The binding first.** Unbinding the subject is the only step that cuts access to
 *     EVERYTHING at once, including a grant the drive never recorded: principal resolution goes
 *     through the directory on every request, so an unbound subject resolves to nobody even
 *     holding a live session cookie. A failure after this leaves somebody who cannot act at
 *     all; a failure OF this leaves them exactly as they were, with the caller told so.
 *  2. **Then the folder grants** (`drive/forget-person`), which is what the drive recorded.
 *  3. **Then the roles**, which is space-wide read gone, and every role this vertical defines
 *     rather than the one invites use — a co-owner must be removable too.
 *
 * Grants before the binding was the wrong way round, and review caught the hole: this table is
 * a projection, and a grant made through the platform's admin seam has no row here (the
 * migration says so). `forget-person` skips what it cannot see, so with the old order a failure
 * between steps left a still-bound person holding real access that the route had just reported
 * as revoked. Unbinding first means the worst case is an orphaned grant held by a principal
 * nobody can be, which the retry clears.
 *
 * Stop anywhere and the person has strictly less than before, and a retry finishes the job:
 * every step is idempotent.
 *
 * What this cannot claim: that every grant is gone. Nothing enumerates kernel grants, which is
 * the whole reason the projection exists — so removal revokes what the drive recorded, and the
 * unbind is what makes the rest unreachable rather than absent.
 */
mountMemberRemoval(app, async (c,target) => {
  const asking = await requirePeopleAdmin(c);

  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const removed = principalId.parse(target);
  const directory = identityDo(c.env, node);
  const stub = await host.getScope(asking, node.tenantId, node.scopeId);

  // The order lives in `remove-member.ts`, where it is tested — including what each failure
  // leaves behind, which is the half that cannot be checked by reading. This route's job is to
  // supply the three steps against the real bindings.
  const owner=await directory.getOwnerOfRecord(node.scopeId);
  const targetManages=(await (await host.getScope(removed,node.tenantId,node.scopeId)).invoke<{canManage:boolean}>('drive/people-access')).canManage;
  return {asking,owner,targetManages,steps:{
    unbind: async () => {
      const instance = await instanceFor(c.env, baseNode(c.req.raw, c.env));
      // Substrat #1951 adds this principal-wide operation. The installed release's
      // IdentityStub type has not caught up yet; this draft must wait for that release.
      const principalDirectory = directory as typeof directory & {
        unbindPrincipal(scopeId: string, principal: string): Promise<string[]>;
      };
      const subs = await principalDirectory.unbindPrincipal(node.scopeId, target);
      const reporter = reporterFor(instance.identity);
      // A prior present report may be memoized in this isolate. Flush that memo so a
      // subsequent login observes the now-absent place even if an issuer report was lost.
      // Switch to upstream unbindPrincipalMember when it is published; it clears only
      // these subjects' memo entries.
      resetPlacesMemo();
      for (const sub of subs) await reporter?.absent(node.scopeId, sub);
      return subs.length;
    },
    forgetGrants: () =>
      stub.invoke<{ revoked: number; forgotten: boolean }>('drive/forget-person', {
        principal: target,
      }),
    revokeRoles: async () => {
      // Every role this vertical defines, not just the one invites use: a co-owner must be
      // removable, and a role left behind is space-wide read left behind.
      for (const role of ROLES) {
        await host.revokeScopeRole(node.scopeId, removed, role.key);
      }
      return ROLES.length;
    },
  }};
});

mountMembers(app, async (c) => {
  const asking = await requirePeopleAdmin(c);
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const directory = identityDo(c.env, node);
  return {
    asking,
    owner: await directory.getOwnerOfRecord(node.scopeId),
    holders: () => host.listScopeRoleHolders(node.tenantId, node.scopeId),
    bindings: () => directory.listMemberBindings(node.scopeId),
    people: async () =>
      (await (await host.getScope(asking, node.tenantId, node.scopeId)).invoke<{ people: { principal: string; name: string | null; email: string | null }[] }>('drive/list-people', {})).people,
    offered: () => offeredRoles(c.env, node, asking),
    change: (principal, from, to) =>
      from
        ? host.changeScopeRoleBounded(node.tenantId, node.scopeId, asking, principalId.parse(principal), from, to)
        : host.assignScopeRoleBounded(node.tenantId, node.scopeId, asking, principalId.parse(principal), to),
  };
});

/**
 * The spaces this tenant has in this install — the switcher's list.
 *
 * Read from the BASE node's registry, never the selected one: the registry is per
 * tenant, and reading it through a selected space would make the list depend on which
 * space you happen to be looking at.
 *
 * Slug and name only. The scope id is the address, and a caller that does not need it
 * should not be handed it; `x-site` takes the slug.
 */
mountSpaceSettings(app, async c => {
 await requirePeopleAdmin(c);
 const node=await nodeFor(c.req.raw,c.env);
 return {scope:node.scopeId,directory:identityDo(c.env,node)};
});
/**
 * The space's saved metadata views, for every member: `drive/people-access` is the membership
 * check (scope read) and says whether they own the space. Editing stays in the settings above.
 */
mountSpaceViews(app, async c => {
 const principal = await principalFor(c.env, c.req.raw);
 if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
 const node = await nodeFor(c.req.raw, c.env);
 const stub = await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId);
 let canManage: boolean;
 try { ({ canManage } = await stub.invoke<{ canManage: boolean }>('drive/people-access')); }
 catch (error) {
  // Refused means "not a member"; anything else is an outage and must not read as one.
  if (['forbidden', 'not_found'].includes(errorCodeOf(error) ?? '')) throw new HTTPException(403, { message: 'only members of this space can see its views' });
  throw error;
 }
 return { scope: node.scopeId, directory: identityDo(c.env, node), canManage };
});
/**
 * The ⌘K assistant, over every space this login can enter — each searched and read as the
 * principal it is there, so the model reaches exactly what the person could.
 */
mountAssistant(app, async c => {
  const env = c.env;
  // Who is asking first: an anonymous caller is a 401 whatever this install runs.
  const { base, sub } = await subjectOf(c.req.raw, env);
  // Then whether there is a model, before the roster costs a lookup per space.
  if (!env.AI) return null;
  const [sites, { scopeId: here }] = await Promise.all([sitesForSubject(env, base, sub), nodeFor(c.req.raw, env)]);
  // Spend is attributed to a space the caller is in: the selected one when they can enter
  // it, else their first. Never to whatever an `x-scope` header names.
  const charged = sites.find(site => site.scopeId === here) ?? sites[0];
  if (!charged) throw new HTTPException(403, { message: 'You have no spaces to ask about.' });
  const model = modelFor(env, env.AI, {
    spec: env.ASSISTANT_MODEL || DEFAULT_ASSISTANT_MODEL,
    sent: 'Your questions, and the text of the documents the assistant searches and reads to answer them',
    usageEvent: 'drive.assistant.usage',
    operation: 'drive/assistant',
    tenant: base.tenantId,
    scope: scopeId.parse(charged.scopeId),
  });
  return {
    spaces: sites.map(site => ({ slug: site.slug, name: site.name, current: site.scopeId === here, scope: site.scope })),
    // `drive/people-access` asks `drive:read` of the charged space as this person: the permission the report needs too.
    authorize: async () => {
      try { await charged.scope.invoke('drive/people-access', {}); }
      catch { throw new HTTPException(403, { message: 'You can’t use the assistant in this space.' }); }
    },
    model: {
      ...model,
      // Reported in the space it is charged to, as the person who asked. The answer is already paid for, so a
      // report that still fails after its retries is logged (with the line) rather than taken out of the person's hands.
      report: (line) => reportUsage(charged.scope, line),
    },
  };
});
mountSource(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, c.env);
  return {
    scope: await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId),
    relay: () => {
      if (!c.env.CONTROL_PLANE_URL) throw new HTTPException(503, { message: 'Connecting a source needs the hosted platform.' });
      return { controlPlaneUrl: c.env.CONTROL_PLANE_URL, tenantId: node.tenantId, scopeId: node.scopeId };
    },
  };
}, {
  folderRefreshMs: (c) => Number(c.env.SOURCE_FOLDER_REFRESH_MS) || undefined,
  checksFolders: (provider) => hasFolderChecks(connectors.definition(provider)),
});
/**
 * A large file goes from the browser straight to the space's own storage: these five steps are
 * the platform's, asked for here as the person who is signed in, and no byte of the file comes this way.
 */
/** The person signed in on the page, in the space the request names. */
const sourcePerson = async (c: Context<{ Bindings: Env }>) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) return null;
  const node = await nodeFor(c.req.raw, c.env);
  const scope = await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId);
  return { tenantId: node.tenantId, scopeId: node.scopeId, sessionId: principal, invoke: <O,>(operation: string, input: unknown) => scope.invoke<O>(operation, input) };
};
/**
 * How the storage is reached. Not offered without the platform, nor while its switch is off: both read as
 * `not_found`, which the browser says is not switched on yet (`source-switch.ts`).
 */
const sourceAccess = (c: Context<{ Bindings: Env }>) => {
  if (!c.env.CONTROL_PLANE_URL) throw substratError('not_found', 'Reaching your storage straight from the browser needs the hosted platform.');
  return { controlPlaneUrl: c.env.CONTROL_PLANE_URL, fetchImpl: switchAwareFetch() };
};
mountSourceUpload(app, { path: '/api/source/upload/:step', person: sourcePerson, access: sourceAccess, operations: DIRECT_UPLOAD_STEPS });
/** A file kept only at the space's storage: `302` to a link good for a minute, never to its bytes. */
mountSourceItemOpen(app, { path: '/api/files/:entityId/open', person: sourcePerson, access: sourceAccess, operation: OPEN_FROM_SOURCE });
/**
 * A person's inbox for their GitHub and Slack conversations (`message-routes.ts`). Reads go to it
 * with the generated client; these routes find it, make it, and connect accounts to it.
 */
mountMessages(app, {
  inbox: async (c) => {
    const { base, sub } = await subjectOf(c.req.raw, c.env);
    const directory = identityDo(c.env, base);
    const slug = await directory.inboxOf(sub);
    if (!slug) return null;
    const noRelay = () => { throw new HTTPException(409, { message: 'Your inbox is still being made. Try again in a moment.' }); };
    const resolved = await directory.resolveSiteScope(slug);
    const bound = resolved ? await directory.resolvePrincipal(resolved, sub) : null;
    if (!resolved || !bound) return { slug, scope: null, relay: noRelay };
    const inbox = scopeId.parse(resolved);
    return {
      slug,
      scope: await hostFor(c.env).getScope(principalId.parse(bound), base.tenantId, inbox),
      relay: () => {
        if (!c.env.CONTROL_PLANE_URL) throw new HTTPException(503, { message: 'Connecting an account needs the hosted platform.' });
        return { controlPlaneUrl: c.env.CONTROL_PLANE_URL, tenantId: base.tenantId, scopeId: inbox };
      },
    };
  },
  // Made the way any space is, so for now only someone who may create a space gets an inbox.
  createInbox: async (c) => {
    const node = await nodeFor(c.req.raw, c.env);
    const principal = await requirePeopleAdmin(c);
    const { base, sub } = await subjectOf(c.req.raw, c.env);
    const directory = identityDo(c.env, base);
    const asked = `inbox-${ulid().toLowerCase().slice(-12)}`;
    const slug = await directory.claimInbox(sub, asked);
    // An inbox claimed before and still not made is asked for again under the address it holds:
    // `drive/request-space` asks the platform again only when the earlier request failed.
    try {
      await requestSpace(c, node, principal, sub, { name: 'Inbox', slug, settings: { name: 'Inbox', icon: 'users', color: '#64748b' } });
    } catch (error) {
      if (slug === asked) await directory.forgetInbox(sub, slug);
      throw error;
    }
    return { slug };
  },
  assistants: {
    read: async (c) => { const { base, sub } = await subjectOf(c.req.raw, c.env); return identityDo(c.env, base).inboxAssistants(sub); },
    write: async (c, access) => { const { base, sub } = await subjectOf(c.req.raw, c.env); await identityDo(c.env, base).setInboxAssistants(sub, access); },
  },
  now: () => Date.now(),
});
/**
 * Flows belong to the install: a caller sees and edits those whose every space they own. Each
 * route reaches the spaces as the caller, and a flow saved acts as the caller's login.
 */
/** A batch of approvals is driven this many runs at a time (at least), this many passes each, this many times at most. */
const FLOW_DRIVE_LIMIT = 50;
const FLOW_DRIVE_PASSES = 3;
const FLOW_DRIVE_ROUNDS = 4;

async function flowAccessFor(c: Context<{ Bindings: Env }>): Promise<FlowAccess> {
  const env = c.env;
  const { base, sub, label } = await subjectOf(c.req.raw, env);
  const host = hostFor(env);
  const directory = identityDo(env, base);
  // Drive a space's due runs after the response, as the runs just started there need. One run: the
  // default drive. A batch: as many runs as it started, a few passes each, again while work remains.
  const driveFlows = (scope: string, runs?: number) => {
    const node = scopeId.parse(scope);
    const work = async () => {
      if (runs === undefined) return void await host.runDueJobs(base.tenantId, node);
      const limit = Math.max(FLOW_DRIVE_LIMIT, runs);
      for (let round = 0; round < FLOW_DRIVE_ROUNDS; round++) {
        const report = await host.runDueJobs(base.tenantId, node, { limit, maxPasses: FLOW_DRIVE_PASSES });
        // Nothing picked up, or all of it settled within its passes: the batch is through.
        if (report.attempted < limit && report.advanced === 0) return;
      }
    };
    return defer(c, work().catch((error: unknown) => {
      console.error('drive.flow.run-failed', { error: error instanceof Error ? error.message : String(error) });
    }));
  };
  return {
    sub,
    author: label,
    tenantId: base.tenantId,
    sites: async () => Promise.all((await sitesForSubject(env, base, sub, host)).map(async (site) => ({
      slug: site.slug, name: site.name, scopeId: site.scopeId, scope: site.scope,
      // An owner manages the space's people; that is who may automate it.
      manages: await site.scope.invoke<{ canManage: boolean }>('drive/people-access').then((a) => a.canManage, () => false),
    }))),
    store: {
      list: () => directory.listFlows(),
      save: (input, create) => directory.saveFlow(input, create),
      delete: (id) => directory.deleteFlow(id),
    },
    newId: () => ulid(),
    now: () => new Date().toISOString(),
    start: async (scope, job, instance, payload, options) => {
      const node = { tenantId: base.tenantId, scopeId: scopeId.parse(scope) };
      await host.startJobRun(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job, instance, payload });
      if (options?.drive !== false) await driveFlows(scope);
    },
    drive: (scope, runs) => driveFlows(scope, runs),
  };
}
mountFlows(app, flowAccessFor);
/**
 * The same flow routes, off the public table: the MCP endpoint's flow tools call them in-process
 * as the caller, so an assistant meets exactly the checks the app does.
 */
const flowRoutes = new Hono<{ Bindings: Env }>();
flowRoutes.onError((err, c) => problemResponse(c, err));
mountFlows(flowRoutes, flowAccessFor);
mountExtract(app, async (c) => {
  const env = c.env;
  const principal = await principalFor(env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, env);
  const host = hostFor(env);
  return {
    scope: await host.getScope(principal, node.tenantId, node.scopeId),
    unavailable: async () => {
      if (!env.AI) return 'Entity extraction isn’t available here.';
      if (!(await identityDo(env, node).readSpaceSettings(node.scopeId))?.extractEntities) {
        return 'Finding people and companies is off in this space. An administrator can turn it on in space settings.';
      }
      return null;
    },
    queue: async (files, manual) => {
      for (let i = 0; i < files.length; i += 10) {
        await Promise.all(files.slice(i, i + 10).map(async (file) => {
          const payload: ExtractPayload = { tenantId: node.tenantId, scopeId: node.scopeId, fileId: file.id, principal, ...(manual ? { manual: true as const } : {}) };
          await host.startJobRun(node.tenantId, node.scopeId, {
            moduleId: DRIVE_MODULE_ID, job: EXTRACT_ENTITIES_JOB, instance: manual ? manualExtractInstance(file.id) : file.id, payload,
          });
        }));
      }
      await defer(c, host.runDueJobs(node.tenantId, node.scopeId).catch((error: unknown) => {
        console.error('drive.entity-extraction.run-failed', { error: error instanceof Error ? error.message : String(error) });
      }));
    },
  };
});
mountLabel(app, async (c) => {
  const env = c.env;
  const principal = await principalFor(env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, env);
  const host = hostFor(env);
  return {
    scope: await host.getScope(principal, node.tenantId, node.scopeId),
    unavailable: async () => {
      if (!env.AI) return 'Document AI isn’t available here.';
      if (!(await identityDo(env, node).readSpaceSettings(node.scopeId))?.autoLabel) {
        return 'Document AI is off in this space. An administrator can turn it on in space settings.';
      }
      return null;
    },
    queue: async (files) => {
      // A few at a time: each file is two run reads and a start against the scope.
      for (let i = 0; i < files.length; i += 10) {
        await Promise.all(files.slice(i, i + 10).map(async (file) => {
          const previous = latestWrote(await labelRuns(host, node, file.id));
          const payload: AutoLabelPayload = {
            tenantId: node.tenantId, scopeId: node.scopeId, fileId: file.id, principal, manual: true, ...(previous ? { previous } : {}),
          };
          await host.startJobRun(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job: AUTO_LABEL_JOB, instance: manualInstance(file.id), payload });
        }));
      }
      await defer(c, host.runDueJobs(node.tenantId, node.scopeId).catch((error: unknown) => {
        console.error('drive.document-ai.run-failed', { error: error instanceof Error ? error.message : String(error) });
      }));
    },
  };
});
mountSorting(app, async (c) => {
  const env = c.env;
  const principal = await requirePeopleAdmin(c);
  const node = await nodeFor(c.req.raw, env);
  const host = hostFor(env);
  const settings = await identityDo(env, node).readSpaceSettings(node.scopeId);
  const start = async (job: string, instance: string) => {
    const payload: SpacePayload = { tenantId: node.tenantId, scopeId: node.scopeId, principal };
    await host.startJobRun(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job, instance, payload });
    await defer(c, host.runDueJobs(node.tenantId, node.scopeId).catch((error: unknown) => {
      console.error('drive.sorting.run-failed', { job, error: error instanceof Error ? error.message : String(error) });
    }));
  };
  return {
    scope: await host.getScope(principal, node.tenantId, node.scopeId),
    unavailable: async () => {
      if (!env.AI) return 'Sorting documents isn’t available here.';
      return settings?.autoLabel ? null : 'Turn on Summaries first: documents are sorted by the text that is read then.';
    },
    categories: async () => settings?.categories ?? [],
    refused: async () => settings?.refusedCategories ?? [],
    sort: () => start(SORT_JOB, SORT_INSTANCE),
    sorting: async () => (await host.jobRuns(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job: SORT_JOB, status: 'running', limit: 1 })).length > 0,
    suggested: async (key) => (await host.jobRuns(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job: SUGGEST_JOB, instance: key, limit: 1 }))[0],
    suggest: (key) => start(SUGGEST_JOB, key),
    now: () => Date.now(),
  };
});
mountProcessing(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  return {
    // As the caller: the list names only files they can read.
    scope: await host.getScope(principal, node.tenantId, node.scopeId),
    driveModuleId: DRIVE_MODULE_ID,
    runs: async (filter) => (await host.jobRuns(node.tenantId, node.scopeId, filter)) as RunRecord[],
    now: () => Date.now(),
  };
});
mountMail(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, c.env);
  return {
    scope: await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId),
    relay: () => {
      if (!c.env.CONTROL_PLANE_URL) throw new HTTPException(503, { message: 'Email to a space needs the hosted platform.' });
      return { controlPlaneUrl: c.env.CONTROL_PLANE_URL, tenantId: node.tenantId, scopeId: node.scopeId };
    },
  };
});
app.post('/api/sites', async (c) => {
  const node = await nodeFor(c.req.raw, c.env);
  const principal = await requirePeopleAdmin(c);
  const subject = await (await providerFor(c.env, baseNode(c.req.raw, c.env))).resolve(c.req.raw.headers);
  if (!subject) throw new HTTPException(401, { message: 'unauthorized' });
  const input = z.object({ name: z.string().trim().min(1).max(100), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), settings: spaceSettingsSchema.optional() }).safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400, { message: 'Enter a name and a valid space address.' });
  return c.json(await requestSpace(c, node, principal, subject.sub, input.data), 202);
});

/** Reserve a space address for this login and ask the platform to make the space, with this login as its owner. */
async function requestSpace(c: Context<{ Bindings: Env }>, node: Node, principal: PrincipalId, sub: string, input: { name: string; slug: string; settings?: SpaceSettings }) {
  const reservation = await identityDo(c.env, node).reserveSpace(input.slug, sub, ulid());
  if (reservation.error) throw new HTTPException(reservation.error === 'rate' ? 429 : 409, {message: reservation.error === 'rate' ? 'You can create up to 10 spaces per hour.' : reservation.error === 'cap' ? 'This tenant has reached its 100-space limit.' : 'This space address is already reserved.'});
  const owner = principalId.parse(reservation.owner);
  await identityDo(c.env, node).rememberSpaceCreator(owner, sub);
  if (input.settings) await identityDo(c.env, node).writeSpaceSettings(`creator:${owner}`, {...input.settings, name: input.name});
  // The provision request is a platform intent; flagging the response kicks an immediate
  // drain, so the space is created in seconds rather than at the next sweep.
  const scope = await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId, kickFlags((name, value) => c.header(name, value)));
  return scope.invoke('drive/request-space', { ...input, owner });
}
app.get('/api/site-requests', async (c) => {
  const node = await nodeFor(c.req.raw, c.env);
  const principal = await requirePeopleAdmin(c);
  const scope = await hostFor(c.env).getScope(principal, node.tenantId, node.scopeId);
  return c.json(await scope.invoke('drive/space-requests', {}));
});

const pluginImportBudget = new Map<string, { count: number; resetAt: number }>();
function reservePluginImport(principal: string) {
  // Shared by GitHub and npm; best effort per isolate, ahead of upstream fetches.
  const now = Date.now(), previous = pluginImportBudget.get(principal);
  if (pluginImportBudget.size > 1000) for (const [key, value] of pluginImportBudget) if (value.resetAt <= now) pluginImportBudget.delete(key);
  const budget = previous && previous.resetAt > now ? previous : { count: 0, resetAt: now + 60 * 60_000 };
  if (budget.count >= 20) throw new HTTPException(429, { message: 'Too many plugin imports. Try again later.' });
  pluginImportBudget.set(principal, { ...budget, count: budget.count + 1 });
}
app.post('/api/plugin-import/github', async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const input = z.object({repo:z.string().min(3).max(200),ref:z.string().max(100).optional(),path:z.string().max(200).optional()}).safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400, { message: 'Enter a GitHub repository and optional ref or folder.' });
  reservePluginImport(principal);
  try {
    const result = await importGithubPlugin(input.data, fetch, c.env.GITHUB_TOKEN);
    const node = await nodeFor(c.req.raw, c.env);
    const token = c.env.ROUTER_SECRET ? await signPluginImport(c.env.ROUTER_SECRET, {
      principal, scope: node.scopeId, manifest: result.manifest, source: result.source, ...result.provenance,
    }, Date.now()) : undefined;
    return c.json({...result, provenance: {...result.provenance, token}});
  }
  catch (error) { throw new HTTPException(422, {message:error instanceof Error ? error.message : 'Could not import this plugin.'}); }
});
function npmRegistryFor(env: Env) {
  if (!env.NPM_REGISTRY_URL) return undefined;
  try { return normalizeNpmRegistry(env.NPM_REGISTRY_URL); }
  catch (error) { throw new HTTPException(500, { message: `NPM_REGISTRY_URL is invalid: ${error instanceof Error ? error.message : 'unusable'}` }); }
}
app.post('/api/plugin-import/npm', async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const input = z.object({name:z.string().min(1).max(214),version:z.string().max(100).optional()}).safeParse(await c.req.json());
  if (!input.success) throw new HTTPException(400, { message: 'Enter an npm package and optional version or tag.' });
  const registry = npmRegistryFor(c.env);
  reservePluginImport(principal);
  try {
    const result = await importNpmPlugin(input.data, fetch, registry);
    const node = await nodeFor(c.req.raw, c.env);
    const token = c.env.ROUTER_SECRET ? await signPluginImport(c.env.ROUTER_SECRET, {
      principal, scope: node.scopeId, manifest: result.manifest, source: result.source, ...result.provenance,
    }, Date.now()) : undefined;
    return c.json({...result, provenance: {...result.provenance, token}});
  }
  catch (error) { throw new HTTPException(422, {message:error instanceof Error ? error.message : 'Could not import this plugin.'}); }
});

mountViewers(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) return null;
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const scope = await host.getScope(principal, node.tenantId, node.scopeId);
  const attachments = () => host.attachments(principal, node.tenantId, node.scopeId);
  const entityOf = (id: string) => ({ entityType: 'plugin_install', entityId: id });
  return {
    assistant: await assistantAsks(c.env, c.req.raw),
    invoke: (operation, input) => scope.invoke(operation, input),
    store: async (id, name, body) => (await (await attachments()).upload({
      // Not as JavaScript: its text is not something to search for.
      entity: entityOf(id), filename: name, contentType: 'application/octet-stream', visibility: 'internal', body,
    })).id,
    stored: async (id) => (await (await attachments()).list(entityOf(id))).map((a) => a.id),
    open: async (ref) => (await attachments()).openStream(ref),
    discard: async (ref) => (await attachments()).remove(ref),
    verify: (token, manifest, source) => verifyPluginImport(c.env.ROUTER_SECRET, token, principal, node.scopeId, manifest, source, Date.now()),
  };
});

/** The authenticated, reachable space roster shared by the picker and grant discovery. */
async function accessibleSites(request: Request, env: Env) {
  const { base, sub } = await subjectOf(request, env);
  return sitesForSubject(env, base, sub);
}

/** Who is asking, as a login on this install — 401 when nobody is. */
async function subjectOf(request: Request, env: Env) {
  const base = baseNode(request, env);
  // The SUBJECT, not a principal: who is asking is a fact about the install, and a
  // principal is a fact about ONE space (K-22 — the same login is a different principal
  // in each). Going through `principalFor` here asked the wrong question: it resolves
  // against the SELECTED space, so a member of three spaces who happens to be looking at
  // a fourth got 401 from the very endpoint that would have let them leave it.
  const subject = await (await providerFor(env, base)).resolve(request.headers);
  if (!subject) throw new HTTPException(401, { message: 'unauthorized' });
  return { base, sub: subject.sub, label: subject.name || subject.email || subject.sub };
}

/**
 * The spaces one login can enter, each with its principal and stub there. A caller that passes
 * `failed` is also told the names of spaces the login is bound in that could not be reached.
 */
async function sitesForSubject(env: Env, base: Node, sub: string, host = hostFor(env), failed?: string[]) {
  const directory = identityDo(env, base);

  /**
   * A space is listed when this login is bound in it AND it still resolves.
   *
   * Both halves are per space, so both are asked per space. The binding is what makes
   * the entry mean "you can open this"; the stub is what makes it mean "it is still
   * there" — the registry is written at provision and nothing can remove an entry when
   * a space is deleted (`onDeleteScope` carries no tenant, and the registry is per
   * tenant), so without this a deleted space would sit in the switcher forever.
   *
   * Selecting a dead space was never dangerous: `getScope` validates the (tenant, scope)
   * pair against the directory and refuses an unknown or inactive scope (K-3). This is
   * about the list being honest, not about the data path being safe.
   *
   * A signed-in caller bound in NO space gets an empty list rather than 401. They are
   * authenticated; they simply have nowhere to go, and that is what the switcher should
   * say.
   */
  const mine = await Promise.all(
    (await directory.listSites()).map(async (site) => {
      const bound = await directory.resolvePrincipal(site.scopeId, sub);
      if (!bound) return null;
      try {
        const principal = principalId.parse(bound);
        const scope = await host.getScope(principal, base.tenantId, scopeId.parse(site.scopeId));
        const settings = await directory.readSpaceSettings(site.scopeId);
        return {...site, principal, scope, name: settings?.name ?? site.name, icon: settings?.icon, color: settings?.color};
      } catch (error) {
        // A space that is gone or switched off is an answer, and drops off every list. Anything
        // else is a read that failed: the space is still theirs, so one who asked is told which.
        if (failed && !refused(error)) failed.push(site.name);
        return null;
      }
    }),
  );
  return mine.filter((site): site is NonNullable<typeof site> => site !== null);
}

/** Discover direct folder grants across the spaces this login can enter. */
app.get('/api/shared-folders', async (c) => {
  const mine = await accessibleSites(c.req.raw, c.env);
  const here = (await nodeFor(c.req.raw, c.env)).scopeId;
  const groups = await Promise.all(mine.map(async site => {
    try {
      const result = await site.scope.invoke<{ folders: Array<{ id: string; parent_id: string; name: string; path: string }> }>('drive/list-shared-folders', {});
      return result.folders.map(folder => ({ ...folder, siteSlug: site.slug, siteName: site.name, current: site.scopeId === here }));
    } catch {
      // One inaccessible scope must not hide grants in the others.
      return [];
    }
  }));
  return c.json({ folders: groups.flat() });
});

/** Every space's tasks at once, each read as who the caller is there (`task-routes.ts`). */
mountTasks(app, async (c) => {
  const { base, sub } = await subjectOf(c.req.raw, c.env);
  // Unlike the switcher, this list says which of the caller's spaces it could not reach.
  const unavailable: string[] = [];
  const [mine, { scopeId: here }] = await Promise.all([sitesForSubject(c.env, base, sub, undefined, unavailable), nodeFor(c.req.raw, c.env)]);
  return {
    sites: mine.map(site => ({ slug: site.slug, name: site.name, icon: site.icon, color: site.color, current: site.scopeId === here, scope: site.scope })),
    unavailable,
  };
});

app.get('/api/sites', async (c) => {
  const mine = await accessibleSites(c.req.raw, c.env);

  /**
   * WHICH of them this request is looking at — the one fact the client cannot work out.
   *
   * A selection rides as `x-site` and so is already known in the browser, but the
   * DEFAULT is the scope the router asserted from the hostname, and its slug is only
   * knowable here. Without this a space list can say what you have and not where you
   * are, which is the one thing a list of places is for.
   *
   * Still slug and name: `current` is a boolean about this request, not the scope id.
   */
  const here = (await nodeFor(c.req.raw, c.env)).scopeId;

  return c.json(
    mine.map((site) => ({ slug: site.slug, name: site.name, icon: site.icon, color: site.color, current: site.scopeId === here })),
  );
});

/**
 * Delete a space: an owner of THAT space retires it.
 *
 * Authority is read in the target, never the selection — the caller's principal there,
 * and `drive/archive-space`'s `drive:manage` check run as it — so owning one space does
 * not reach another. The operation enqueues the platform's `archive-scope` intent from
 * the space itself, and the kick drains it now rather than at the next sweep.
 *
 * The registry entry goes at once: this route has the tenant in hand, which
 * `onDeleteScope` does not, so this is the place the switcher learns the space is gone.
 *
 * The install's home space — the one the hostname routes to — is refused: every request
 * without a selection lands there, and the install's identity configuration is keyed by it.
 */
app.delete('/api/sites/:slug', async (c) => {
  const base = baseNode(c.req.raw, c.env);
  const site = (await accessibleSites(c.req.raw, c.env)).find(site => site.slug === c.req.param('slug'));
  if (!site) throw new HTTPException(404, { message: 'Space not found.' });
  if (site.scopeId === base.scopeId) throw new HTTPException(409, { message: 'This is the home space of this install and cannot be deleted.' });
  const scope = await hostFor(c.env).getScope(site.principal, base.tenantId, scopeId.parse(site.scopeId), kickFlags((name, value) => c.header(name, value)));
  const { canManage } = await scope.invoke<{ canManage: boolean }>('drive/people-access');
  if (!canManage) throw new HTTPException(403, { message: 'Only an owner can delete this space.' });
  await scope.invoke('drive/archive-space', {});
  const directory = identityDo(c.env, base);
  await directory.forgetSite(site.scopeId);
  await directory.deleteSpaceSettings(site.scopeId);
  // Flows stop watching it and copying into it; one left with no spaces at all can no longer run.
  await directory.forgetFlowScope(site.scopeId);
  return c.body(null, 204);
});

mountForgetCached(app);

/** Who am I — the first call every client makes. */
app.get('/api/me', async (c) => {
  const node = await nodeFor(c.req.raw, c.env);
  // The auth config belongs to the INSTALL the hostname routed to, so it is read
  // through `baseNode` — never through the selected space. A selected space carries no
  // `substrat:auth` of its own, so reading it there would answer 503 for a caller whose
  // base session is perfectly good. Identity is the install's; membership is the
  // space's, and `node` below is what resolves that.
  const instance = await instanceFor(c.env, baseNode(c.req.raw, c.env));
  const subject = await providerOf(instance).resolve(c.req.raw.headers);
  const principal = subject
    ? await identityDo(c.env, node).resolvePrincipal(node.scopeId, subject.sub)
    : null;

  // Tell the identity pool what this resolve established, after the response. Every
  // screen asks `/api/me` first, so this one call catches every way a login becomes
  // bound here — the owner's first sign-in, a claim link — and reports a signed-in
  // login bound to NOTHING as absent, which is how a stale entry drops off. Once per
  // login per isolate, and it never throws.
  if (subject) {
    await defer(c, observePlace(reporterFor(instance.identity), node.scopeId, subject.sub, principal));
  }

  /**
   * And tell the DRIVE what to call them (#79), for the same reason and in the same place.
   *
   * A grant names a principal, and a principal is a ULID — so a share dialog that has to
   * let someone pick a PERSON needs an email beside it. Nothing in the platform keeps one:
   * the identity directory maps a subject to a principal and stores no display identity,
   * and the invite row that carried an email stops existing when it is accepted.
   *
   * Here is where it can be known truthfully. `subject.email` and `subject.name` come off
   * a verified session, which is exactly why `drive/record-person` has no HTTP route — over
   * one, a member could write another member's address onto their own row. This call is the
   * only way in, and it can only ever record the caller.
   *
   * After the response, like the report above: this is bookkeeping, and nobody's screen
   * should wait for it. A failure is dropped for the same reason — `/api/me` answering
   * "who you are" must not fail because a display name could not be filed.
   */
  if (principal) {
    const who = principalId.parse(principal);
    // EVERY bound principal, and every part of it deferred.
    //
    // Three things this got wrong when written. Gating on a claim being present meant a
    // principal whose issuer releases neither name nor email was never recorded at all —
    // so the roster's "a principal and nothing else" row, which the UI renders and a test
    // covers, could not actually occur. It also meant a claim the issuer STOPPED releasing
    // was never cleared, leaving a name nothing upstream still asserts. And `getScope` was
    // awaited out here, ahead of the defer and outside the catch, so its latency was on the
    // critical path of `/api/me` and its failure was the route's failure — for bookkeeping.
    //
    // Now the whole chain is inside the swallowed promise: nulls are written as nulls, and
    // "who you are" cannot fail because a display name could not be filed.
    await defer(
      c,
      (async () => {
        try {
          const scope = await hostFor(c.env).getScope(who, node.tenantId, node.scopeId);
          await scope.invoke('drive/record-person', {
            email: subject?.email ?? null,
            name: subject?.name ?? null,
          });
        } catch {
          // Bookkeeping. The answer above has already gone out.
        }
      })(),
    );
  }

  if (principal) return c.json({ principal: principalId.parse(principal), user: { name: subject?.name, email: subject?.email } });
  // Signed in, bound to nothing here (#365). A 401 would say "nobody is signed in", and
  // the client answers that with a Sign in button — which signs them in as the same login
  // and lands them here again. Who they are is known; that they have no space is the fact.
  if (subject) return c.json({ principal: null, user: { name: subject.name, email: subject.email } });
  return c.json({ error: 'unauthorized' }, 401);
});

/** The claim token rides in the body, so it is never a query string. See the route below. */

/**
 * Redeem an owner-claim link — the only way into an install whose first-sign-in window
 * closed before its owner signed in. Since Substrat #1686 the link is a `become`
 * capability in the scope, and the platform's route does the whole redemption: it refuses
 * a signed-out caller, checks the secret is the scope's current link before spending its
 * one use, exchanges it, and binds the signed-in subject. One refusal for every failure.
 */
mountOwnerClaim<Env, Node>(app, {
  nodeFor,
  // Identity is the install's; the seat is the selected space's — the `/api/me` split.
  authProvider: (env, req) => providerFor(env, baseNode(req, env)),
  directory: (env, node) => identityDo(env, node),
  host: (env) => hostFor(env),
  noun: 'space',
});


/**
 * Index what was just written now rather than at the next sweep (#169). The kernel queued
 * the attachment's text extraction inside the upload; running the scope's due jobs reads,
 * extracts and indexes it, and also advances the one-off backfill of older attachments.
 * After the response where the runtime allows it, so a large PDF never delays an upload.
 */
async function indexSoon(
  c: Pick<Context, 'executionCtx'>, host: CloudflareScopeHost, node: Node, queue?: () => Promise<void>,
): Promise<void> {
  // `queue` starts any run this write owes first, so the one drive below takes it too —
  // after the extraction it waits on, which the kernel queued earlier.
  // A second drive takes the runs the first one's dispatcher started: Document AI and any flow.
  const work = (queue ? queue() : Promise.resolve()).then(() => host.runDueJobs(node.tenantId, node.scopeId))
    .then(() => queue ? host.runDueJobs(node.tenantId, node.scopeId) : undefined).catch((error: unknown) => {
    console.error('drive.text-index.run-failed', { error: error instanceof Error ? error.message : String(error) });
  });
  await defer(c, work);
}

/**
 * Queue Document AI for a write, in a space whose administrator turned it on. One run
 * per file: a live run is joined; a version already settled is left alone; a file in its
 * cooldown gets a run that waits it out (`planRun`), so a client saving every few seconds
 * buys two calls and then at most one a day, and the last version still gets described. Nothing is queued
 * where there is no model, or for an encrypted `.locked` file. Never throws: a failed
 * queue is a log line, not a failed upload.
 */
async function labelSoon(
  env: Env, host: CloudflareScopeHost, node: Node, principal: PrincipalId, file: { id: string; name: string; versionId: string },
): Promise<void> {
  if (!env.AI || isLockedName(file.name)) return;
  try {
    if (!(await identityDo(env, node).readSpaceSettings(node.scopeId))?.autoLabel) return;
    const key = { moduleId: DRIVE_MODULE_ID, job: AUTO_LABEL_JOB, instance: file.id };
    // Manual runs count too: one that answered about this version settles it, and starts the cooldown.
    const plan = planRun(await labelRuns(host, node, file.id), file.versionId, Date.now());
    if (!plan) return;
    const payload: AutoLabelPayload = { tenantId: node.tenantId, scopeId: node.scopeId, fileId: file.id, principal, ...plan };
    await host.startJobRun(node.tenantId, node.scopeId, { ...key, payload });
  } catch (error) {
    console.error('drive.document-ai.queue-failed', { fileId: file.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Queue entity extraction for a version, in a space that turned it on. One run per file: a live
 * run is joined (and follows the newer version); a version a run already read is left alone.
 * Never throws: a failed queue is a log line, not a failed upload.
 */
async function extractSoon(
  env: Env, host: CloudflareScopeHost, node: Node, principal: PrincipalId, file: { id: string; name: string; versionId: string },
): Promise<void> {
  if (!env.AI || isLockedName(file.name)) return;
  try {
    if (!(await identityDo(env, node).readSpaceSettings(node.scopeId))?.extractEntities) return;
    if (alreadyReadBy(await extractRuns(host, node, file.id), file.versionId)) return;
    const payload: ExtractPayload = { tenantId: node.tenantId, scopeId: node.scopeId, fileId: file.id, principal };
    await host.startJobRun(node.tenantId, node.scopeId, { moduleId: DRIVE_MODULE_ID, job: EXTRACT_ENTITIES_JOB, instance: file.id, payload });
  } catch (error) {
    console.error('drive.entity-extraction.queue-failed', { fileId: file.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Every entity extraction run of a file: its automatic instance and its manual one. */
async function extractRuns(host: CloudflareScopeHost, node: Node, fileId: string) {
  const key = (instance: string) => ({ moduleId: DRIVE_MODULE_ID, job: EXTRACT_ENTITIES_JOB, instance });
  const [auto, manual] = await Promise.all([
    host.jobRuns(node.tenantId, node.scopeId, key(fileId)),
    host.jobRuns(node.tenantId, node.scopeId, key(manualExtractInstance(fileId))),
  ]);
  return [...auto, ...manual];
}

/** Every Document AI run of a file: its automatic instance and its manual one. */
async function labelRuns(host: CloudflareScopeHost, node: Node, fileId: string) {
  const key = (instance: string) => ({ moduleId: DRIVE_MODULE_ID, job: AUTO_LABEL_JOB, instance });
  const [auto, manual] = await Promise.all([
    host.jobRuns(node.tenantId, node.scopeId, key(fileId)),
    host.jobRuns(node.tenantId, node.scopeId, key(manualInstance(fileId))),
  ]);
  return [...auto, ...manual];
}

/**
 * Bytes in. Three hops, in the order the seam forces: ensure the file row exists (an
 * attachment binds to an entity, so the entity has to be there first), put the bytes
 * through the attachment surface — which never touches the scope's invoke pipe — then
 * record the version that names the attachment.
 *
 * The permission is checked twice and that is not redundant: `ensure-file` checks
 * `drive:write` on the folder, and the upload checks the declared target's write key
 * against the FILE. A caller who could create a row but not attach to it is refused
 * between the two, with the row already there — harmless, because a file with no
 * version is exactly what "created, nothing written yet" means.
 */
app.post('/api/folders/:folderId/content', async (c) => {
  const env = c.env;
  const principal = await principalFor(env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, env);
  const name = c.req.query('name');
  if (!name) throw new HTTPException(400, { message: 'name is required' });
  // Other folders a document is filed in too, where the source allows it; refused before anything is written.
  const alsoIn = c.req.queries('alsoIn') ?? [];
  if (alsoIn.length > 10) throw new HTTPException(400, { message: 'a file can be filed in at most 10 other folders' });

  const host = hostFor(env);
  const target = await uploadTargetFor(c, host, node, principal);
  // `?create=only` is "New → …": a starter file must never become a version of a
  // file that already has content under that name.
  const outcome = await uploadToFolder(target, {
    folderId: c.req.param('folderId'), name, alsoIn,
    mime: c.req.header('content-type') ?? 'application/octet-stream',
    body: () => takeUpload(c.req.raw, () => isConnected(target.scope), c.req.query('size')),
    existing: c.req.query('create') === 'only' ? 'refuse' : 'version',
  });
  // In the app a refused send fails the request, as it always has; the file is uploaded all the same.
  if (outcome.source?.error !== undefined) throw outcome.source.error;
  return c.json(outcome.file, 201);
});

/**
 * One upload's target in a space, as `principal` there: the stub, the attachment surface for the
 * bytes, and the indexing and automation run after the write (the app's upload, the assistant's
 * and an upload link's all go through `uploadToFolder` with this).
 */
async function uploadTargetFor(c: Pick<Context, 'executionCtx'>, host: CloudflareScopeHost, node: Node, principal: PrincipalId): Promise<UploadTarget> {
  const scope = await host.getScope(principal, node.tenantId, node.scopeId);
  return {
    scope,
    store: async (fileId, name, mime, body) => (await (await host.attachments(principal, node.tenantId, node.scopeId)).upload({
      entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body,
    })).id,
    read: async (attachment, max) => {
      const opened = await (await host.attachments(principal, node.tenantId, node.scopeId)).openStream(attachment);
      if (!opened) return null;
      if (opened.record.size > max) {
        await opened.body.stream.getReader().cancel().catch(() => {});
        return null;
      }
      return new Uint8Array(await new Response(opened.body.stream as unknown as ReadableStream<Uint8Array>).arrayBuffer());
    },
    afterWrite: () => indexSoon(c, host, node, () => kickAutomation(host, node)),
  };
}

/**
 * Upload links (`drive_create-upload-link`): the token is the credential, and it is redeemed as
 * the login that made it, resolved to its principal in the space again now.
 */
const uploadLinkStore = (c: Context<{ Bindings: Env }>) => {
  const env = c.env;
  const base = baseNode(c.req.raw, env);
  const directory = identityDo(env, base);
  const host = hostFor(env);
  return {
    directory,
    targetFor: async (sub: string, scope: string) => {
      const parsed = scopeId.safeParse(scope);
      const bound = parsed.success ? await directory.resolvePrincipal(parsed.data, sub) : null;
      if (!bound || !parsed.success) return null;
      return uploadTargetFor(c, host, { tenantId: base.tenantId, scopeId: parsed.data }, principalId.parse(bound)).catch(() => null);
    },
    now: () => Date.now(),
  };
};
mountUploadLinks(app, async (c) => {
  const { directory, targetFor, now } = uploadLinkStore(c);
  return { peek: (hash) => directory.peekUploadLink(hash), claim: (hash) => directory.claimUploadLink(hash), targetFor, now };
});
/** The same for a link to a folder, which takes many files (`drive_create-upload-folder-link`). */
mountUploadFolderLinks(app, async (c) => {
  const { directory, targetFor, now } = uploadLinkStore(c);
  return {
    peek: (hash) => directory.peekUploadFolderLink(hash), claim: (hash) => directory.claimUploadFolderLink(hash),
    end: (hash) => directory.endUploadFolderLink(hash), targetFor, now,
  };
});

/** An administrator can run the scope's due text extraction without waiting for the sweep. */
app.post('/api/maintenance/text-backfill', async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const stub = await host.getScope(principal, node.tenantId, node.scopeId);
  const access = await stub.invoke<{ canManage: boolean }>('drive/people-access');
  if (!access.canManage) throw new HTTPException(403, { message: 'manage access required' });
  // The kernel owns extraction and its backfill; this runs whatever is due now.
  const report = await host.runDueJobs(node.tenantId, node.scopeId);
  return c.json(report, 202);
});

/**
 * Bytes out. The version says where they are; the attachment surface decides whether
 * this caller may have them, checking the declared target's read key against the
 * owning file — the same key that let them see the row.
 */
mountTextContent(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) return null;
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const stub = await host.getScope(principal, node.tenantId, node.scopeId);
  return {
    getFile: (fileId) => stub.invoke<TextContentRecord>('drive/get-file', { fileId }),
    upload: async (id, name, mime, body) => {
      const attachment = await (await host.attachments(principal, node.tenantId, node.scopeId)).upload({
        entity: { entityType: 'file', entityId: id }, filename: name, contentType: mime, visibility: 'internal', body,
      });
      return attachment.id;
    },
    record: (fileId, blobRef, expectedCurrentVersion) => stub.invoke<{ id: string; current_version_id: string | null }>(
      'drive/record-version', { fileId, expectedCurrentVersion, location: { source: 'blob', blobRef } },
    ),
    afterWrite: () => indexSoon(c, host, node, () => kickAutomation(host, node)),
  };
});

mountFileContent(app, async (c) => {
  const principal = await principalFor(c.env, c.req.raw);
  if (!principal) return null;
  const node = await nodeFor(c.req.raw, c.env);
  const host = hostFor(c.env);
  const stub = await host.getScope(principal, node.tenantId, node.scopeId);
  return {
    getFile: (fileId, versionId) => stub.invoke<FileContentRecord>(
      versionId ? 'drive/get-version' : 'drive/get-file',
      versionId ? { fileId, versionId } : { fileId },
    ),
    openAttachment: async (id, options) => (await host.attachments(principal, node.tenantId, node.scopeId)).openStream(id, options),
  };
});

/**
 * App passwords for WebDAV clients (#299). Managed by the signed-in login, not by a
 * space: a password belongs to the person and reaches whichever spaces they can enter.
 * The secret is returned once, at creation, and only its hash is stored.
 */
async function sessionSubject(c: Context<{ Bindings: Env }>): Promise<string> {
  const subject = await (await providerFor(c.env, baseNode(c.req.raw, c.env))).resolve(c.req.raw.headers);
  if (!subject) throw new HTTPException(401, { message: 'unauthorized' });
  return subject.sub;
}

app.get('/api/app-passwords', async (c) => {
  const sub = await sessionSubject(c);
  return c.json({ passwords: await identityDo(c.env, baseNode(c.req.raw, c.env)).listAppPasswords(sub) });
});

app.post('/api/app-passwords', async (c) => {
  const sub = await sessionSubject(c);
  const name = appPasswordName((await c.req.json().catch(() => null) as { name?: unknown } | null)?.name);
  if (!name) throw new HTTPException(400, { message: 'Name this password after the device or app that will use it (at most 60 characters).' });
  const token = mintAppPassword();
  const created = await identityDo(c.env, baseNode(c.req.raw, c.env)).createAppPassword(ulid(), sub, name, await sha256Hex(token));
  if ('error' in created) throw new HTTPException(409, { message: 'This login already has 20 app passwords. Revoke one you no longer use.' });
  return c.json({ ...created, password: token }, 201);
});

app.delete('/api/app-passwords/:id', async (c) => {
  const sub = await sessionSubject(c);
  const revoked = await identityDo(c.env, baseNode(c.req.raw, c.env)).revokeAppPassword(sub, c.req.param('id'));
  if (!revoked) throw new HTTPException(404, { message: 'no such app password' });
  return c.body(null, 204);
});

/**
 * `/dav`: the drive over WebDAV. An app password names a login; the spaces it reaches are
 * worked out per request exactly as the space picker does, and every read and write runs
 * as that login's principal in the space it touches.
 */
mountWebdav(app, async (c, password, username) => {
  const env = c.env;
  const base = baseNode(c.req.raw, env);
  const directory = identityDo(env, base);
  const sub = await directory.verifyAppPassword(await sha256Hex(password));
  if (!sub) {
    // The username decides nothing; it is logged so a failed attempt stays attributable.
    console.warn('drive.webdav.auth-failed', { username: username.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128), method: c.req.method });
    return null;
  }
  const host = hostFor(env);
  const sites = await sitesForSubject(env, base, sub, host);
  return sites.map((site) => {
    const tenant = base.tenantId;
    const scope = scopeId.parse(site.scopeId);
    const attachments = () => host.attachments(site.principal, tenant, scope);
    return {
      slug: site.slug,
      name: site.name,
      scope: {
        invoke: <T,>(operation: string, input: Record<string, unknown>) => site.scope.invoke<T>(operation, input),
        upload: async (fileId: string, name: string, mime: string, body: Uint8Array) =>
          (await (await attachments()).upload({ entity: { entityType: 'file', entityId: fileId }, filename: name, contentType: mime, visibility: 'internal', body })).id,
        open: async (blobRef: string) => {
          const opened = await (await attachments()).openStream(blobRef);
          return opened && { body: opened.body.stream as unknown as ReadableStream<Uint8Array>, contentType: opened.contentType };
        },
        afterWrite: () => indexSoon(c, host, { tenantId: tenant, scopeId: scope },
          () => kickAutomation(host, { tenantId: tenant, scopeId: scope })),
      },
    };
  });
});

/**
 * The drive's own API: one hop to the space's scope, then the operation. A caller
 * who resolves to no principal never reaches a stub, so an unauthenticated request
 * is refused before any scope is touched.
 */
mountLiveReads(app, {
  live: (c) => hostFor(c.env).liveReads,
  subscriber: async (c) => {
    const principal = await principalFor(c.env, c.req.raw);
    if (!principal) return null;
    const node = await nodeFor(c.req.raw, c.env);
    return { ...node, principal };
  },
});

/**
 * `/api/mcp`, for assistants (Claude Desktop and the like), bound to no space (#418): every space
 * this login is a member of, each drive tool naming the `space` it acts in, plus the install's flows
 * (`assistant-mcp.ts`). Signed in is all this asks; each call then acts as the caller's principal in
 * the space it names, and a flow tool as the caller on the app's own flow routes.
 */
mountAssistantMcp<{ Bindings: Env }>(app, driveOperations, async (c, headers) => {
  const env = c.env;
  // Who is asking, as a login, by bearer token only (`headers` carry no cookie): a 401 here is
  // what starts the client's sign-in.
  const { base, sub } = await subjectOf(new Request(c.req.url, { headers }), env);
  const host = hostFor(env);
  const directory = identityDo(env, base);
  let executionCtx: Context['executionCtx'] | undefined;
  try { executionCtx = c.executionCtx; } catch { executionCtx = undefined; }
  const access = assistantAccess({
    listSites: () => directory.listSites(),
    resolveSiteScope: async (slug) => {
      const scope = await directory.resolveSiteScope(slug);
      return scope && scopeId.safeParse(scope).success ? scope : null;
    },
    principalIn: (scope, login) => directory.resolvePrincipal(scope, login),
    settings: (scope) => directory.readSpaceSettings(scope),
    scopeAs: (principal, scope) => host.getScope(principalId.parse(principal), base.tenantId, scopeId.parse(scope)),
    uploadsAs: async (principal, scope) => {
      const { store, read, afterWrite } = await uploadTargetFor(c, host, { tenantId: base.tenantId, scopeId: scopeId.parse(scope) }, principalId.parse(principal));
      return { store, read, afterWrite };
    },
    saveUploadLink: (link) => directory.createUploadLink(link),
    saveUploadFolderLink: (link) => directory.createUploadFolderLink(link),
    inboxAccess: (scope, login) => directory.inboxAssistantsIn(scope, login),
    inboxOf: async (login) => {
      const slug = await directory.inboxOf(login);
      // Claimed and not made yet, it is no inbox an assistant could open.
      return slug && await directory.resolveSiteScope(slug) ? { slug, access: await directory.inboxAssistants(login) } : null;
    },
  }, sub, (method, path, body) => {
    // The caller's bearer and the router's assertion, never the cookie (`bearerOnly`), as JSON.
    const forwarded = new Headers(headers);
    forwarded.delete('content-length');
    forwarded.set('content-type', 'application/json');
    const init: RequestInit = { method, headers: forwarded, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    return Promise.resolve(flowRoutes.fetch(new Request(new URL(path, c.req.url), init), env, executionCtx));
  }, new URL(c.req.url).origin);
  return { access, ids: base };
});

mountApi(app, async (c): Promise<ScopeStub> => {
  const env = c.env as Env;
  const principal = await principalFor(env, c.req.raw);
  if (!principal) throw new HTTPException(401, { message: 'unauthorized' });
  const node = await nodeFor(c.req.raw, env);
  return hostFor(env).getScope(principal, node.tenantId, node.scopeId);
}, { mcp: false });

export default app;
