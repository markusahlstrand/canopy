import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Plus } from 'lucide-react';
import { listSites, peopleAccess, type Site } from '../../api';
import { STORAGE_CHOICES, storageChoice, useCreateSpace, type CreateSpace as Flow } from '../../create-space-flow';
import { SpaceList } from '../data';
import { navigate } from '../route';
import { Modal } from '../ui';
import { LookPicks } from './look-picks';

const online = () => navigator.onLine !== false;
function watchOnline(notify: () => void) {
  addEventListener('online', notify);
  addEventListener('offline', notify);
  return () => {
    removeEventListener('online', notify);
    removeEventListener('offline', notify);
  };
}
const typed = (e: Event) => (e.currentTarget as HTMLInputElement).value;

/** The space that was made is in the list a moment after the platform says so; ask a few times before giving up. */
async function made(slug: string) {
  for (let tries = 0; tries < 5; tries++) {
    try {
      const site = (await listSites()).find((s) => s.slug === slug);
      if (site) return site;
    } catch {
      // The platform has the space either way; the list catches up on the next read.
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return undefined;
}

/**
 * "Create space" for whoever may make one, and what it says once it has. The flow itself (requests, polling, connecting a
 * source) is the one v1 uses; this is its v2 face. Only people who manage spaces see the button, and it waits while offline.
 */
export function CreateSpace() {
  const list = useContext(SpaceList);
  const [may, setMay] = useState(false);
  const connected = useSyncExternalStore(watchOnline, online);
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<Site | null>(null);
  useEffect(() => {
    let alive = true;
    // Not knowing is the same as not being allowed: no button.
    peopleAccess().then(
      ({ canManage }) => alive && setMay(canManage),
      () => alive && setMay(false),
    );
    return () => void (alive = false);
  }, []);
  const onCreated = useCallback(
    /** Whether the space is in the list now. Until it is, the dialog stays and the way into it is not offered. */
    async (slug: string) => {
      const site = await made(slug);
      if (!site) return false;
      list.add(site);
      setCreated(site);
      setOpen(false);
      return true;
    },
    [list],
  );
  return (
    <div className="spaces-head">
      {created && (
        <wa-callout variant="success" role="status">
          <strong>{created.name}</strong> is ready.{' '}
          <a
            href={'/v2/documents?space=' + encodeURIComponent(created.slug)}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              // A filter chosen since may leave it out of what Documents can open.
              list.add(created);
              navigate(e.currentTarget.href);
            }}
          >
            Open {created.name}
          </a>
        </wa-callout>
      )}
      {may && (
        <div className="head-actions">
          <wa-button variant="brand" size="small" disabled={!connected} onClick={() => setOpen(true)}>
            <Plus slot="start" size={16} aria-hidden />
            Create space
          </wa-button>
          {!connected && <small className="muted">You are offline. Reconnect to create a space.</small>}
        </div>
      )}
      {/* The dialog owns the flow: closing it discards what was typed, held logins included, and opening it asks again. */}
      {open && <Dialog onCreated={onCreated} onClose={() => setOpen(false)} />}
    </div>
  );
}

function Dialog({ onCreated, onClose: close }: { onCreated: (slug: string) => Promise<boolean>; onClose: () => void }) {
  // From the platform saying it is done until the space is in the list, nothing else may be started or closed.
  const [finishing, setFinishing] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const finish = useCallback(
    async (slug: string) => {
      setFinishing(true);
      setMissing(null);
      const found = await onCreated(slug).catch(() => false);
      if (!alive.current) return;
      setFinishing(false);
      if (!found) setMissing(slug);
    },
    [onCreated],
  );
  const flow = useCreateSpace({ open: true, onCreated: finish });
  const onClose = () => !flow.busy && !flow.holdingLogin && !finishing && close();
  const { storage, mfa, locked, loginLocked, connecting } = flow;
  const choice = storageChoice(storage);
  const held = flow.held as unknown as Record<string, string | undefined>;
  return (
    <Modal title="Create a space" onClose={onClose}>
      <form
        className="create-space"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          flow.submit();
        }}
      >
        <p className="muted">A shared place for a family, team or project. You’ll be its owner.</p>
        <wa-input
          type="text"
          label="Space name"
          placeholder="Space name (e.g. Family)"
          maxlength={100}
          autocomplete="off"
          autofocus
          value={flow.name}
          disabled={locked}
          onInput={(e: Event) => flow.rename(typed(e))}
        />
        <LookPicks id="new" icon={flow.icon} color={flow.color} disabled={locked} onIcon={flow.setIcon} onColor={flow.setColor} />
        <fieldset className="storage" disabled={locked}>
          <legend>Storage</legend>
          {STORAGE_CHOICES.map(({ id, title, detail }) => (
            <label key={id} data-checked={storage === id ? '' : undefined}>
              <input type="radio" name="space-storage" value={id} checked={storage === id} onChange={() => flow.setStorage(id)} />
              <span>
                <strong>{title}</strong>
                <small>{detail}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {choice.fields && (
          <div role="group" aria-label={choice.title} className="login">
            {mfa && choice.mfa ? (
              <>
                <p>{choice.mfa.intro}</p>
                <ol>
                  <li>
                    {/* No opener on purpose: with one, the source may close its last page before the address can be copied. */}
                    <a href={mfa.url} target="_blank" rel="noopener noreferrer">
                      {choice.mfa.linkLabel}
                      <span className="wa-visually-hidden"> (opens a new tab)</span>
                    </a>{' '}
                    in a new tab.
                  </li>
                  {choice.mfa.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <wa-input
                  type="text"
                  label={choice.mfa.addressLabel}
                  placeholder={choice.mfa.addressPlaceholder}
                  autocomplete="off"
                  spellcheck={false}
                  value={mfa.address}
                  disabled={connecting}
                  onInput={(e: Event) => flow.setMfa({ ...mfa, address: typed(e) })}
                />
              </>
            ) : (
              <>
                {choice.intro && <p className="muted">{choice.intro}</p>}
                {choice.fields.map(({ key, label, type, placeholder, hint }) => (
                  <wa-input
                    key={key}
                    type={type ?? 'text'}
                    label={label}
                    placeholder={placeholder}
                    hint={hint}
                    autocomplete="off"
                    value={held[key] ?? ''}
                    disabled={loginLocked}
                    onInput={(e: Event) => flow.setHeld({ ...flow.held, [key]: typed(e) })}
                  />
                ))}
              </>
            )}
          </div>
        )}
        <p className="muted">After the space opens, invite members and choose plugins for everyone in its space settings.</p>
        <Status flow={flow} />
        {missing !== null && (
          <div role="alert" className="status">
            <p>The space was created, but it is not in your list yet.</p>
            <div className="actions">
              <wa-button appearance="outlined" size="small" disabled={finishing} onClick={() => void finish(missing)}>
                Check again
              </wa-button>
              <wa-button appearance="outlined" size="small" onClick={() => location.reload()}>
                Reload Canopy
              </wa-button>
            </div>
          </div>
        )}
        <div className="actions">
          <wa-button variant="brand" type="submit" disabled={flow.submitDisabled || finishing || missing !== null}>
            {flow.submitLabel}
          </wa-button>
          <wa-button appearance="outlined" disabled={flow.busy || flow.holdingLogin || finishing} onClick={onClose}>
            Close
          </wa-button>
        </div>
      </form>
    </Modal>
  );
}

/** Everything the flow reports, in one place under the form. */
function Status({ flow }: { flow: Flow }) {
  const { request, mfa, connecting, connectFailed } = flow;
  return (
    <div className="status">
      {flow.checking && <p role="status">Checking previous space requests…</p>}
      {flow.error && <p role="alert">{flow.error} Your creation request can still complete; check its status before starting another.</p>}
      {flow.statusMissing && <p role="status">The latest status did not include this request. It may still complete; Canopy will keep checking.</p>}
      {flow.checkFailed && (
        <wa-button appearance="outlined" size="small" onClick={flow.retryCheck}>
          Retry status check
        </wa-button>
      )}
      {flow.progress && <p role={request?.status === 'failed' ? 'alert' : 'status'}>{flow.progress}</p>}
      {mfa && !connecting && (
        <div className="actions">
          <wa-button appearance="outlined" size="small" onClick={flow.startAgain}>
            Start again
          </wa-button>
          {!connectFailed && (
            <wa-button appearance="outlined" size="small" onClick={flow.openWithoutLogin}>
              Open the space without {flow.sourceName}
            </wa-button>
          )}
        </div>
      )}
      {connectFailed && !connecting && (
        <div role="alert">
          <p>
            The space was created, but {flow.sourceName} did not connect: {connectFailed.message}
          </p>
          <p className="muted">{flow.failedAdvice}</p>
          <wa-button appearance="outlined" size="small" onClick={flow.openCreated}>
            Open the space
          </wa-button>
        </div>
      )}
      {flow.stalled && (
        <div>
          <p>{flow.stalledAdvice}</p>
          <wa-button appearance="outlined" size="small" onClick={flow.startDifferent}>
            Start a different space
          </wa-button>
        </div>
      )}
    </div>
  );
}
