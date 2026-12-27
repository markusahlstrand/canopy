import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { capturesOn, checkedFolders, copyPaths, flowGraph, isAction, reach, spacesOf, walk, type FileFactsRow, type FlowDelivery, type FlowGraph } from '@canopy/scope-drive/spec/model';
import { problemFor } from '@substrat-run/vertical-host';
import { DECIDE_BATCH_LIMIT, type DecisionResult, type DecisionResults, type DeliveryDetail, type DeliveryView, type FlowFolder, type FlowList, type FlowPreview, type FlowSpace, type FlowView, type PreviewMatch } from './flow-contract.js';
import { alreadyHandled, FLOW_BACKFILL_JOB, FLOW_RUN_JOB } from './automation.js';
import { sourceAbilities } from './connector-list.js';
import { refused } from './task-routes.js';
import type { DirectoryFlow, FlowScopes, SaveFlow } from './flow-directory.js';
import { flowSaveInput, type FlowSaved } from './flow-contract.js';
import { copyWarnings } from './flow-warnings.js';

export interface FlowScope {
  invoke<T>(operation: string, input?: Record<string, unknown>): Promise<T>;
}

/** A space the caller can enter, as the caller there. */
export interface FlowSite { slug: string; name: string; scopeId: string; scope: FlowScope; manages: boolean }

/** The install's flows, as the routes reach them. */
export interface FlowStore {
  list(): Promise<{ flow: DirectoryFlow; scopes: FlowScopes }[]>;
  save(input: SaveFlow, create: boolean): Promise<DirectoryFlow | { error: 'limit' | 'not_found' }>;
  delete(id: string): Promise<void>;
}

/** What a flow route acts with: who the caller is as a login, and the spaces they can enter. */
export interface FlowAccess {
  /** The caller's login: a flow they save acts as it, in every space it touches. */
  sub: string;
  /** How people see the caller, on the flows they save. */
  author: string;
  sites(): Promise<FlowSite[]>;
  store: FlowStore;
  newId(): string;
  now(): string;
  /**
   * Start (or join) a drive job in a space, then drive due runs after the response. With
   * `drive: false` the job is only started: the caller drives the space once with `drive`.
   */
  start(scopeId: string, job: string, instance: string, payload: Record<string, unknown>, options?: { drive?: boolean }): Promise<void>;
  /**
   * Drive a space's due runs after the response, for a batch of `runs` jobs started without: until
   * they are through, rather than the one bounded pass a single start gets.
   */
  drive?(scopeId: string, runs: number): Promise<void>;
  tenantId: string;
}

const previewInput = z.object({ id: z.string().min(1).max(64).optional(), graph: flowGraph });

/** How many documents a preview reads, and how many matches it lists. */
export const PREVIEW_SCAN_LIMIT = 5_000;
export const PREVIEW_LIST_LIMIT = 50;
const PREVIEW_PAGE = 200;

const decideInput = z.object({
  space: z.string().min(1), flowId: z.string().min(1), fileId: z.string().min(1), versionId: z.string().min(1),
  decision: z.enum(['approve', 'dismiss', 'retry']),
});
type DecideInput = z.infer<typeof decideInput>;
const decideManyInput = z.object({ items: z.array(decideInput).min(1).max(DECIDE_BATCH_LIMIT) });

/** How many of a batch's decisions run at once: each is a few calls into its space. */
const DECIDE_CONCURRENCY = 5;
/** How many proposals at once read their document's folder, to say where they would go. */
const FILING_CONCURRENCY = 10;

/** Run `work` over `items`, `width` at a time, keeping their order. */
async function pool<T, R>(items: readonly T[], width: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  }));
  return out;
}

/**
 * The folders a flow's checks look for by id, as the caller sees them in the spaces they own.
 * `known` keeps the answers, for several flows that look for the same one.
 */
async function foldersIn(graph: Pick<FlowGraph, 'nodes'>, bySlug: ReadonlyMap<string, FlowSite>, known = new Map<string, Promise<FlowFolder>>()): Promise<FlowFolder[]> {
  return Promise.all(checkedFolders(graph).map((wanted) => {
    const key = `${wanted.space}\n${wanted.folderId}`;
    let pending = known.get(key);
    if (!pending) {
      const site = bySlug.get(wanted.space);
      pending = !site ? Promise.resolve({ ...wanted, state: 'missing' }) : site.scope.invoke<{ path: string }>('drive/get-folder', { folderId: wanted.folderId }).then(
        ({ path }): FlowFolder => ({ ...wanted, state: 'found', path }),
        // Gone and not theirs to see read the same. A space that did not answer says neither.
        (error: unknown): FlowFolder => ({ ...wanted, state: refused(error) ? 'missing' : 'unknown' }),
      );
      known.set(key, pending);
    }
    return pending;
  }));
}

/** What a refusal answers as one item of a batch: the status and words a single decide would have. */
function refusalOf(error: unknown): { status: number; error: string } {
  if (error instanceof HTTPException) return { status: error.status, error: error.message || 'That did not work.' };
  const { status, body } = problemFor(error);
  const said = [body.detail, body.title].find((v) => typeof v === 'string' && v);
  return { status, error: typeof said === 'string' ? said : 'That did not work.' };
}

const deliveriesQuery = z.object({
  flowId: z.string().optional(),
  state: z.enum(['proposed', 'approved', 'running', 'done', 'failed', 'dismissed', 'skipped']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const incomplete = (error: z.ZodError) => {
  const issue = error.issues[0];
  return `This flow isn't complete: ${issue?.message ?? 'check its steps'}.`;
};

/**
 * Flows, as the app edits and runs them. A flow belongs to the install; each route answers only
 * about flows whose every space the caller owns (watched or copied into), and saving a flow
 * requires owning every space it names. The flow then acts as the caller's login, which is
 * checked again in each space every time it runs.
 */
export function mountFlows<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<FlowAccess>) {
  /** The caller's spaces, and which flows they may see: those all of whose spaces they own. */
  async function seen(access: FlowAccess) {
    const sites = await access.sites();
    const managed = new Map(sites.filter((s) => s.manages).map((s) => [s.scopeId, s]));
    const visible = (await access.store.list()).filter(({ flow, scopes }) => {
      const all = [...scopes.watch, ...scopes.write];
      // A flow whose spaces are all gone is left to whoever saved it.
      return all.length ? all.every((scope) => managed.has(scope)) : flow.authorSub === access.sub;
    });
    return { sites, managed, visible };
  }

  const slugsOf = (managed: ReadonlyMap<string, FlowSite>) => new Map([...managed.values()].map((s) => [s.slug, s]));

  const view = (flow: DirectoryFlow, scopes: FlowScopes, managed: Map<string, FlowSite>, folders: FlowFolder[]): FlowView => {
    const { authorSub: _sub, ...rest } = flow;
    const spaces: FlowSpace[] = [...new Set([...scopes.watch, ...scopes.write])].flatMap((scope) => {
      const site = managed.get(scope);
      return site ? [{ slug: site.slug, name: site.name, watch: scopes.watch.includes(scope), write: scopes.write.includes(scope) }] : [];
    });
    return { ...rest, spaces, folders };
  };

  type Seen = Awaited<ReturnType<typeof seen>>;
  const flowIn = (ctx: Seen, id: string) => {
    const found = ctx.visible.find((v) => v.flow.id === id);
    if (!found) throw new HTTPException(404, { message: 'Flow not found.' });
    return { ...ctx, ...found };
  };
  const visibleFlow = async (access: FlowAccess, id: string) => flowIn(await seen(access), id);

  /**
   * Approve or dismiss a proposal, or try a failed delivery again, as `ctx` lets the caller see
   * flows. Each move names the state it expects to leave, so a delivery is decided once however
   * many times it is asked (a double click, two tabs, a batch naming it twice): the second is a 409.
   * `drive: false` starts a run without driving its space, for a batch that drives each space once.
   */
  async function decideOne(access: FlowAccess, ctx: Seen, input: DecideInput, drive = true) {
    const { space, flowId, fileId, versionId, decision } = input;
    const { scopes, managed } = flowIn(ctx, flowId);
    const site = [...managed.values()].find((s) => s.slug === space);
    if (!site || !scopes.watch.includes(site.scopeId)) throw new HTTPException(404, { message: 'There is no such delivery.' });
    const key = { flowId, fileId, versionId };
    const move = (state: string, expect: string[]) =>
      site.scope.invoke<{ changed: boolean; delivery: FlowDelivery | null; previous: string }>('drive/record-flow-delivery', { ...key, state, expect });
    const refuse = (previous: string): never => {
      throw new HTTPException(409, { message: previous === 'none' ? 'There is no such delivery.' : 'Someone already decided this one.' });
    };
    if (decision === 'dismiss') {
      const moved = await move('dismissed', ['proposed']);
      if (!moved.changed) refuse(moved.previous);
      return { site, delivery: moved.delivery ?? { ...key, state: 'dismissed' as const } };
    }
    // A retry goes past the flow's wait only when a person had already approved it there (or, for a
    // delivery from before flows were graphs, when its conditions had all held). Otherwise it walks
    // again from the start, keeping the answers and finished actions it has, and proposes at the wait.
    let approved = true;
    if (decision === 'retry') {
      const { deliveries } = await site.scope.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', { flowId, fileId, limit: 200 });
      const delivery = deliveries.find((d) => d.versionId === versionId);
      if (!delivery || delivery.state !== 'failed') return refuse(delivery?.state ?? 'none');
      const detail = delivery.detail as DeliveryDetail & { matched?: unknown };
      approved = detail.approved ?? detail.matched === true;
    }
    const from = decision === 'retry' ? 'failed' : 'proposed';
    // Not approved, it stays failed: the run claims (or proposes) from there.
    const moved = approved ? await move('approved', [from]) : null;
    if (moved && !moved.changed) refuse(moved.previous);
    try {
      const run = [site.scopeId, FLOW_RUN_JOB, `${flowId}:${fileId}:${versionId}`, { tenantId: access.tenantId, scopeId: site.scopeId, ...key, approved }] as const;
      await (drive ? access.start(...run) : access.start(...run, { drive: false }));
    } catch (error) {
      // No run is coming: put the delivery back, so it can be decided again rather than sit approved for good.
      if (approved) await move(from, ['approved']).catch(() => {});
      throw error;
    }
    return { site, delivery: moved?.delivery ?? { ...key, state: 'failed' as const } };
  }

  app.get('/api/flows', async (c) => {
    const access = await resolve(c);
    const { managed, visible } = await seen(access);
    const bySlug = slugsOf(managed);
    const known = new Map<string, Promise<FlowFolder>>();
    const list: FlowList = {
      flows: await Promise.all(visible.map(async ({ flow, scopes }) => view(flow, scopes, managed, await foldersIn(flow.graph, bySlug, known)))),
      spaces: await Promise.all([...managed.values()].map(async (s) => {
        const { source } = await s.scope.invoke<{ source: { provider: string; canUpload: boolean } | null }>('drive/get-source').catch(() => ({ source: null }));
        return { slug: s.slug, name: s.name, a3doc: sourceAbilities(source).permanent };
      })),
    };
    return c.json(list);
  });

  app.put('/api/flows', async (c) => {
    const access = await resolve(c);
    const parsed = flowSaveInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HTTPException(400, { message: incomplete(parsed.error) });
    const input = parsed.data;
    const { managed, visible } = await seen(access);
    const before = input.id ? visible.find((v) => v.flow.id === input.id) : undefined;
    if (input.id && !before) throw new HTTPException(404, { message: 'Flow not found.' });
    const bySlug = slugsOf(managed);
    const { watch, write } = spacesOf(input.graph);
    for (const slug of new Set([...watch, ...write])) {
      if (!bySlug.has(slug)) throw new HTTPException(403, { message: `Only someone who owns the space '${slug}' can use it in a flow.` });
    }
    for (const node of input.graph.nodes) {
      if (node.type !== 'copy') continue;
      const site = bySlug.get(node.space)!;
      // Categories named by path are made below the top folder when missing: the author must be able to add there.
      for (const folderId of [node.folderId, ...node.alsoIn, ...(node.alsoInPaths?.some((t) => t.trim()) ? ['root'] : [])]) {
        // The folder as the author sees it there: it exists, and they may add files to it.
        const folder = await site.scope.invoke<{ id: string; canWrite?: boolean }>('drive/get-folder', { folderId }).catch(() => null);
        if (!folder?.canWrite) throw new HTTPException(400, { message: `A folder this flow copies to is not one you can add files to in '${node.space}'.` });
      }
    }
    const folders = await foldersIn(input.graph, bySlug);
    // A folder the flow looked for already may have gone since: that must not keep it from being
    // switched off or changed. One newly named has to be there.
    const had = new Set((before ? checkedFolders(before.flow.graph) : []).map((f) => `${f.space}\n${f.folderId}`));
    for (const f of folders) {
      if (f.state === 'found' || had.has(`${f.space}\n${f.folderId}`)) continue;
      if (f.state === 'unknown') throw new HTTPException(503, { message: `Couldn’t look up a folder in '${f.space}' just now. Try again.` });
      throw new HTTPException(400, { message: `A check looks for a folder that isn’t in '${f.space}', or that you can’t see. Choose another folder.` });
    }
    const scopes: FlowScopes = { watch: watch.map((s) => bySlug.get(s)!.scopeId), write: write.map((s) => bySlug.get(s)!.scopeId) };
    // Worked out before anything is saved: failing here leaves no flow saved without its warning.
    // One saved switched off copies nothing; switching it on is a save too, and says it then.
    const warnings = input.enabled ? await copyWarnings(input.graph, bySlug, folders, () => foldersIn(input.graph, bySlug)) : [];
    const saved = await access.store.save({
      id: input.id ?? access.newId(), name: input.name, enabled: input.enabled, graph: input.graph,
      author: access.author, authorSub: access.sub, scopes, now: access.now(),
    }, !input.id);
    if ('error' in saved) {
      throw new HTTPException(saved.error === 'limit' ? 409 : 404, { message: saved.error === 'limit' ? 'This install already has as many flows as it can hold.' : 'Flow not found.' });
    }
    return c.json({ ...view(saved, scopes, managed, folders), warnings } satisfies FlowSaved);
  });

  app.delete('/api/flows/:id', async (c) => {
    const access = await resolve(c);
    const { flow, scopes, managed } = await visibleFlow(access, c.req.param('id'));
    await access.store.delete(flow.id);
    // Its history goes with it, space by space; a space that refuses keeps rows nothing shows any more.
    await Promise.all(scopes.watch.map((scope) => managed.get(scope)?.scope.invoke('drive/delete-flow', { id: flow.id }).catch(() => null)));
    return c.json({ ok: true });
  });

  /**
   * Which documents already in the watched spaces a flow (saved or not) would reach an action in,
   * by the same walk the runner takes, and how many reach each step. Model questions are not
   * asked: a document whose path hinges on one counts as maybe. Copies a flow made are left out,
   * as the runner leaves them out.
   */
  app.post('/api/flows/preview', async (c) => {
    const access = await resolve(c);
    const parsed = previewInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HTTPException(400, { message: incomplete(parsed.error) });
    const { id, graph } = parsed.data;
    const { managed } = await seen(access);
    const bySlug = slugsOf(managed);
    const watched = spacesOf(graph).watch.map((slug) => {
      const site = bySlug.get(slug);
      if (!site) throw new HTTPException(403, { message: `Only someone who owns the space '${slug}' can use it in a flow.` });
      return site;
    });
    const actions = new Set(graph.nodes.filter(isAction).map((n) => n.id));
    const counts: Record<string, number> = {}, maybes: Record<string, number> = {};
    const found: { site: FlowSite; file: FileFactsRow; needsAnswer: boolean }[] = [];
    let matched = 0, uncertain = 0, scanned = 0, truncated = false;
    for (const site of watched) {
      let after: string | null = null;
      do {
        const page: { files: FileFactsRow[]; next: string | null } = await site.scope.invoke('drive/flow-candidates', { since: null, limit: PREVIEW_PAGE, ...(after ? { after } : {}) });
        for (const file of page.files) {
          scanned++;
          if (!file.versionId || file.state !== 'live' || file.copiedByFlow) continue;
          const { sure, maybe } = reach(graph, file);
          for (const n of sure) counts[n] = (counts[n] ?? 0) + 1;
          for (const n of maybe) maybes[n] = (maybes[n] ?? 0) + 1;
          const surely = [...sure].some((n) => actions.has(n));
          if (!surely && ![...maybe].some((n) => actions.has(n))) continue;
          matched++;
          if (!surely) uncertain++;
          if (found.length < PREVIEW_LIST_LIMIT) found.push({ site, file, needsAnswer: !surely });
        }
        after = page.next;
        if (after && scanned >= PREVIEW_SCAN_LIMIT) { truncated = true; break; }
      } while (after);
      if (truncated) break;
    }
    const flow = id ? { id, graph } : null;
    const filing = filedIn(graph, bySlug);
    const matches = await Promise.all(found.map(async ({ site, file, needsAnswer }): Promise<PreviewMatch> => {
      const where = await filing(file);
      return {
        space: site.slug, fileId: file.fileId, name: file.name, folderPath: file.folderPath, category: file.category?.id ?? null, needsAnswer,
        handled: flow ? await alreadyHandled(site.scope, flow, file.fileId, file.versionId!) : false,
        ...(where.length ? { filedIn: where } : {}),
      };
    }));
    return c.json({ matches, matched, uncertain, reach: counts, maybe: maybes, scanned, truncated, folders: await foldersIn(graph, bySlug) } satisfies FlowPreview);
  });

  /** Run a flow over the documents already in each space it watches: each one it reaches an action in is proposed or acted on, once. */
  app.post('/api/flows/:id/run', async (c) => {
    const access = await resolve(c);
    const { flow, scopes } = await visibleFlow(access, c.req.param('id'));
    if (!flow.enabled) throw new HTTPException(409, { message: 'Turn the flow on before running it.' });
    for (const scope of scopes.watch) {
      await access.start(scope, FLOW_BACKFILL_JOB, flow.id, { tenantId: access.tenantId, scopeId: scope, flowId: flow.id });
    }
    return c.json({ started: true }, 202);
  });

  /** What the caller's flows did, newest first, from every space they watch. */
  app.get('/api/flow-deliveries', async (c) => {
    const access = await resolve(c);
    const query = deliveriesQuery.safeParse(c.req.query());
    if (!query.success) throw new HTTPException(400, { message: 'Ask for a flow, a state and how many.' });
    const { flowId, state, limit = 50 } = query.data;
    const { managed, visible } = await seen(access);
    const flows = visible.filter((v) => !flowId || v.flow.id === flowId);
    const names = new Map(flows.map((v) => [v.flow.id, v.flow.name]));
    const scopes = new Set(flows.flatMap((v) => v.scopes.watch));
    const lists = await Promise.all([...scopes].map(async (scope) => {
      const site = managed.get(scope);
      if (!site) return [];
      const { deliveries } = await site.scope.invoke<{ deliveries: FlowDelivery[] }>('drive/flow-deliveries', {
        ...(flowId ? { flowId } : {}), ...(state ? { state } : {}), limit,
      }).catch(() => ({ deliveries: [] as FlowDelivery[] }));
      return deliveries.filter((d) => names.has(d.flowId)).map((d): DeliveryView => ({ ...d, space: site.slug, flowName: names.get(d.flowId)! }));
    }));
    const deliveries = lists.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
    if (state !== 'proposed') return c.json({ deliveries });
    // Proposals wait for a person, who decides better seeing where the document is and where it would go.
    const bySlug = slugsOf(managed);
    const filing = new Map(flows.map((v) => [v.flow.id, filedIn(v.flow.graph, bySlug)]));
    // A document that can't be read, or a destination that can't be worked out, is listed without them.
    const placed = await pool(deliveries, FILING_CONCURRENCY, async (d): Promise<DeliveryView> => {
      try {
        const facts = await bySlug.get(d.space)!.scope.invoke<FileFactsRow>('drive/file-facts', { fileId: d.fileId });
        // A newer version arrived meanwhile: where that one would go says nothing of this one.
        if (facts.versionId !== d.versionId) return { ...d, folderPath: facts.folderPath, folderIds: facts.folderIds };
        // As the run will go on after approval: with the model's answers so far, and past the copies it already made.
        const { answers, done } = d.detail as DeliveryDetail;
        const where = await filing.get(d.flowId)!(facts, { answers, done }).catch(() => []);
        return { ...d, folderPath: facts.folderPath, folderIds: facts.folderIds, ...(where.length ? { filedIn: where } : {}) };
      } catch {
        return d;
      }
    });
    return c.json({ deliveries: placed });
  });

  /**
   * Approve or dismiss a proposal, or try a failed delivery again. Given `{ items }` (at most
   * `DECIDE_BATCH_LIMIT`), decide each by the same checks as one alone and answer `{ results }`
   * in the same order: one that is refused says why, and those decided stay decided.
   */
  app.post('/api/flow-deliveries/decide', async (c) => {
    const access = await resolve(c);
    const body: unknown = await c.req.json().catch(() => null);
    if (body && typeof body === 'object' && 'items' in body) {
      const parsed = decideManyInput.safeParse(body);
      if (!parsed.success) {
        throw new HTTPException(400, { message: `Send between 1 and ${DECIDE_BATCH_LIMIT} decisions, each naming a delivery and approve, dismiss or retry.` });
      }
      const ctx = await seen(access);
      // Each run is started in its space without driving it; the spaces are driven once each below.
      const batched = Boolean(access.drive);
      const driven = new Map<string, number>();
      const results = await pool(parsed.data.items, DECIDE_CONCURRENCY, async (item): Promise<DecisionResult> => {
        const { decision: _decision, ...key } = item;
        try {
          const { site, delivery } = await decideOne(access, ctx, item, !batched);
          if (item.decision !== 'dismiss') driven.set(site.scopeId, (driven.get(site.scopeId) ?? 0) + 1);
          return { ...key, ok: true, state: delivery.state };
        } catch (error) {
          return { ...key, ok: false, ...refusalOf(error) };
        }
      });
      if (batched) {
        await Promise.all([...driven].map(([scope, runs]) => access.drive!(scope, runs).catch((error: unknown) => {
          console.error('drive.flow.drive-failed', { error: error instanceof Error ? error.message : String(error) });
        })));
      }
      return c.json({ results } satisfies DecisionResults);
    }
    const parsed = decideInput.safeParse(body);
    if (!parsed.success) throw new HTTPException(400, { message: 'Say which delivery, and approve, dismiss or retry.' });
    const { delivery } = await decideOne(access, await seen(access), parsed.data);
    return c.json(delivery);
  });
}

/**
 * Where a flow's copies would file a document, for the copies whose folder or categories it works
 * out from the document's own folders: 'space › path' each, or why it can't tell. Only the copies
 * the document surely reaches: no model question before them, unless `answers` (a delivery's, so
 * far) settles it. Copies in `done` already happened and are not listed, though the walk still
 * passes them so what they captured reaches the steps after.
 */
function filedIn(graph: FlowGraph, bySlug: Map<string, FlowSite>) {
  const bases = new Map<string, Promise<string | null>>();
  const baseOf = (space: string, folderId: string) => {
    const key = `${space}\n${folderId}`;
    let pending = bases.get(key);
    if (!pending) {
      const site = bySlug.get(space);
      pending = site
        ? site.scope.invoke<{ path: string } | null>('drive/get-folder', { folderId }).then((f) => f?.path ?? null, () => null)
        : Promise.resolve(null);
      bases.set(key, pending);
    }
    return pending;
  };
  return async (file: FileFactsRow, so: { answers?: Record<string, boolean>; done?: Record<string, unknown> } = {}): Promise<string[]> => {
    const { path } = walk(graph, file, so.answers);
    const captures = capturesOn(graph, path, file);
    const out: string[] = [];
    for (const id of path) {
      const node = graph.nodes.find((n) => n.id === id);
      if (node?.type !== 'copy' || so.done?.[id] || (!node.subfolder?.trim() && !node.alsoInPaths?.some((t) => t.trim()))) continue;
      const space = bySlug.get(node.space)?.name ?? node.space;
      try {
        const { subfolder, alsoInPaths } = copyPaths(node, captures.get(id) ?? {});
        const base = await baseOf(node.space, node.folderId);
        // The folder it copies to is gone, or not one to read: saying the path below it would mislead.
        if (base === null) out.push(`${space} › can't tell: the folder it copies to isn't there`);
        else out.push(`${space} › ${[base, subfolder].filter(Boolean).join('/') || 'Top level'}`);
        // Categories by path start at the top of the space: they don't need that folder.
        for (const extra of alsoInPaths) out.push(`${space} › ${extra || 'Top level'}`);
      } catch (error) {
        out.push(`${space} › can't tell: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return out;
  };
}
