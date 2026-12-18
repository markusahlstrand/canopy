import { useId } from 'react';
import { Check, Plug, UserRound } from 'lucide-react';
import type { SectionProps } from '../data';
import { SectionLink } from '../ui';
import { useAppearanceControl, type Density, type Mode } from '../appearance';
import { THEMES, isDarkOnly, type ThemeId } from '../themes';
import './style.css';

/**
 * Settings: how Canopy looks and who is signed in. What Canopy is connected to has its own page.
 * Only settings that exist elsewhere already are here; language and start page are not yet.
 */
export default function Settings({ name, email }: SectionProps) {
  return (
    <div className="settings-page">
      <Appearance />
      <section aria-labelledby="settings-connections" className="settings-group">
        <h2 id="settings-connections">
          <Plug size={19} aria-hidden /> Connections
        </h2>
        <p className="muted">
          GitHub, Slack and the sources of your spaces have their own page. <SectionLink href="/v2/connections">Open Connections</SectionLink>
        </p>
      </section>
      <section aria-labelledby="settings-account" className="settings-group">
        <h2 id="settings-account">
          <UserRound size={19} aria-hidden /> Account
        </h2>
        <div className="panel">
          <div className="row">
            <span className="grow">
              {name}
              {email && <small>{email}</small>}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}

function Appearance() {
  const { appearance, update, temporary } = useAppearanceControl();
  const nightOnly = isDarkOnly(appearance.theme);
  return (
    <section aria-labelledby="settings-appearance" className="settings-group">
      <h2 id="settings-appearance">Appearance</h2>
      <p className="muted">
        {temporary
          ? 'This browser would not keep the choice, so it lasts until you close Canopy.'
          : 'Saved in this browser for your account. Other devices keep their own choice.'}
      </p>
      <fieldset className="themes">
        <legend>Theme</legend>
        {THEMES.map((t) => (
          <ThemeCard
            key={t.id}
            id={t.id}
            name={t.name}
            about={t.about}
            checked={appearance.theme === t.id}
            onPick={() => update({ theme: t.id })}
          />
        ))}
      </fieldset>
      <Choice<Mode>
        legend="Light or dark"
        value={nightOnly ? 'dark' : appearance.mode}
        disabled={nightOnly}
        note={nightOnly ? 'Night is always dark.' : undefined}
        options={[
          ['system', 'Match device'],
          ['light', 'Light'],
          ['dark', 'Dark'],
        ]}
        onPick={(mode) => update({ mode })}
      />
      <Choice<Density>
        legend="Density"
        value={appearance.density}
        note="Compact tightens spacing on larger screens. Phones keep full-size touch targets."
        options={[
          ['comfortable', 'Comfortable'],
          ['compact', 'Compact'],
        ]}
        onPick={(density) => update({ density })}
      />
    </section>
  );
}

/** A theme as a radio: its name, a line about it, and a small live preview drawn in that theme. */
function ThemeCard(props: { id: ThemeId; name: string; about: string; checked: boolean; onPick: () => void }) {
  const { id, name, about, checked, onPick } = props;
  const label = useId();
  return (
    <label className="theme-card" data-checked={checked || undefined}>
      <input type="radio" name="theme" value={id} checked={checked} onChange={onPick} aria-describedby={label} />
      <div className={'theme-preview theme-' + id} aria-hidden="true">
        <div className="pv-side">
          <span className="pv-brand" />
          <span className="pv-nav pv-on" />
          <span className="pv-nav" />
          <span className="pv-nav" />
        </div>
        <div className="pv-main">
          <span className="pv-title">Good morning</span>
          <span className="pv-row">
            <span className="pv-box" />
            <span className="pv-line" />
            <span className="pv-chip" />
          </span>
          <span className="pv-row">
            <span className="pv-box pv-done" />
            <span className="pv-line pv-short" />
          </span>
          <span className="pv-events">
            <span style={{ ['--c' as string]: 'var(--wa-calendar-0)' }} />
            <span style={{ ['--c' as string]: 'var(--wa-calendar-1)' }} />
            <span style={{ ['--c' as string]: 'var(--wa-calendar-2)' }} />
          </span>
          <span className="pv-button">Add</span>
        </div>
      </div>
      <span className="theme-name">
        {name}
        {checked && <Check size={16} aria-hidden />}
      </span>
      <small id={label}>{about}</small>
    </label>
  );
}

function Choice<T extends string>(props: {
  legend: string;
  value: T;
  options: [T, string][];
  onPick: (value: T) => void;
  disabled?: boolean;
  note?: string;
}) {
  const { legend, value, options, onPick, disabled, note } = props;
  const name = useId();
  return (
    <fieldset className="choice" disabled={disabled}>
      <legend>{legend}</legend>
      <div className="segments">
        {options.map(([v, text]) => (
          <label key={v}>
            <input type="radio" name={name} value={v} checked={value === v} onChange={() => onPick(v)} />
            <span>{text}</span>
          </label>
        ))}
      </div>
      {note && <small>{note}</small>}
    </fieldset>
  );
}
