import './fact-form.css';
import { useState } from 'react';
import {
  ENTITY_TYPES,
  PREDICATES,
  allowsSubject,
  factObject,
  nameKey,
  predicateById,
  type ManualFact as FactDraft,
  type GraphClaim,
  type GraphEntity,
  type SubjectType,
} from '@canopy/scope-drive/spec/model';
import { displayName } from './evidence';

type Party = Exclude<FactDraft['subject'], { kind: 'document' }>;

function PartyChoice({
  label,
  types,
  entities,
  value,
  set,
}: {
  label: string;
  types: readonly SubjectType[];
  entities: GraphEntity[];
  value: FactDraft['subject'] | undefined;
  set: (party: FactDraft['subject']) => void;
}) {
  const selected =
    value?.kind === 'existing' ? value.id : value?.kind === 'new' ? '+' + value.type : (value?.kind ?? '');
  return (
    <>
      <label>
        {label}
        <select
          value={selected}
          onChange={(event) => {
            const id = event.target.value;
            const type = ENTITY_TYPES.find((t) => '+' + t === id);
            set(
              id === 'document'
                ? { kind: 'document' }
                : type
                  ? { kind: 'new', name: '', type }
                  : { kind: 'existing', id },
            );
          }}
        >
          <option value="" disabled>
            Choose…
          </option>
          {types.includes('Document') && <option value="document">This document</option>}
          {ENTITY_TYPES.filter((t) => types.includes(t)).map((t) => (
            <option key={t} value={'+' + t}>
              New {t.toLowerCase()}…
            </option>
          ))}
          {entities
            .filter((e) => types.includes(e.type))
            .map((e) => (
              <option key={e.id} value={e.id}>
                {displayName(e)} · {e.type}
              </option>
            ))}
        </select>
      </label>
      {value?.kind === 'new' && (
        <label>
          {value.type} name
          <input maxLength={200} value={value.name} onChange={(event) => set({ ...value, name: event.target.value })} />
        </label>
      )}
    </>
  );
}

export function FactForm({
  claim,
  about,
  entities,
  busy,
  stale = false,
  save,
  cancel,
}: {
  claim?: GraphClaim;
  about?: GraphEntity;
  entities: GraphEntity[];
  busy: boolean;
  stale?: boolean;
  save: (draft: FactDraft) => void;
  cancel: () => void;
}) {
  const [subject, setSubject] = useState<FactDraft['subject'] | undefined>(
    claim?.subject.kind === 'entity'
      ? { kind: 'existing', id: claim.subject.entity.id }
      : claim?.subject.kind === 'document'
        ? { kind: 'document' }
        : about
          ? { kind: 'existing', id: about.id }
          : undefined,
  );
  const [predicate, setPredicate] = useState(claim?.predicate ?? '');
  const [object, setObject] = useState<FactDraft['object'] | undefined>(
    claim?.object.kind === 'entity'
      ? { kind: 'existing', id: claim.object.entity.id }
      : claim?.object.kind === 'value'
        ? { kind: 'value', value: claim.object.value }
        : undefined,
  );
  const [date, setDate] = useState(claim?.validTime ?? '');
  function typeOf(party: Party) {
    return party.kind === 'new'
      ? nameKey(party.type, party.name)
        ? party.type
        : undefined
      : entities.find((e) => e.id === party.id)?.type;
  }
  const type = subject?.kind === 'document' ? 'Document' : subject && typeOf(subject);
  const definition = predicateById(predicate);
  const target = object && object.kind !== 'value' && typeOf(object);
  const valid =
    type &&
    object &&
    factObject(type, predicate, object.kind === 'value' ? object : target ? { entity: target } : { value: '' });
  return (
    <fieldset className="fact-form" disabled={busy}>
      <legend>{claim ? 'Change fact' : 'Add a fact'}</legend>
      <PartyChoice
        label="About"
        types={['Document', ...ENTITY_TYPES]}
        entities={entities}
        value={subject}
        set={(next) => {
          setSubject(next);
          if (next.kind === 'new' && subject?.kind === 'new' && next.type === subject.type) return;
          const nextType = next.kind === 'document' ? 'Document' : typeOf(next);
          if (!nextType || !definition || !allowsSubject(definition, nextType)) {
            setPredicate('');
            setObject(undefined);
          }
        }}
      />
      <label>
        Relation
        <select
          disabled={!type}
          value={predicate}
          onChange={(event) => {
            setPredicate(event.target.value);
            setObject(undefined);
          }}
        >
          <option value="" disabled>
            Choose…
          </option>
          {PREDICATES.filter((p) => p.id !== 'mentions' && type && allowsSubject(p, type)).map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      {definition &&
        ('entity' in definition.range ? (
          <PartyChoice
            label="Related to"
            types={definition.range.entity}
            entities={entities}
            value={object?.kind === 'value' ? undefined : object}
            set={(next) => {
              if (next.kind !== 'document') setObject(next);
            }}
          />
        ) : (
          <label>
            Value
            <input
              maxLength={300}
              value={object?.kind === 'value' ? object.value : ''}
              onChange={(event) => setObject({ kind: 'value', value: event.target.value })}
            />
          </label>
        ))}
      <label>
        Document date (if known)
        <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      {object?.kind === 'value' && object.value && !valid && <small>Check the value for this relation.</small>}
      <div className="fact-actions">
        <wa-button
          size="small"
          variant="brand"
          disabled={busy || stale || !valid}
          onClick={() => {
            if (!stale && valid && subject && object) save({ subject, predicate, object, validTime: date || null });
          }}
        >
          {claim ? 'Save change' : 'Add fact'}
        </wa-button>
        <wa-button size="small" appearance="outlined" disabled={busy} onClick={cancel}>
          Cancel
        </wa-button>
      </div>
    </fieldset>
  );
}
