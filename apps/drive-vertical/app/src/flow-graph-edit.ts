/**
 * Editing a flow's graph, as pure functions: what the canvas, the palette and the inspector do to
 * it, kept out of React so tests can drive them without dragging anything.
 *
 * The graph is the one source of truth; React Flow's nodes and edges are drawn from it.
 */
import { graphProblems, type FlowBranch, type FlowCondition, type FlowEdge, type FlowGraph, type FlowNode, type GraphProblem } from '@canopy/scope-drive/spec/model';
import type { SpaceCategory } from '../../src/space-settings';

export type StepType = 'check' | 'approval' | 'copy' | 'label';
type XY = { x: number; y: number };

/** A new flow: just the trigger, watching the given spaces. */
export const newGraph = (spaces: string[] = []): FlowGraph => ({
  nodes: [{ id: 'trigger', type: 'trigger', on: 'arrived', spaces, position: { x: 0, y: 0 } }],
  edges: [],
  versions: 'first',
});

/** The exits a step has: Yes and No for a check, one `next` for everything else. */
export const exitsOf = (node: FlowNode): FlowBranch[] => (node.type === 'check' ? ['yes', 'no'] : ['next']);

export const exitTo = (graph: FlowGraph, from: string, branch: FlowBranch) =>
  graph.edges.find((e) => e.from === from && e.branch === branch)?.to;

export function freshId(graph: FlowGraph, type: StepType): string {
  const taken = new Set(graph.nodes.map((n) => n.id));
  for (let i = 1; ; i++) if (!taken.has(`${type}-${i}`)) return `${type}-${i}`;
}

/** `spaces`: those the flow watches, for a check that looks in one of them. */
export function blankCondition(field: FlowCondition['field'], categories: readonly SpaceCategory[] = [], spaces: readonly string[] = []): FlowCondition {
  switch (field) {
    case 'in-folder': return { field, space: spaces[0] ?? '', folderId: '', below: true };
    case 'folder': return { field, op: 'under', path: '' };
    case 'name': return { field, op: 'contains', value: '' };
    case 'extension': return { field, values: ['pdf'] };
    case 'category': return { field, values: categories[0] ? [categories[0].id] : [], minConfidence: 0.7 };
    case 'label': return { field, value: '' };
    case 'ask': return { field, question: '' };
  }
}

export function blankStep(type: StepType, id: string, position: XY): FlowNode {
  switch (type) {
    case 'check': return { id, type, position, condition: blankCondition('extension') };
    case 'approval': return { id, type, position };
    case 'copy': return { id, type, position, space: '', folderId: '', alsoIn: [] };
    case 'label': return { id, type, position, value: '' };
  }
}

/**
 * Join an exit to a step. An exit leads to one step, so this replaces whatever it led to.
 * Refuses what can never be right: into the trigger, onto itself, or an exit the step lacks.
 */
export function connect(graph: FlowGraph, from: string, branch: FlowBranch, to: string): FlowGraph {
  const source = graph.nodes.find((n) => n.id === from), target = graph.nodes.find((n) => n.id === to);
  if (!source || !target || from === to || target.type === 'trigger' || !exitsOf(source).includes(branch)) return graph;
  const edges = graph.edges.filter((e) => !(e.from === from && e.branch === branch));
  return { ...graph, edges: [...edges, { from, to, branch }] };
}

export const disconnect = (graph: FlowGraph, from: string, branch: FlowBranch): FlowGraph =>
  ({ ...graph, edges: graph.edges.filter((e) => !(e.from === from && e.branch === branch)) });

/** The graph as it acts: where steps sit on the canvas doesn't change what a preview would show. */
export const behaviourKey = (graph: FlowGraph) =>
  JSON.stringify([graph.nodes.map(({ position: _p, ...rest }) => rest), graph.edges, graph.versions]);

/**
 * What a step still needs filled in before it can be saved. `graphProblems` checks the shape of
 * the graph; this checks the fields the server's schema would refuse.
 */
export function stepProblems(graph: FlowGraph): GraphProblem[] {
  const problems: GraphProblem[] = [];
  for (const n of graph.nodes) {
    const add = (message: string) => problems.push({ message, node: n.id });
    switch (n.type) {
      case 'trigger': if (!n.spaces.length) add('Choose at least one space to watch.'); break;
      case 'copy': if (!n.space) add('Choose a space to copy to.'); else if (!n.folderId) add('Choose a folder to copy to.'); break;
      case 'label': if (!n.value.trim()) add('Say which label to add.'); break;
      case 'check': {
        const c = n.condition;
        if ((c.field === 'name' || c.field === 'label') && !c.value.trim()) add('Fill in what to look for.');
        if (c.field === 'in-folder' && !(c.space && c.folderId)) add('Choose the folder to look for.');
        if (c.field === 'ask' && c.question.trim().length < 3) add('Write the question for the AI.');
        if ((c.field === 'category' || c.field === 'extension') && !c.values.length) add(c.field === 'category' ? 'Choose at least one category.' : 'Name at least one file type.');
        break;
      }
    }
  }
  return problems;
}

/** Everything that stops a graph from being saved, shape first. */
export const allProblems = (graph: FlowGraph): GraphProblem[] => [...graphProblems(graph), ...stepProblems(graph)];

/** Whether a copy into one of these spaces (a3doc's, which can't delete) can happen without a wait for approval on the way. */
export function copiesWithoutApproval(graph: FlowGraph, into: ReadonlySet<string>): boolean {
  const trigger = graph.nodes.find((n) => n.type === 'trigger');
  if (!trigger) return false;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const go = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const node = byId.get(id);
    if (!node || node.type === 'approval') return false;
    if (node.type === 'copy' && into.has(node.space)) return true;
    return graph.edges.filter((e) => e.from === id).some((e) => go(e.to));
  };
  return go(trigger.id);
}

export interface Names {
  space: (slug: string) => string;
  category: (id: string) => string;
  /** A folder's path in a space, when known. */
  folder: (space: string, folderId: string) => string | undefined;
  /** Whether a folder a check looks for is known to be gone, or not this person's to see. */
  missing?: (space: string, folderId: string) => boolean;
}

/** What an editor says beside a check whose folder is gone or can't be seen. */
export const FOLDER_MISSING = 'This folder is gone, or you can’t see it. The flow checks with the access of whoever saved it last: if they can’t see it either, or once you save, no document counts as in it and each one leaves by No. Choose another folder.';

/** What the list says of a flow whose check looks for a folder that is gone or can't be seen; null when all are there. */
export function missingFolders(flow: { folders?: readonly { state: string }[] }): string | null {
  const n = flow.folders?.filter((f) => f.state === 'missing').length ?? 0;
  if (!n) return null;
  return n === 1
    ? 'A folder this flow looks for is gone, or you can’t see it. If it is gone, no document counts as in it. The flow checks with the access of whoever saved it last.'
    : `${n} folders this flow looks for are gone, or you can’t see them. No document counts as in one that is gone. The flow checks with the access of whoever saved it last.`;
}

const quoted = (text: string) => `‘${text}’`;
const list = (items: string[], joiner = ' or ') =>
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')}${joiner}${items[items.length - 1]}`;

/** A check as the question it asks of a document. */
export function describeCondition(c: FlowCondition, names: Pick<Names, 'category' | 'folder' | 'missing'>): string {
  switch (c.field) {
    case 'in-folder': {
      if (!c.folderId) return 'Is it in the folder…?';
      if (names.missing?.(c.space, c.folderId)) return 'Is it in a folder that is gone, or that you can’t see?';
      const where = names.folder(c.space, c.folderId) ?? 'the chosen folder';
      return c.below ? `Is it in ${where}, or a folder in it?` : `Is it directly in ${where}?`;
    }
    case 'folder':
      if (c.op === 'matches') return `Is its folder like ${c.path || 'the top level'}?`;
      return c.op === 'is' ? `Is it in ${c.path || 'the top level'}?` : c.path ? `Is it in ${c.path}, or a folder in it?` : 'Is it anywhere in the space?';
    case 'name': return c.value.trim() ? (c.op === 'contains' ? `Does its name contain ${quoted(c.value)}?` : `Does its name match ${quoted(c.value)}?`) : 'Does its name…?';
    case 'extension': return c.values.length ? `Is it a ${list(c.values.map((v) => v.replace(/^\./, '').toUpperCase()))}?` : 'Is it a… file?';
    case 'category': return c.values.length ? `Is it a ${list(c.values.map(names.category))}?` : 'Is it in a category…?';
    case 'label': return c.value.trim() ? `Is it labelled ${quoted(c.value)}?` : 'Is it labelled…?';
    case 'ask': return c.question.trim() ? `Ask AI: ${c.question.trim()}` : 'Ask AI…';
  }
}

const EVERY: Record<string, string> = { hour: 'Every hour', day: 'Every day', week: 'Every week', month: 'Every month' };

/** A step in plain words: what the canvas card says. */
export function describeStep(node: FlowNode, names: Names): string {
  switch (node.type) {
    case 'trigger': {
      const where = node.spaces.length ? list(node.spaces.map(names.space), ', ') : 'no space yet';
      if (node.on === 'arrived') return `When a document arrives in ${where}`;
      if (node.on === 'classified') return `When a document in ${where} gets a category`;
      return `${EVERY[node.every ?? ''] ?? 'On a schedule'}, for what arrived in ${where}`;
    }
    case 'check': return describeCondition(node.condition, names);
    case 'approval': return 'Wait for your approval';
    case 'copy': {
      if (!node.space) return 'Copy to…';
      const folder = node.folderId ? names.folder(node.space, node.folderId) : undefined;
      const sub = node.subfolder?.trim();
      const where = folder && sub ? `${folder}/${sub}` : sub || folder;
      return `Copy to ${names.space(node.space)}${where ? ` › ${where}` : folder === '' ? ' › Top level' : ''}`;
    }
    case 'label': return node.value.trim() ? `Add label ${quoted(node.value.trim())}` : 'Add a label…';
  }
}

export type { FlowEdge, FlowGraph, FlowNode };
