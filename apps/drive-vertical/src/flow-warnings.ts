/**
 * What to tell someone who saves a flow that copies out of a folder only the space's owners see
 * (#514): the copies may be opened by more people than the documents are. It is a warning, not a
 * refusal. The flow acts as its author, who may see those documents and may copy them by hand.
 *
 * Which documents a copy step gets is decided per document when the flow runs, so this asks
 * whether one from such a folder COULD reach it. Only a check on the folder's path can rule that
 * out. Every other check counts as going either way, one this file does not know included, so a
 * new kind of condition gives a warning too many rather than one too few.
 */
import { triggerOf, type FlowGraph, type FlowNode } from '@canopy/scope-drive/spec/model';
import type { FlowSite } from './flow-routes.js';

interface Restricted { id: string; path: string; people: string[] }
type Exits = { yes: boolean; no: boolean };
const EITHER: Exits = { yes: true, no: true };

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** How a check can answer for a document somewhere at or below `folder`. */
function exitsFor(condition: { field: string; op?: string; path?: string }, folder: string): Exits {
  const { field, op, path } = condition;
  if (field !== 'folder' || path === undefined) return EITHER;
  if (op === 'is') return { yes: within(path, folder), no: true };
  if (op === 'under') {
    if (path === '' || within(folder, path)) return { yes: true, no: false };
    return { yes: within(path, folder), no: true };
  }
  if (op === 'matches') {
    const want = path.split('/').filter(Boolean), have = folder.split('/');
    return { yes: want.length >= have.length && have.every((level, i) => want[i] === level || want[i] === '*' || want[i]!.startsWith('{')), no: true };
  }
  return EITHER;
}

/** The copy steps a document from somewhere at or below `folder` could reach. */
export function copiesFrom(graph: FlowGraph, folder: string): Extract<FlowNode, { type: 'copy' }>[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const reached = new Set<string>();
  const next = [triggerOf(graph).id];
  while (next.length) {
    const id = next.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    const node = byId.get(id);
    const exits = node?.type === 'check' ? exitsFor(node.condition, folder) : EITHER;
    for (const edge of graph.edges) {
      if (edge.from === id && (edge.branch === 'next' || exits[edge.branch])) next.push(edge.to);
    }
  }
  return graph.nodes.filter((n): n is Extract<FlowNode, { type: 'copy' }> => n.type === 'copy' && reached.has(n.id));
}

/** One warning for each folder only owners see and each place its documents' copies more people could open. */
export async function copyWarnings(graph: FlowGraph, bySlug: ReadonlyMap<string, FlowSite>): Promise<string[]> {
  const asked = new Map<string, Promise<Restricted[]>>();
  const restrictedIn = (slug: string) => {
    let folders = asked.get(slug);
    if (!folders) {
      folders = bySlug.get(slug)!.scope.invoke<{ folders: Restricted[] }>('drive/restricted-folders', {}).then((r) => r.folders);
      asked.set(slug, folders);
    }
    return folders;
  };
  const warnings = new Set<string>();
  for (const slug of new Set(triggerOf(graph).spaces)) {
    for (const from of await restrictedIn(slug)) {
      for (const step of copiesFrom(graph, from.path)) {
        const target = bySlug.get(step.space)!;
        // Categories named by path are made from the top of the space.
        const folders = [step.folderId, ...step.alsoIn, ...(step.alsoInPaths?.some((t) => t.trim()) ? ['root'] : [])];
        for (const folderId of new Set(folders)) {
          const { path } = await target.scope.invoke<{ path: string }>('drive/get-folder', { folderId });
          const into = (await restrictedIn(step.space)).find((r) => within(path, r.path));
          if (into && step.space === slug && into.people.every((p) => from.people.includes(p))) continue;
          const place = path ? `“${path}” in ${target.name}` : `the top level of ${target.name}`;
          warnings.add(`Only owners see “${from.path}” in ${bySlug.get(slug)!.name}, but this flow can copy documents from it to ${place}, where ${into ? 'other people' : `everyone in ${target.name}`} can open the copies.`);
        }
      }
    }
  }
  return [...warnings];
}
