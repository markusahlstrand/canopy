import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, Copy, Filter, Hourglass, Play, Plus, Tag, type LucideIcon } from 'lucide-react';
import { deleteFlow, listFlows, runFlow, saveFlow, type FlowGraph, type FlowList, type FlowNode, type FlowPreview, type FlowView } from '../../api';
import { savedWarnings } from '../../../../src/flow-contract';
import { allProblems, behaviourKey, copiesWithoutApproval, type StepType } from '../../flow-graph-edit';
import { holdReload } from '../../updated';
import { Menu } from '../menu';
import { navigate } from '../route';
import { Confirm, SectionLink } from '../ui';
import { useLeaveWarning } from '../unsaved';
import { Fields } from './fields';
import { Matches, useMatches } from './matches';
import { keepsForGood } from './model';
import { useNames } from './names';
import { endHere, insert, join, mayJoin, outline, says, starter, takeOut, triggerIn, worded, type Draft, type Exit, type Line } from './steps';
import './edit.css';

/** What has been changed and not saved, for as long as the page is open: leaving the editor keeps it. */
export const unsaved = new Map<string, { draft: Draft; from: Draft; updatedAt?: string }>();
/** A new flow is kept under this. */
export const NEW = 'new';

const ICON: Record<FlowNode['type'], LucideIcon> = { trigger: Play, check: Filter, approval: Hourglass, copy: Copy, label: Tag };
const ADD: { type: StepType; label: string }[] = [
  { type: 'check', label: 'Check something' },
  { type: 'approval', label: 'Wait for approval' },
  { type: 'copy', label: 'Copy to a space' },
  { type: 'label', label: 'Add a tag' },
];

type Shared = {
  graph: FlowGraph;
  names: ReturnType<typeof useNames>;
  owned: FlowList['spaces'];
  problems: ReadonlyMap<string, string[]>;
  result?: FlowPreview;
  open: string | null;
  busy: boolean;
  show: (id: string | null) => void;
  /** `opens`: the step that was just added. */
  set: (graph: FlowGraph, opens?: string) => void;
  remove: (id: string) => void;
};

/** `wide`: at an open end, in words. After a no it is quieter, as most end there. */
function AddStep({ at, wide, ...s }: Shared & { at: Exit; wide?: boolean }) {
  const others = wide ? mayJoin(s.graph, at) : [];
  return (
    <Menu
      size="small"
      appearance={wide && at.branch !== 'no' ? 'outlined' : 'plain'}
      placement="bottom-start"
      about="Add a step"
      items={[
        ...ADD.map(({ type, label }) => {
          const Icon = ICON[type];
          return { value: type, label, icon: <Icon size={16} aria-hidden /> };
        }),
        ...others.map((node, i) => ({ value: 'to ' + node.id, label: `Go on to “${says(node, s.names)}”`, icon: <ArrowRight size={16} aria-hidden />, divided: i === 0 })),
      ]}
      onSelect={(value) => {
        if (s.busy) return;
        if (value.startsWith('to ')) return s.set(join(s.graph, at, value.slice(3)));
        const next = insert(s.graph, at, value as StepType);
        s.set(next.graph, next.id);
      }}
    >
      <Plus size={16} aria-hidden />
      {wide ? <span className="add-words">Add a step</span> : <span className="wa-visually-hidden">Add a step here</span>}
    </Menu>
  );
}

function StepCard({ node, ...s }: Shared & { node: FlowNode }) {
  const Icon = ICON[node.type];
  const open = s.open === node.id;
  const problems = s.problems.get(node.id) ?? [];
  const sure = s.result?.reach[node.id] ?? 0;
  const maybe = s.result?.maybe[node.id] ?? 0;
  const id = 'step-' + node.id;
  return (
    <div className="step" data-step={node.id} data-open={open || undefined} data-wrong={problems.length ? true : undefined}>
      <button type="button" className="step-head" aria-expanded={open} aria-controls={id} onClick={() => s.show(open ? null : node.id)}>
        <span className="step-icon" data-kind={node.type}>
          <Icon size={18} aria-hidden />
        </span>
        <span className="grow">
          <span className="step-says">{says(node, s.names)}</span>
          {!open && problems.map((p) => <span key={p} className="problem">{worded(p)}</span>)}
        </span>
        {s.result && (
          <span className="step-count" title={maybe ? `${maybe} more, if the model says so` : undefined}>
            {sure}
            {maybe > 0 && `–${sure + maybe}`}
            <span className="wa-visually-hidden"> documents get here</span>
          </span>
        )}
        <ChevronDown className="step-open" size={18} aria-hidden />
      </button>
      {open && (
        <div className="step-fields" id={id}>
          <Fields node={node} graph={s.graph} names={s.names} owned={s.owned} disabled={s.busy} onChange={(next) => s.set({ ...s.graph, nodes: s.graph.nodes.map((n) => (n.id === node.id ? next : n)) })} />
          {problems.map((p) => <p key={p} className="problem">{worded(p)}</p>)}
          <div className="step-end">
            {node.type !== 'trigger' && (
              <wa-button size="small" variant="danger" appearance="plain" disabled={s.busy} onClick={() => s.remove(node.id)}>
                Remove step
              </wa-button>
            )}
            <wa-button size="small" appearance="outlined" onClick={() => s.show(null)}>
              Done
            </wa-button>
          </div>
        </div>
      )}
    </div>
  );
}

function StepLine({ line, start, ...s }: Shared & { line: Line; start: Exit }) {
  const goesOn = line.joins ? s.graph.nodes.find((n) => n.id === line.joins) : undefined;
  return (
    <ol className="step-line">
      {line.steps.map(({ node, no }, i) => {
        const before = line.steps[i - 1]?.node;
        const at: Exit = before ? { from: before.id, branch: before.type === 'check' ? 'yes' : 'next' } : start;
        return (
          <li key={node.id}>
            <div className="step-between">
              {at.branch === 'yes' && <span className="answer">If yes</span>}
              <AddStep {...s} at={at} />
            </div>
            <StepCard {...s} node={node} />
            {no && (
              <div className="step-no" role="group" aria-label={`If no: ${says(node, s.names)}`}>
                <span className="answer">If no</span>
                <StepLine {...s} line={no} start={{ from: node.id, branch: 'no' }} />
              </div>
            )}
          </li>
        );
      })}
      <li className="step-stop">
        {line.end.branch === 'yes' && <span className="answer">If yes</span>}
        {goesOn ? (
          <>
            <button type="button" className="step-link" onClick={() => s.show(goesOn.id)}>
              Goes on to “{says(goesOn, s.names)}”
            </button>
            <wa-button size="small" appearance="plain" disabled={s.busy} onClick={() => s.set(endHere(s.graph, line.end))}>
              End here instead
            </wa-button>
          </>
        ) : (
          <>
            {line.end.branch !== 'next' && <span className="muted">Nothing more happens</span>}
            <AddStep {...s} at={line.end} wide />
          </>
        )}
      </li>
    </ol>
  );
}

const reason = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Could not reach Canopy. Try again.');

type Props = { id: string; start: Draft; saved?: FlowView; list: FlowList; spaceName: (slug: string) => string; onDone: (said: string) => void };
/** One flow, read and changed from the top down: what starts it, and each step after that. */
export function FlowEditor({ id, start, saved, list, spaceName, onDone }: Props) {
  const [{ draft, from, updatedAt }, keep] = useState(() => unsaved.get(id) ?? { draft: start, from: start, updatedAt: saved?.updatedAt });
  const { graph } = draft;
  const [open, show] = useState<string | null>(null);
  const [added, setAdded] = useState<string>();
  const [taken, setTaken] = useState<{ graph: FlowGraph; count: number }>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [asking, ask] = useState<'discard' | 'delete'>();
  const steps = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(from);
  useLeaveWarning(dirty);
  useEffect(() => {
    if (dirty) unsaved.set(id, { draft, from, updatedAt });
    else unsaved.delete(id);
  }, [id, dirty, draft, from, updatedAt]);
  const change = (patch: Partial<Draft>) => {
    fail('');
    keep((was) => ({ ...was, draft: { ...was.draft, ...patch } }));
  };
  // The step that was just added has the keyboard, and is in view with what it wants filled in.
  useEffect(() => {
    if (!added) return;
    setAdded(undefined);
    const card = steps.current?.querySelector(`[data-step="${CSS.escape(added)}"]`);
    card?.querySelector<HTMLElement>('.step-head')?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [added]);

  const names = useNames(useMemo(() => [graph], [graph]), spaceName);
  const problems = useMemo(() => allProblems(graph), [graph]);
  const byStep = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const { node, message } of problems) if (node) by.set(node, [...(by.get(node) ?? []), message]);
    return by;
  }, [problems]);
  const general = problems.filter((p) => !p.node);
  const whole = !problems.length;
  const key = behaviourKey(graph);
  const { result, error: unread, again } = useMatches(draft, key, whole);
  // A yes to act on what is there is to what was shown, and no longer holds when the flow does something else.
  const [already, setAlready] = useState<string>();
  const trigger = triggerIn(graph);
  const firstRun = !draft.id && trigger.on === 'schedule';
  const mayRun = draft.enabled && !firstRun;
  const line = useMemo(() => outline(graph), [graph]);
  const missing = problems.length + (draft.name.trim() ? 0 : 1);

  const shared: Shared = {
    graph, names, owned: list.spaces, problems: byStep, result, open, busy, show,
    set: (next, opens) => {
      change({ graph: next });
      setTaken(undefined);
      if (opens) {
        show(opens);
        setAdded(opens);
      }
    },
    remove: (step) => {
      const next = takeOut(graph, step);
      change({ graph: next });
      setTaken({ graph, count: graph.nodes.length - next.nodes.length });
      show(null);
    },
  };

  async function work(task: () => Promise<string>) {
    setBusy(true);
    fail('');
    const letGo = holdReload();
    try {
      const said = await task();
      unsaved.delete(id);
      onDone(said);
    } catch (e) {
      fail(reason(e));
      setBusy(false);
    } finally {
      letGo();
    }
  }
  const save = () =>
    work(async () => {
      if (draft.id) {
        // Someone else may have saved it since this was opened.
        const now = (await listFlows()).flows.find((f) => f.id === draft.id);
        if (now?.updatedAt !== updatedAt) {
          keep((was) => ({ ...was, updatedAt: now?.updatedAt, draft: now ? was.draft : { ...was.draft, id: undefined } }));
          throw new Error(now ? 'This flow was changed somewhere else meanwhile. Nothing was saved. Save again to replace that, or cancel to see it.' : 'This flow was deleted meanwhile. Save again to make it anew.');
        }
      }
      const name = draft.name.trim();
      const run = mayRun && already === key && !!result?.matched;
      const kept = await saveFlow({ ...draft, name });
      // Should the run not start, saving again changes this flow and does not make another.
      keep((was) => ({ ...was, updatedAt: kept.updatedAt, draft: { ...was.draft, id: kept.id } }));
      const care = savedWarnings(kept);
      if (run) {
        try {
          await runFlow(kept.id);
        } catch (e) {
          // It is saved all the same, so what to be careful with is said beside why the run did not start.
          throw new Error([reason(e), care].filter(Boolean).join(' '), { cause: e });
        }
      }
      return [run ? `${name} is saved, and is looking at the documents already there.` : `${name} is saved.`, care].filter(Boolean).join(' ');
    });

  return (
    <form
      className="flow-editor"
      aria-label={draft.id ? 'Edit flow' : 'New flow'}
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !missing) void save();
      }}
      // Enter in a field is no yes to the whole flow.
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLElement).matches('input') && e.preventDefault()}
    >
      <p className="back">
        <SectionLink href="/flows">
          <ArrowLeft size={16} aria-hidden /> All flows
        </SectionLink>
      </p>
      <div className="flow-top">
        <label className="flow-title">
          Name
          <input type="text" value={draft.name} maxLength={100} placeholder="Invoices to the accountant" disabled={busy} autoFocus={!draft.id && !draft.name} onChange={(e) => change({ name: e.target.value })} />
        </label>
        <wa-switch checked={draft.enabled} disabled={busy} onChange={(e: Event) => change({ enabled: (e.currentTarget as HTMLInputElement).checked })}>
          {draft.enabled ? 'On' : 'Off'}
        </wa-switch>
      </div>
      <div className="flow-columns">
        <div className="flow-steps" ref={steps}>
          <StepCard {...shared} node={trigger} />
          <StepLine {...shared} line={line} start={{ from: trigger.id, branch: 'next' }} />
          {graph.nodes.length === 1 && (
            <p>
              <wa-button size="small" appearance="plain" disabled={busy} onClick={() => shared.set(starter(graph))}>
                Or start with: copy to another space, once I approve
              </wa-button>
            </p>
          )}
          {taken && (
            <p role="status" className="taken">
              {taken.count === 1 ? 'Step removed.' : `${taken.count} steps removed: the others only followed from it.`}{' '}
              <button type="button" className="step-link" onClick={() => shared.set(taken.graph)}>
                Undo
              </button>
            </p>
          )}
        </div>
        <aside>
          <Matches
            result={result}
            error={unread}
            whole={whole}
            again={again}
            spaceName={spaceName}
            several={trigger.spaces.length > 1}
            note={firstRun ? 'Its first run takes all of these.' : undefined}
            already={mayRun ? already === key : undefined}
            onAlready={(on) => setAlready(on ? key : undefined)}
          />
          {copiesWithoutApproval(graph, keepsForGood(list.spaces)) && (
            <p className="flow-care">This copies without asking you to where nothing can be deleted afterwards.</p>
          )}
          <label className="tick">
            <input type="checkbox" checked={graph.versions === 'every'} disabled={busy} onChange={(e) => change({ graph: { ...graph, versions: e.target.checked ? 'every' : 'first' } })} />
            <span>
              Act again on a new version
              <small>Otherwise a document is acted on once.</small>
            </span>
          </label>
          {draft.id && (
            <wa-button size="small" variant="danger" appearance="plain" disabled={busy} onClick={() => ask('delete')}>
              Delete flow…
            </wa-button>
          )}
        </aside>
      </div>
      <div className="flow-save">
        <div className="grow">
          {error ? (
            <p role="alert" className="problem">{error}</p>
          ) : missing ? (
            <p className="muted">
              {draft.name.trim() ? '' : 'Give it a name. '}
              {general.map((p) => worded(p.message)).join(' ')}
              {byStep.size > 0 && ` ${byStep.size === 1 ? 'One step wants' : `${byStep.size} steps want`} something more.`}
            </p>
          ) : dirty ? (
            <p className="muted">Not saved yet</p>
          ) : (
            draft.id && <p className="muted"><Check size={15} aria-hidden /> Saved</p>
          )}
        </div>
        <wa-button disabled={busy} onClick={() => (dirty ? ask('discard') : navigate('/flows'))}>
          Cancel
        </wa-button>
        <wa-button variant="brand" type="submit" disabled={busy || missing > 0 || (!dirty && !!draft.id && already !== key)}>
          {busy ? 'Saving…' : 'Save'}
        </wa-button>
      </div>
      {asking === 'discard' && (
        <Confirm
          title="Discard your changes?"
          confirm="Discard"
          onClose={() => ask(undefined)}
          onConfirm={() => {
            unsaved.delete(id);
            keep((was) => ({ ...was, draft: was.from }));
            navigate('/flows');
          }}
        >
          <p>{draft.id ? 'The flow goes on as it was saved.' : 'This flow has not been saved.'}</p>
        </Confirm>
      )}
      {asking === 'delete' && (
        <Confirm
          title={`Delete ${from.name}?`}
          confirm={busy ? 'Deleting…' : 'Delete'}
          disabled={busy}
          onClose={() => !busy && ask(undefined)}
          onConfirm={() =>
            void work(async () => {
              await deleteFlow(draft.id!);
              return `${from.name} is deleted.`;
            }).finally(() => ask(undefined))
          }
        >
          <p>It stops acting, and what waits for your approval from it goes away. Copies and tags it has made stay.</p>
        </Confirm>
      )}
    </form>
  );
}
