import { X } from 'lucide-react';
import { MAX_CONTACT_ENTRIES } from '@canopy/scope-drive/spec/model';
import { LABELS, PHONE_LABELS, type Form, type Label } from './model';

const value = (e: Event) => (e.currentTarget as HTMLInputElement).value;
const WORDS: Record<Label, string> = { home: 'Home', work: 'Work', mobile: 'Mobile', other: 'Other' };

type Lists = 'emails' | 'phones' | 'addresses' | 'urls';
type Spec = { key: Lists; field: 'address' | 'number' | 'full' | 'uri'; title: string; one: string; type?: 'email' | 'tel' | 'url'; labels: readonly Label[]; area?: boolean };
const LISTS: Spec[] = [
  { key: 'emails', field: 'address', title: 'Email', one: 'email', type: 'email', labels: LABELS },
  { key: 'phones', field: 'number', title: 'Phone', one: 'phone number', type: 'tel', labels: PHONE_LABELS },
  { key: 'addresses', field: 'full', title: 'Address', one: 'address', labels: LABELS, area: true },
  { key: 'urls', field: 'uri', title: 'Web', one: 'web address', type: 'url', labels: LABELS },
];

function Entries({ spec, form, set }: { spec: Spec; form: Form; set: (f: Form) => void }) {
  const rows = form[spec.key] as unknown as Record<string, string>[];
  const change = (i: number, patch: Record<string, string>) =>
    set({ ...form, [spec.key]: rows.map((r, at) => (at === i ? { ...r, ...patch } : r)) });
  return (
    <fieldset className="entries">
      <legend>{spec.title}</legend>
      {rows.map((row, i) => (
        <div className="entry" key={i}>
          <wa-select
            className="wa-visually-hidden-label"
            label={`${spec.title} ${i + 1} label`}
            value={row.label!}
            onChange={(e) => change(i, { label: value(e) })}
          >
            {spec.labels.map((l) => (
              <wa-option key={l} value={l}>
                {WORDS[l]}
              </wa-option>
            ))}
          </wa-select>
          {spec.area ? (
            <wa-textarea
              className="grow wa-visually-hidden-label"
              label={`${spec.title} ${i + 1}`}
              rows={2}
              resize="auto"
              value={row[spec.field]}
              onInput={(e) => change(i, { [spec.field]: value(e) })}
            />
          ) : (
            <wa-input
              className="grow wa-visually-hidden-label"
              label={`${spec.title} ${i + 1}`}
              type={spec.type}
              value={row[spec.field]}
              onInput={(e) => change(i, { [spec.field]: value(e) })}
            />
          )}
          <wa-button
            appearance="plain"
            size="small"
            aria-label={`Remove ${spec.one} ${i + 1}`}
            onClick={() => set({ ...form, [spec.key]: rows.filter((_, at) => at !== i) })}
          >
            <X size={16} aria-hidden />
          </wa-button>
        </div>
      ))}
      <wa-button
        size="small"
        appearance="outlined"
        disabled={rows.length >= MAX_CONTACT_ENTRIES}
        onClick={() => set({ ...form, [spec.key]: [...rows, { [spec.field]: '', label: spec.labels[0] }] as never })}
      >
        Add {spec.one}
      </wa-button>
    </fieldset>
  );
}

/** The fields of a contact. A person is a first and a last name; an organisation, one name. `kind` is chosen once, when it is made. */
export function ContactFields({ form, set, kindFixed }: { form: Form; set: (f: Form) => void; kindFixed: boolean }) {
  return (
    <>
      {!kindFixed && (
        <wa-radio-group
          label="Kind"
          orientation="horizontal"
          value={form.kind}
          onChange={(e) => set({ ...form, kind: value(e) as Form['kind'] })}
        >
          <wa-radio value="individual">Person</wa-radio>
          <wa-radio value="org">Organisation</wa-radio>
        </wa-radio-group>
      )}
      {form.kind === 'org' ? (
        <wa-input label="Name" value={form.name} maxlength={300} onInput={(e) => set({ ...form, name: value(e) })} />
      ) : (
        <div className="pair">
          <wa-input label="First name" value={form.givenName} maxlength={200} onInput={(e) => set({ ...form, givenName: value(e) })} />
          <wa-input label="Last name" value={form.surname} maxlength={200} onInput={(e) => set({ ...form, surname: value(e) })} />
        </div>
      )}
      <div className="pair">
        <wa-input
          label={form.kind === 'org' ? 'Parent organisation' : 'Organisation'}
          value={form.organization}
          maxlength={300}
          onInput={(e) => set({ ...form, organization: value(e) })}
        />
        {form.kind === 'individual' && (
          <wa-input label="Title" value={form.title} maxlength={200} onInput={(e) => set({ ...form, title: value(e) })} />
        )}
      </div>
      {LISTS.map((spec) => (
        <Entries key={spec.key} spec={spec} form={form} set={set} />
      ))}
      {form.kind === 'individual' && (
        <wa-input
          label="Birthday"
          hint="YYYY-MM-DD, or --MM-DD without a year"
          placeholder="1990-04-23"
          value={form.birthday}
          onInput={(e) => set({ ...form, birthday: value(e) })}
        />
      )}
      <wa-textarea label="Notes" rows={3} resize="auto" value={form.notes} maxlength={10000} onInput={(e) => set({ ...form, notes: value(e) })} />
    </>
  );
}
