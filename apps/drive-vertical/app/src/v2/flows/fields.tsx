import { useContext, useEffect, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { capturedBefore, MAX_ALSO_IN, type FlowCondition } from '@canopy/scope-drive/spec/model';
import type { FlowGraph, FlowList, FlowNode } from '../../api';
import { blankCondition, FOLDER_MISSING } from '../../flow-graph-edit';
import { AllSpaces, type Space } from '../data';
import { spaceHref } from '../settings/spaces';
import { SectionLink } from '../ui';
import { FolderPick } from './folder-pick';
import { keepsForGood } from './model';
import type { useNames } from './names';
import { listed, triggerIn } from './steps';

type Of<T extends FlowNode['type']> = Extract<FlowNode, { type: T }>;
type Known = ReturnType<typeof useNames>;
type Props = { node: FlowNode; graph: FlowGraph; names: Known; owned: FlowList['spaces']; disabled: boolean; onChange: (node: FlowNode) => void };

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="step-field">
      {label}
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
const useSpace = (slug: string | undefined): Space | undefined => useContext(AllSpaces).find((s) => s.site.slug === slug);

/** What can be set on one step. */
export function Fields({ node, ...rest }: Props) {
  switch (node.type) {
    case 'trigger':
      return <Trigger node={node} {...rest} />;
    case 'check':
      return <Check node={node} {...rest} />;
    case 'approval':
      return <p className="muted">Each document that gets here waits in Inbox until you approve or dismiss it.</p>;
    case 'copy':
      return <Copy node={node} {...rest} />;
    case 'label':
      return (
        <Field label="Tag">
          <input type="text" value={node.value} maxLength={100} disabled={rest.disabled} onChange={(e) => rest.onChange({ ...node, value: e.target.value })} />
        </Field>
      );
  }
}

const WHEN: Record<Of<'trigger'>['on'], string> = {
  arrived: 'A document arrives',
  classified: 'A document gets a category',
  schedule: 'On a schedule, for what has arrived since',
};
const EVERY = { hour: 'Every hour', day: 'Every day', week: 'Every week', month: 'Every month' } as const;

function Trigger({ node, owned, names, disabled, onChange }: Omit<Props, 'node'> & { node: Of<'trigger'> }) {
  // One it watches that this person does not own stays, so it can be taken off.
  const shown = [...owned, ...node.spaces.filter((slug) => !owned.some((s) => s.slug === slug)).map((slug) => ({ slug, name: names.space(slug) }))];
  return (
    <>
      <Field label="When">
        <select
          value={node.on}
          disabled={disabled}
          onChange={(e) => {
            const on = e.target.value as typeof node.on;
            const { every, ...others } = node;
            onChange(on === 'schedule' ? { ...others, on, every: every ?? 'day' } : { ...others, on });
          }}
        >
          {Object.entries(WHEN).map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
      </Field>
      {node.on === 'schedule' && (
        <Field label="How often">
          <select value={node.every ?? 'day'} disabled={disabled} onChange={(e) => onChange({ ...node, every: e.target.value as keyof typeof EVERY })}>
            {Object.entries(EVERY).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </Field>
      )}
      <fieldset disabled={disabled}>
        <legend>In</legend>
        <div className="picks">
          {shown.map(({ slug, name }) => {
            const on = node.spaces.includes(slug);
            return (
              <label key={slug} className="pick">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && node.spaces.length >= 10}
                  onChange={() => onChange({ ...node, spaces: on ? node.spaces.filter((s) => s !== slug) : [...node.spaces, slug] })}
                />
                <span>{name}</span>
              </label>
            );
          })}
        </div>
        {!shown.length && <p className="muted">You need to own a space to have a flow watch it.</p>}
      </fieldset>
    </>
  );
}

const LOOKS: Record<FlowCondition['field'], string> = {
  'in-folder': 'The folder it is in',
  folder: 'The path of its folder',
  category: 'Its category',
  extension: 'Its file type',
  name: 'Its name',
  label: 'Its tags',
  ask: 'What it says (a question to a model)',
};
function Check({ node, graph, names, disabled, onChange }: Omit<Props, 'node'> & { node: Of<'check'> }) {
  const { condition: c } = node;
  const { spaces } = triggerIn(graph);
  const set = (condition: FlowCondition) => onChange({ ...node, condition });
  return (
    <>
      <Field label="Look at">
        <select value={c.field} disabled={disabled} onChange={(e) => set(blankCondition(e.target.value as FlowCondition['field'], [], spaces))}>
          {Object.entries(LOOKS).map(([field, text]) => (
            <option key={field} value={field}>
              {text}
            </option>
          ))}
        </select>
      </Field>
      {c.field === 'in-folder' && <ChosenFolder condition={c} spaces={spaces} names={names} disabled={disabled} set={set} />}
      {c.field === 'folder' && <InFolder condition={c} spaces={spaces} disabled={disabled} set={set} />}
      {c.field === 'name' && (
        <>
          <Field label="Its name">
            <select value={c.op} disabled={disabled} onChange={(e) => set({ ...c, op: e.target.value as typeof c.op })}>
              <option value="contains">contains</option>
              <option value="matches">looks like</option>
            </select>
          </Field>
          <Field label="Text" hint={c.op === 'matches' && 'The whole name. * stands for anything, ? for one character: Invoice*.pdf'}>
            <input type="text" value={c.value} maxLength={200} disabled={disabled} onChange={(e) => set({ ...c, value: e.target.value })} />
          </Field>
        </>
      )}
      {c.field === 'extension' && (
        <Field label="Any of these" hint="Separated by commas">
          <ListInput values={c.values} type placeholder="pdf, xml" disabled={disabled} onChange={(values) => set({ ...c, values })} />
        </Field>
      )}
      {c.field === 'label' && (
        <Field label="Tag">
          <input type="text" value={c.value} maxLength={100} disabled={disabled} onChange={(e) => set({ ...c, value: e.target.value })} />
        </Field>
      )}
      {c.field === 'category' && <InCategory condition={c} spaces={spaces} names={names} disabled={disabled} set={set} />}
      {c.field === 'ask' && (
        <Field label="Question" hint="One that yes or no answers. The first part of each document that gets here goes to a model, once for each version, and each costs a call.">
          <input type="text" value={c.question} maxLength={300} placeholder="Is this a monthly bank statement?" disabled={disabled} onChange={(e) => set({ ...c, question: e.target.value })} />
        </Field>
      )}
    </>
  );
}

type Condition<F extends FlowCondition['field']> = Extract<FlowCondition, { field: F }>;
type Set = (condition: FlowCondition) => void;
/** A folder kept by its id, so the check goes on when it is renamed or moved. */
function ChosenFolder({ condition: c, spaces, names, disabled, set }: { condition: Condition<'in-folder'>; spaces: string[]; names: Known; disabled: boolean; set: Set }) {
  const space = useSpace(c.space);
  const [picking, pick] = useState(false);
  const missing = !!c.folderId && !!names.missing?.(c.space, c.folderId);
  // A space it stopped watching stays, so it is clear where the check looks.
  const shown = c.space && !spaces.includes(c.space) ? [...spaces, c.space] : spaces;
  return (
    <>
      <Field label="It is">
        <select value={c.below ? 'under' : 'is'} disabled={disabled} onChange={(e) => set({ ...c, below: e.target.value === 'under' })}>
          <option value="under">in this folder, or one inside it</option>
          <option value="is">in exactly this folder</option>
        </select>
      </Field>
      {(shown.length > 1 || !c.space) && (
        <Field label="Space" hint={!shown.length && 'Choose what it watches first.'}>
          <select value={c.space} disabled={disabled} onChange={(e) => set({ ...c, space: e.target.value, folderId: '' })}>
            <option value="">Choose a space…</option>
            {shown.map((slug) => (
              <option key={slug} value={slug}>
                {names.space(slug)}
              </option>
            ))}
          </select>
        </Field>
      )}
      {c.space && (
        <div className="step-field">
          Folder
          <div className="step-folder">
            <span>{!c.folderId ? 'None chosen' : missing ? 'Gone, or you can’t see it' : (names.folder(c.space, c.folderId) ?? '…')}</span>
            <wa-button size="small" appearance="outlined" disabled={disabled || !space} onClick={() => pick(true)}>
              {c.folderId ? 'Change' : 'Choose…'}
            </wa-button>
          </div>
          <small>The check goes on when this folder, or one above it, is renamed or moved.</small>
        </div>
      )}
      {missing && <p role="alert" className="problem">{FOLDER_MISSING}</p>}
      {picking && space && (
        <FolderPick
          space={space}
          below
          start={missing ? undefined : c.folderId}
          onClose={() => pick(false)}
          onPick={(folderId) => {
            set({ ...c, folderId });
            pick(false);
          }}
        />
      )}
    </>
  );
}
function InFolder({ condition: c, spaces, disabled, set }: { condition: Condition<'folder'>; spaces: string[]; disabled: boolean; set: Set }) {
  // A path is looked for in every space it watches. With one of them its folders can be shown.
  const space = useSpace(spaces.length === 1 ? spaces[0] : undefined);
  const [picking, pick] = useState(false);
  return (
    <>
      <Field label="It is">
        <select value={c.op} disabled={disabled} onChange={(e) => set({ ...c, op: e.target.value as typeof c.op })}>
          <option value="under">in this folder, or one inside it</option>
          <option value="is">in exactly this folder</option>
          <option value="matches">in a folder that looks like</option>
        </select>
      </Field>
      <div className="step-with">
        <Field
          label="Folder"
          hint={
            c.op === 'matches'
              ? 'A level at a time. * is any folder. {year} is any folder too, and a later step can use its name: Invoices/{year}/{month}'
              : 'Empty is the top level. A path stops matching when a folder in it is renamed or moved.'
          }
        >
          <input type="text" value={c.path} maxLength={1000} disabled={disabled} placeholder={c.op === 'matches' ? 'Invoices/{year}/{month}' : 'Invoices'} onChange={(e) => set({ ...c, path: e.target.value })} />
        </Field>
        {space && (
          <wa-button appearance="outlined" disabled={disabled} onClick={() => pick(true)}>
            Choose…
          </wa-button>
        )}
      </div>
      {picking && space && (
        <FolderPick
          space={space}
          onClose={() => pick(false)}
          onPick={(_, path) => {
            set({ ...c, path });
            pick(false);
          }}
        />
      )}
    </>
  );
}
function InCategory({ condition: c, spaces, names, disabled, set }: { condition: Condition<'category'>; spaces: string[]; names: Known; disabled: boolean; set: Set }) {
  const known = names.categories(spaces);
  // One the spaces no longer have stays, so it can be taken off.
  const shown = [...known, ...c.values.filter((id) => !known.some((k) => k.id === id)).map((id) => ({ id, name: names.category(id) }))];
  return (
    <>
      <fieldset disabled={disabled}>
        <legend>Any of these</legend>
        <div className="picks">
          {shown.map(({ id, name }) => {
            const on = c.values.includes(id);
            return (
              <label key={id} className="pick">
                <input type="checkbox" checked={on} onChange={() => set({ ...c, values: on ? c.values.filter((v) => v !== id) : [...c.values, id] })} />
                <span>{name}</span>
              </label>
            );
          })}
        </div>
        {!known.length && names.known(spaces) && (
          <p className="muted">
            {spaces.length ? 'No categories there yet. ' : 'Choose what it watches first.'}
            {spaces[0] && <SectionLink href={spaceHref(spaces[0]) + '#space-categories'}>Add some in Settings</SectionLink>}
          </p>
        )}
      </fieldset>
      <Field label="When the model chose it, how sure it has to be" hint="What a person chose always counts.">
        <select value={String(c.minConfidence)} disabled={disabled} onChange={(e) => set({ ...c, minConfidence: Number(e.target.value) })}>
          {[...new Set([0, 0.5, 0.7, 0.9, c.minConfidence])].sort().map((value) => (
            <option key={value} value={String(value)}>
              {value ? `At least ${Math.round(value * 100)}%` : 'It does not matter'}
            </option>
          ))}
        </select>
      </Field>
    </>
  );
}

/** The text stays as it is typed, and the list follows it. */
function ListInput({ values, type, onChange, ...rest }: { values: string[]; type?: boolean; placeholder?: string; disabled: boolean; onChange: (values: string[]) => void }) {
  const [text, write] = useState(values.join(', '));
  useEffect(() => {
    if (listed(text, type).join() !== values.join()) write(values.join(', '));
  }, [values]);
  return (
    <input
      {...rest}
      type="text"
      value={text}
      onChange={(e) => {
        write(e.target.value);
        onChange(listed(e.target.value, type));
      }}
      onBlur={() => write(values.join(', '))}
    />
  );
}

function Copy({ node, graph, owned, names, disabled, onChange }: Omit<Props, 'node'> & { node: Of<'copy'> }) {
  const space = useSpace(node.space);
  const [picking, pick] = useState<'folder' | 'also'>();
  const shown = node.space && !owned.some((s) => s.slug === node.space) ? [...owned, { slug: node.space, name: names.space(node.space) }] : owned;
  const permanent = keepsForGood(owned).has(node.space);
  const tokens = [...(capturedBefore(graph).get(node.id) ?? [])];
  const also = node.alsoIn.length + (node.alsoInPaths?.length ?? 0);
  return (
    <>
      <Field label="Space">
        <select value={node.space} disabled={disabled} onChange={(e) => onChange({ id: node.id, type: 'copy', position: node.position, space: e.target.value, folderId: '', alsoIn: [] })}>
          <option value="">Choose a space…</option>
          {shown.map((s) => (
            <option key={s.slug} value={s.slug}>
              {s.name}
            </option>
          ))}
        </select>
      </Field>
      {node.space && (
        <div className="step-field">
          Folder
          <div className="step-folder">
            <span>{node.folderId ? (names.folder(node.space, node.folderId) ?? '…') : 'None chosen'}</span>
            <wa-button size="small" appearance="outlined" disabled={disabled || !space} onClick={() => pick('folder')}>
              {node.folderId ? 'Change' : 'Choose…'}
            </wa-button>
          </div>
        </div>
      )}
      {node.folderId && (
        <>
          <Field
            label="Folders below it"
            hint={tokens.length ? 'Made when they are not there. Those in { } come from the folder the document was in.' : 'Made when they are not there. It can be left empty.'}
          >
            <input type="text" value={node.subfolder ?? ''} maxLength={500} disabled={disabled} placeholder={tokens.map((t) => `{${t}}`).join('/')} onChange={(e) => onChange({ ...node, subfolder: e.target.value })} />
          </Field>
          {tokens.length > 0 && (
            <div className="tokens" role="group" aria-label="Add from the document’s folder">
              {tokens.map((token) => (
                <button
                  key={token}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange({ ...node, subfolder: [node.subfolder?.replace(/\/+$/, ''), `{${token}}`].filter(Boolean).join('/') })}
                >
                  {`{${token}}`}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {permanent && (
        <>
          {node.folderId && (
            <fieldset disabled={disabled}>
              <legend>Also file it in</legend>
              {!!node.alsoIn.length && (
                <ul className="also">
                  {node.alsoIn.map((id) => (
                    <li key={id}>
                      {names.folder(node.space, id) ?? '…'}
                      <button type="button" className="step-button" aria-label={`Not in ${names.folder(node.space, id) ?? 'this folder'}`} title="Remove" onClick={() => onChange({ ...node, alsoIn: node.alsoIn.filter((x) => x !== id) })}>
                        <X size={15} aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {also < MAX_ALSO_IN && (
                <wa-button size="small" appearance="outlined" disabled={disabled || !space} onClick={() => pick('also')}>
                  Add a folder…
                </wa-button>
              )}
              <Field label="Or by path" hint="From the top level, separated by commas. Names in { } work here too.">
                <ListInput values={node.alsoInPaths ?? []} placeholder="Invoices/{year}, Customers" disabled={disabled} onChange={(alsoInPaths) => onChange({ ...node, alsoInPaths: alsoInPaths.length ? alsoInPaths : undefined })} />
              </Field>
            </fieldset>
          )}
          <p className="muted">What is copied here goes on to where the space keeps its files, and can’t be deleted there. Wait for approval before it until the flow does what you expect.</p>
        </>
      )}
      {picking && space && (
        <FolderPick
          space={space}
          write
          start={picking === 'folder' ? node.folderId : undefined}
          onClose={() => pick(undefined)}
          onPick={(id) => {
            onChange(picking === 'folder' ? { ...node, folderId: id, alsoIn: node.alsoIn.filter((x) => x !== id) } : { ...node, alsoIn: [...new Set([...node.alsoIn, id])].filter((x) => x !== node.folderId) });
            pick(undefined);
          }}
        />
      )}
    </>
  );
}
