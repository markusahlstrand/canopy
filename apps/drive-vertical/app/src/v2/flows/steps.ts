import { isAction, type FlowBranch, type FlowCondition } from '@canopy/scope-drive/spec/model';
import type { FlowGraph, FlowNode, FlowView } from '../../api';
import { blankStep, connect, describeCondition, describeStep, disconnect, exitTo, freshId, type Names, type StepType } from '../../flow-graph-edit';

/** The way out of a step: a check has two, any other step has one. */
export type Exit = { from: string; branch: FlowBranch };
/** Steps one after another, down to where they end or go on to a step that is drawn elsewhere. */
export type Line = { steps: Step[]; end: Exit; joins?: string };
/** A step, and for a check what happens when the answer is no. When it is yes, the line goes on. */
export type Step = { node: FlowNode; no?: Line };

export const triggerIn = (graph: FlowGraph) => graph.nodes.find((n): n is Extract<FlowNode, { type: 'trigger' }> => n.type === 'trigger')!;

/** The graph as it reads from the top. Each step stands once; a second way to it says where it goes on. */
export function outline(graph: FlowGraph): Line {
  const drawn = new Set<string>();
  const from = (start: Exit): Line => {
    const steps: Step[] = [];
    let end = start;
    let joins: string | undefined;
    for (let to = exitTo(graph, end.from, end.branch); to; to = exitTo(graph, end.from, end.branch)) {
      const node = graph.nodes.find((n) => n.id === to);
      if (!node) break;
      if (drawn.has(to)) {
        joins = to;
        break;
      }
      drawn.add(to);
      steps.push({ node });
      end = { from: to, branch: node.type === 'check' ? 'yes' : 'next' };
    }
    // The main way down first, so what two ways share stands on it.
    for (const step of steps) if (step.node.type === 'check') step.no = from({ from: step.node.id, branch: 'no' });
    return { steps, end, ...(joins ? { joins } : {}) };
  };
  return from({ from: triggerIn(graph).id, branch: 'next' });
}

const leads = (graph: FlowGraph, from: string) => graph.edges.filter((e) => e.from === from).map((e) => e.to);
function reached(graph: FlowGraph, from: string): Set<string> {
  const seen = new Set([from]);
  const todo = [from];
  while (todo.length) for (const to of leads(graph, todo.pop()!)) if (!seen.has(to)) (seen.add(to), todo.push(to));
  return seen;
}
/** Without the steps nothing leads to any more. */
function pruned(graph: FlowGraph): FlowGraph {
  const there = reached(graph, triggerIn(graph).id);
  return { ...graph, nodes: graph.nodes.filter((n) => there.has(n.id)), edges: graph.edges.filter((e) => there.has(e.from) && there.has(e.to)) };
}

/** Puts a new step at a way out; what came there comes after it. */
export function insert(graph: FlowGraph, { from, branch }: Exit, type: StepType): { graph: FlowGraph; id: string } {
  const id = freshId(graph, type);
  const { position: _, ...node } = blankStep(type, id, { x: 0, y: 0 });
  const after = exitTo(graph, from, branch);
  let next = connect({ ...graph, nodes: [...graph.nodes, node] }, from, branch, id);
  if (after) next = connect(next, id, type === 'check' ? 'yes' : 'next', after);
  return { graph: next, id };
}

/** Takes a step out and closes the gap. After a check that is what followed a yes; what only a no led to goes with it. */
export function takeOut(graph: FlowGraph, id: string): FlowGraph {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === 'trigger') return graph;
  const after = node.type === 'check' ? (exitTo(graph, id, 'yes') ?? exitTo(graph, id, 'no')) : exitTo(graph, id, 'next');
  const into = graph.edges.filter((e) => e.to === id);
  let next: FlowGraph = { ...graph, nodes: graph.nodes.filter((n) => n.id !== id), edges: graph.edges.filter((e) => e.from !== id && e.to !== id) };
  if (after) for (const edge of into) next = connect(next, edge.from, edge.branch, after);
  return pruned(next);
}

/** The steps an open end can go on to: not those that lead to it, which would go round. */
export const mayJoin = (graph: FlowGraph, { from }: Exit) => graph.nodes.filter((n) => n.type !== 'trigger' && !reached(graph, n.id).has(from));
export const join = (graph: FlowGraph, { from, branch }: Exit, to: string) => connect(graph, from, branch, to);
export const endHere = (graph: FlowGraph, { from, branch }: Exit) => pruned(disconnect(graph, from, branch));

/** Copies what comes in to another space once a person has said yes: what most flows are. */
export function starter(graph: FlowGraph): FlowGraph {
  const { id } = triggerIn(graph);
  const wait = insert(graph, { from: id, branch: 'next' }, 'approval');
  return insert(wait.graph, { from: wait.id, branch: 'next' }, 'copy').graph;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A check as its question. What v1 calls a label is a tag here. */
export const asks = (condition: FlowCondition, names: Pick<Names, 'category' | 'folder' | 'missing'>) =>
  condition.field === 'label' ? (condition.value.trim() ? `Is it tagged ‘${condition.value.trim()}’?` : 'Is it tagged…?') : describeCondition(condition, names);
export function says(node: FlowNode, names: Names): string {
  if (node.type === 'label') return node.value.trim() ? `Add the tag ‘${node.value.trim()}’` : 'Add a tag…';
  return node.type === 'check' ? asks(node.condition, names) : describeStep(node, names);
}
/** A flow in a line: what starts it, what it asks, and what it does. */
export function sums(graph: FlowGraph, names: Names): string {
  const does = graph.nodes.filter(isAction).map((n) => says(n, names)).map((text) => text.charAt(0).toLowerCase() + text.slice(1));
  const checks = graph.nodes.filter((n) => n.type === 'check').length;
  const waits = graph.nodes.some((n) => n.type === 'approval');
  return (
    `${says(triggerIn(graph), names)}: ${does.length ? does.join(', ') : 'does nothing yet'}` +
    `${checks ? `, depending on ${checks === 1 ? 'a check' : `${checks} checks`}` : ''}${waits ? ', after you approve' : ''}.`
  );
}
export { capital };

/** What wants doing before a flow can be saved, in this app's words. */
const HERE: Record<string, string> = {
  'Say which label to add.': 'Say which tag to add.',
  'A flow needs at least one action: copy or label.': 'It has to copy or tag something.',
  'Connect the trigger to the first step.': 'Add a first step.',
  'This check leads nowhere: connect Yes or No.': 'Add what happens on a yes or on a no.',
  'Connect what happens once you approve.': 'Add what happens once you approve.',
};
export const worded = (message: string) => HERE[message] ?? message;

export type Draft = { id?: string; name: string; enabled: boolean; graph: FlowGraph };
export const draftOf = ({ id, name, enabled, graph }: FlowView): Draft => ({ id, name, enabled, graph });
export const copyOf = (flow: FlowView): Draft => ({ name: `${flow.name} (copy)`.slice(0, 100), enabled: flow.enabled, graph: flow.graph });

/** A list as typed: "pdf, xml". */
export const listed = (text: string, type = false) =>
  [...new Set(text.split(',').map((v) => (type ? v.trim().replace(/^\./, '').toLowerCase() : v.trim())).filter(Boolean))];
