import { useState } from 'react';
import type { GraphEntity } from '@canopy/scope-drive/spec/model';
import type { Space } from '../data';
import { Confirm } from '../ui';
import { changes } from './model';
import { matches } from './evidence';

type Item = { entity: GraphEntity; documents: number | undefined };
export function Merge({ space, entity, items }: { space: Space; entity: GraphEntity; items: Item[] }) {
  const [query, setQuery] = useState('');
  const [choice, choose] = useState('');
  const [keep, setKeep] = useState('');
  const [confirm, setConfirm] = useState(false);
  const candidates = items.filter((i) => i.entity.type === entity.type && i.entity.id !== entity.id);
  const filtered = candidates.filter((i) => matches(i.entity.name, query));
  const other = candidates.find((i) => i.entity.id === choice)?.entity;
  const self = items.find((i) => i.entity.id === entity.id);
  if (!self || !candidates.length) return null;
  const queue = changes(space);
  const disabled = queue.pending.size > 0;
  const target = keep === entity.id ? entity : other;
  const source = keep === entity.id ? other : entity;
  return (
    <details>
      <summary>Merge a duplicate in {space.site.name}</summary>
      <p>
        Choose another {entity.type.toLowerCase()} in {space.site.name}.
      </p>
      <wa-input
        label="Find a duplicate"
        value={query}
        onInput={(e) => {
          setQuery((e.currentTarget as HTMLInputElement).value);
          choose('');
        }}
      />
      <div className="panel candidates">
        {!filtered.length && <p className="row">No matching names.</p>}
        {filtered.map((i) => (
          <div className="row" key={i.entity.id}>
            <span className="grow">
              {i.entity.name} ·{' '}
              {i.documents !== undefined && (
                <>
                  {i.documents} {i.documents === 1 ? 'document' : 'documents'} ·{' '}
                </>
              )}
              {i.entity.status}
            </span>
            <wa-button
              size="small"
              disabled={disabled}
              onClick={() => {
                choose(i.entity.id);
                const preferOther =
                  entity.status === i.entity.status
                    ? i.documents !== undefined && self.documents !== undefined && i.documents > self.documents
                    : i.entity.status === 'accepted';
                setKeep(preferOther ? i.entity.id : entity.id);
                setConfirm(true);
              }}
            >
              Choose
            </wa-button>
          </div>
        ))}
      </div>
      {source && target && other && (
        <>
          <p>
            Keep {target.name} · Merge {source.name} into it
          </p>
          <wa-button disabled={disabled} onClick={() => setConfirm(true)}>
            Review merge
          </wa-button>
          {confirm && !disabled && (
            <Confirm
              title={'Merge in ' + space.site.name}
              confirm="Merge permanently"
              onClose={() => setConfirm(false)}
              onConfirm={() => {
                setConfirm(false);
                void queue.send({
                  id: 'merge',
                  key: crypto.randomUUID(),
                  title: 'Merge entities',
                  input: { entityId: target.id, mergeIds: [source.id] },
                });
              }}
            >
              <fieldset>
                <legend>Name to keep</legend>
                {[entity, other].map((e) => (
                  <label key={e.id}>
                    <input
                      type="radio"
                      name="keep"
                      value={e.id}
                      checked={keep === e.id}
                      onChange={() => setKeep(e.id)}
                    />
                    {e.name} · {e.id}
                  </label>
                ))}
              </fieldset>
              <p>
                All claims move to {target.name} in {space.site.name}. {source.name} becomes an alias and old links
                still work.
              </p>
              <p>
                Duplicates and self-links may be superseded. The newest dated single value wins. Conflicting permanent
                identifiers block the merge. There is no undo.
              </p>
            </Confirm>
          )}
        </>
      )}
    </details>
  );
}
