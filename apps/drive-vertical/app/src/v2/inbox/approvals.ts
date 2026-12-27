import { walk, type FlowGraph } from '@canopy/scope-drive/spec/model';
import {
  decideDeliveries,
  flowDeliveries,
  listFlows,
  type DeliveryDetail,
  type DeliveryView,
  type FlowList,
} from '../../api';
import { DECIDE_BATCH_LIMIT } from '../../../../src/flow-contract';
import { sourceAbilities } from '../../source-abilities';
import { sourceLabel } from '../../source-notes';
import { createClient, type DriveClient } from '../api.generated';

export type Decision = 'approve' | 'dismiss';
type Source = Awaited<ReturnType<DriveClient['getSource']>>['source'];
export type Proposal = {
  destinations: Record<string, Source>;
  id: string;
  graph: FlowGraph;
  delivery: DeliveryView;
  actions: string[];
  /** The source that keeps the copy and can't delete it again. */
  keptBy?: string;
  blocked?: string;
};
export type Page = { rows: Proposal[]; errors: string[]; capped: boolean };
const limit = 200;
export const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function identity({ space, flowId, fileId, versionId }: DeliveryView) {
  return { space, flowId, fileId, versionId };
}

// The route supplies templated paths only. Resolve fixed destinations once per
// folder, including the extra ones a document is also filed in, using the destination's access.
function destinations(list: FlowList) {
  const sources = new Map<string, Promise<Source>>();
  function sourceFor(slug: string) {
    if (!sources.has(slug)) {
      const client = createClient({ headers: () => ({ 'x-site': slug }) });
      sources.set(
        slug,
        client.getSource().then(({ source }) => source),
      );
    }
    return sources.get(slug)!;
  }
  const paths = new Map<string, Promise<string>>();
  function folder(slug: string, folderId: string) {
    const key = JSON.stringify([slug, folderId]);
    if (!paths.has(key)) {
      const client = createClient({ headers: () => ({ 'x-site': slug }) });
      paths.set(
        key,
        client.getFolder({ folderId }).then((f) => {
          if (!f.canWrite) throw Error('Destination is read only');
          return f.path || 'Top level';
        }),
      );
    }
    return paths.get(key)!;
  }
  return async (delivery: DeliveryView, flow: FlowList['flows'][number]): Promise<Proposal> => {
    const row: Proposal = {
      delivery,
      destinations: {},
      graph: flow.graph,
      id: JSON.stringify(identity(delivery)),
      actions: [],
    };
    const detail = delivery.detail as DeliveryDetail;
    const unknown = 'Canopy can’t tell what this would do, so it can’t be approved here. Check the flow.';
    try {
      if (!detail?.path || !delivery.fileName || delivery.folderPath == null) throw Error(unknown);
      let dynamic = false;
      for (const id of detail.path) {
        if (detail.done?.[id]) continue;
        const node = flow.graph.nodes.find((n) => n.id === id);
        if (!node) throw Error(unknown);
        if (node.type === 'label') row.actions.push('Add label “' + node.value + '”');
        if (node.type !== 'copy') continue;
        const site = list.spaces.find((s) => s.slug === node.space);
        if (!site) throw Error(unknown);
        const source = await sourceFor(node.space);
        const external = source !== undefined && sourceAbilities(source).permanent;
        if (
          source === undefined ||
          external !== site.a3doc ||
          (external && (!source?.connectionId || !source.account || typeof source.folder !== 'string'))
        ) {
          throw Error(unknown);
        }
        row.destinations[node.space] = source;
        let target = site.name + ' (' + site.slug + ')';
        if (external) {
          row.keptBy = sourceLabel(source?.provider);
          target += ' · ' + row.keptBy + ' ' + source?.account + ' › ' + (source?.folder || 'Account root');
        }
        if (node.subfolder?.trim() || node.alsoInPaths?.some((p) => p.trim())) {
          dynamic = true;
          if (!delivery.filedIn?.some((p) => p.startsWith(site.name + ' › '))) throw Error(unknown);
          row.actions.push('Copy to ' + target);
        } else row.actions.push('Copy to ' + target + ' › ' + (await folder(node.space, node.folderId)));
        for (const extra of node.alsoIn)
          row.actions.push('Also in ' + target + ' › ' + (await folder(node.space, extra)));
      }
      if (dynamic) row.actions.push(...delivery.filedIn!);
      if (!row.actions.length || row.actions.some((p) => p.includes("› can't tell:"))) throw Error(unknown);
    } catch (error) {
      row.blocked = reason(error);
    }
    return row;
  };
}

export async function proposals(slugs: string[]): Promise<Page> {
  const list = await listFlows();
  const describe = destinations(list);
  const page: Page = { rows: [], errors: [], capped: false };
  // The aggregate endpoint caps each source before applying visibility.
  for (const flow of list.flows) {
    if (!flow.spaces.some((s) => s.watch && slugs.includes(s.slug))) continue;
    try {
      const deliveries = await flowDeliveries({ flowId: flow.id, state: 'proposed', limit });
      page.capped ||= deliveries.length >= limit;
      for (const d of deliveries) {
        if (d.flowId === flow.id && slugs.includes(d.space)) page.rows.push(await describe(d, flow));
      }
    } catch (error) {
      page.errors.push(flow.name + ' · ' + reason(error));
    }
  }
  page.rows.sort((a, b) => b.delivery.updatedAt.localeCompare(a.delivery.updatedAt));
  return page;
}

// Shared by retained sections. A late read or rapid second click must never
// resubmit a successful decision, even before fresh server data arrives.
const listeners = new Set<() => void>();
let state = { running: false, message: '', errors: [] as string[], revision: 0 };
const settled = new Set<string>();
export const outcome = () => state;
export const outstanding = (row: Proposal) => !settled.has(row.id);
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(message: string, errors: string[], running: boolean) {
  state = { running, message, errors: [...errors], revision: state.revision + (running ? 0 : 1) };
  listeners.forEach((fn) => fn());
}

// Reuse the runner's checks. A moved or reclassified document may now
// reach another copy, even when the file version itself has not changed.
async function verify({ delivery: d, graph }: Proposal) {
  const client = createClient({ headers: () => ({ 'x-site': d.space }) });
  const input = { fileId: d.fileId };
  const [{ file, canWrite }, details] = await Promise.all([client.getFile(input), client.fileDetails(input)]);
  const detail = d.detail as DeliveryDetail;
  const route = walk(
    graph,
    {
      name: file.name,
      folderId: file.folder_id,
      folderPath: d.folderPath!,
      folderIds: d.folderIds ?? [],
      labels: details.labels,
      category:
        details.category?.source === 'ai' && details.category.versionId !== d.versionId
          ? null
          : (details.category ?? null),
    },
    detail.answers,
  );
  if (
    !canWrite ||
    !details.canWrite ||
    file.state !== 'live' ||
    file.current_version_id !== d.versionId ||
    file.name !== d.fileName ||
    route.needs ||
    JSON.stringify(route.path) !== JSON.stringify(detail.path)
  ) {
    throw Error('Document changed or is no longer writable.');
  }
}

export async function decide(rows: Proposal[], decision: Decision) {
  if (state.running || new Set(rows.map((r) => r.id)).size !== rows.length || !rows.length || !rows.every(outstanding))
    return;
  const errors: string[] = [];
  let succeeded = 0;
  publish('Checking proposals…', errors, true);
  try {
    const size = Math.min(20, DECIDE_BATCH_LIMIT);
    for (let i = 0; i < rows.length; i += size) {
      const part = rows.slice(i, i + size);
      publish('Deciding ' + i + ' of ' + rows.length + '…', errors, true);
      const batch: Proposal[] = [];
      if (decision === 'approve') {
        for (let j = 0; j < part.length; j += 4) {
          const group = part.slice(j, j + 4);
          const checked = await Promise.allSettled(group.map(verify));
          checked.forEach((result, index) => {
            const row = group[index]!;
            if (result.status === 'fulfilled') batch.push(row);
            else errors.push(row.delivery.space + ' · ' + row.delivery.fileName + ' · ' + reason(result.reason));
          });
        }
      } else batch.push(...part);
      if (!batch.length) continue;
      // Earlier batches may have taken minutes. Compare the current graph,
      // folder paths and external bindings with exactly what was confirmed.
      const fresh = await proposals([...new Set(batch.map((r) => r.delivery.space))]);
      const current = new Map(fresh.rows.map((r) => [r.id, r]));
      if (
        batch.some(
          (row) =>
            JSON.stringify(row) !== JSON.stringify(current.get(row.id)) || (decision === 'approve' && row.blocked),
        )
      ) {
        throw Error('A proposal changed or could not be verified. Review the list again.');
      }
      const results = await decideDeliveries(batch.map((r) => ({ ...identity(r.delivery), decision })));
      batch.forEach((row, j) => {
        const result = results[j];
        if (result?.ok) {
          settled.add(row.id);
          succeeded++;
        } else errors.push(row.delivery.space + ' · ' + row.delivery.fileName + ' · ' + (result?.error ?? 'No result'));
      });
    }
  } catch (error) {
    errors.push(reason(error) + ' Check the refreshed list before trying again.');
  } finally {
    publish(
      (decision === 'approve' ? 'Approved ' : 'Dismissed ') + succeeded + ' of ' + rows.length + '.',
      errors,
      false,
    );
  }
}
