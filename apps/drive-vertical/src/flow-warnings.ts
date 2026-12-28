/**
 * What to tell someone who saves a flow that copies out of a folder only the space's owners see
 * (#514): the copies may be opened by more people than the documents are. It is a warning, not a
 * refusal. The flow acts as its author, who may see those documents and may copy them by hand.
 *
 * Which documents a copy step gets is decided per document when the flow runs, so this asks
 * whether one from such a folder COULD reach it. Only a check on the folder, by path or by id, can
 * rule that out. Every other check counts as going either way, one this file does not know included, so a
 * new kind of condition gives a warning too many rather than one too few.
 */
import { triggerOf, type FlowCondition, type FlowGraph, type FlowNode } from '@canopy/scope-drive/spec/model';
import type { FlowFolder } from './flow-contract.js';
import type { FlowSite } from './flow-routes.js';

interface Restricted { id: string; path: string; people: string[] }
/** A folder, in the space with this slug. */
interface Place { space: string; path: string }
type Exits = { yes: boolean; no: boolean };
const EITHER: Exits = { yes: true, no: true };

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** How "in `path`, or directly in it only" can answer for a document somewhere at or below `folder`. */
function exitsIn(path: string, below: boolean, folder: string): Exits {
  if (below && (path === '' || within(folder, path))) return { yes: true, no: false };
  return { yes: within(path, folder), no: true };
}

/** How a check can answer for a document somewhere at or below `from`. `folders`: where those checked by id are. */
function exitsFor(condition: FlowCondition, from: Place, folders: readonly FlowFolder[]): Exits {
  if (condition.field === 'in-folder') {
    // A folder's id is in one space only: no document of another is in it.
    if (condition.space !== from.space) return { yes: false, no: true };
    const at = folders.find((f) => f.space === condition.space && f.folderId === condition.folderId);
    // Not found: it matches nothing now, but may only be out of reach just now.
    return at?.state === 'found' ? exitsIn(at.path, condition.below, from.path) : EITHER;
  }
  if (condition.field !== 'folder') return EITHER;
  const { op, path } = condition, folder = from.path;
  if (op === 'is' || op === 'under') return exitsIn(path, op === 'under', folder);
  if (op === 'matches') {
    const want = path.split('/').filter(Boolean), have = folder.split('/');
    return { yes: want.length >= have.length && have.every((level, i) => want[i] === level || want[i] === '*' || want[i]!.startsWith('{')), no: true };
  }
  return EITHER;
}

/** The copy steps a document from somewhere at or below `from` could reach. */
export function copiesFrom(graph: FlowGraph, from: Place, folders: readonly FlowFolder[]): Extract<FlowNode, { type: 'copy' }>[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const reached = new Set<string>();
  const next = [triggerOf(graph).id];
  while (next.length) {
    const id = next.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    const node = byId.get(id);
    const exits = node?.type === 'check' ? exitsFor(node.condition, from, folders) : EITHER;
    for (const edge of graph.edges) {
      if (edge.from === id && (edge.branch === 'next' || exits[edge.branch])) next.push(edge.to);
    }
  }
  return graph.nodes.filter((n): n is Extract<FlowNode, { type: 'copy' }> => n.type === 'copy' && reached.has(n.id));
}

/**
 * One warning for each folder only owners see and each place its documents' copies more people could open.
 * `folders`: where those checked by id are, and `lookAgain` asks that anew.
 */
export async function copyWarnings(graph: FlowGraph, bySlug: ReadonlyMap<string, FlowSite>, folders: readonly FlowFolder[], lookAgain: () => Promise<FlowFolder[]>): Promise<string[]> {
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
  const watched = [...new Set(triggerOf(graph).spaces)];
  const found = await Promise.all(watched.map(restrictedIn));
  // Paths read at two moments can't be compared if a folder was renamed or moved in between. One
  // still where it was after the restricted ones were read was there then; any other could be anywhere.
  const now = folders.length && found.some((f) => f.length) ? await lookAgain() : [];
  const settled = folders.filter((f) => f.state === 'found' && now.some((n) => n.space === f.space && n.folderId === f.folderId && n.state === 'found' && n.path === f.path));
  for (const slug of watched) {
    for (const from of await restrictedIn(slug)) {
      for (const step of copiesFrom(graph, { space: slug, path: from.path }, settled)) {
        const target = bySlug.get(step.space)!;
        // Categories named by path are made from the top of the space.
        const targets = [step.folderId, ...step.alsoIn, ...(step.alsoInPaths?.some((t) => t.trim()) ? ['root'] : [])];
        for (const folderId of new Set(targets)) {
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
