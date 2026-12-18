import { useEffect, useId } from 'react';
import { Check, Database, ExternalLink, Plug, UserRound } from 'lucide-react';
import { reads, useActive, useReads, type SectionProps } from '../data';
import { Loading, ReadError } from '../ui';
import { useAppearanceControl, type Density, type Mode } from '../appearance';
import { THEMES, isDarkOnly, type ThemeId } from '../themes';
import { spaceLink } from '../../space-navigation';
import { CONNECTIONS } from './connections';
import './style.css';

/**
 * Settings: how Canopy looks, where each space's files come from, and who is signed in.
 * Only settings that exist elsewhere already are here; language and start page are not yet.
 */
export default function Settings({ visible, name, email }: SectionProps) {
  return (
    <div className="settings-page">
      <Appearance />
      <DataSources visible={visible} />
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

const PROVIDERS: Record<string, string> = {
  'canopy.a3doc': 'a3doc',
  'canopy.qonto': 'Qonto',
  'canopy.s3': 'S3 storage',
  'canopy.synology': 'Synology NAS',
  'canopy.github': 'GitHub repository',
};
const providerName = (id: string) => PROVIDERS[id] ?? id.replace(/^canopy\./, '');

function DataSources({ visible }: { visible: SectionProps['visible'] }) {
  const active = useActive();
  const sources = useReads(visible, reads.getSource());
  // Opened at one connection (the Inbox links to `#connection-github`): show it.
  useEffect(() => {
    if (!active || !location.hash.startsWith('#connection-')) return;
    const frame = requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [active]);
  return (
    <section aria-labelledby="settings-sources" className="settings-group">
      <h2 id="settings-sources">
        <Database size={19} aria-hidden /> Data sources
      </h2>
      <h3>Spaces</h3>
      <p className="muted">Where each space's files come from. Connect or change a source in the space's settings.</p>
      <div className="panel">
        {sources.map(({ space, data, error, loading }) => {
          // Optional until the generated client has it everywhere (as in Inbox).
          const status = data as (typeof data & { signIn?: { reason: string } }) | undefined;
          const source = status?.source;
          return (
            <div className="row" key={space.site.slug}>
              <span className="grow">
                {space.site.name}
                <small>
                  {error
                    ? null
                    : loading && !data
                      ? <Loading as="text">Loading sources…</Loading>
                      : source
                        ? [providerName(source.provider), source.account, source.folder].filter(Boolean).join(' · ')
                        : 'Stored in Canopy'}
                </small>
                {status?.signIn && <small className="warning">Needs a new sign-in.</small>}
                <ReadError space={space} name="Source" error={error} />
              </span>
              <a href={spaceLink(space.site.slug)} target="_blank" rel="noopener">
                Manage in v1 <ExternalLink size={14} aria-hidden />
                <span className="wa-visually-hidden"> ({space.site.name}, opens a new tab)</span>
              </a>
            </div>
          );
        })}
        {!visible.length && <div className="row muted">No spaces in this view.</div>}
      </div>
      <h3>
        <Plug size={17} aria-hidden /> Your connections
      </h3>
      {CONNECTIONS.length ? (
        CONNECTIONS.map(({ id, name, about, Panel }) => (
          <section key={id} id={'connection-' + id} aria-label={name} className="panel connection">
            <div className="row">
              <span className="grow">
                {name}
                <small>{about}</small>
              </span>
            </div>
            <Panel active={active} />
          </section>
        ))
      ) : (
        <p className="muted">Accounts you connect for yourself, such as GitHub and Slack, will be listed here.</p>
      )}
    </section>
  );
}
