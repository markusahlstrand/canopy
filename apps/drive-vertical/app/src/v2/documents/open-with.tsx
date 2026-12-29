import { useState } from 'react';
import type { File } from '../api.generated';
import type { Space } from '../data';
import { Modal, SectionLink } from '../ui';
import { why } from '../settings/why';
import { viewerFor } from './viewers';
import { always, fitting, kindName, kindOf, pick, streams, useOwnViewers } from './viewers/own';

/** Which viewer shows a file, this time or for every file of its kind. */
export function OpenWith({ space, file, mime, atSource, onClose }: { space: Space; file: File; mime: string; /** Canopy holds no copy of it: only a player that takes an address can show it. */ atSource: boolean; onClose: () => void }) {
  const { viewers } = useOwnViewers();
  const named = { name: file.name, mime };
  const kind = kindOf(named);
  const own = fitting(viewers, named, space).filter((v) => !atSource || streams(v, named));
  const builtIn = viewerFor(named);
  const used = own.find((v) => v.kinds.includes(kind));
  const [choice, choose] = useState<string>();
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const on = choice ?? used?.id ?? builtIn?.id ?? own[0]?.id;
  const options = [
    ...(builtIn ? [{ id: builtIn.id, title: builtIn.title, about: 'Comes with Canopy' }] : []),
    ...own.map((v) => ({ id: v.id, title: v.title, about: v.everyone ? `For everyone in ${v.space.site.name}` : 'Added by you' })),
  ];
  const open = async () => {
    if (!on) return;
    if (keep) {
      setBusy(true);
      fail('');
      try {
        await always([kind], own.find((v) => v.id === on), viewers);
      } catch (e) {
        setBusy(false);
        return fail(why(e));
      }
    }
    pick(file.id, on);
    onClose();
  };
  return (
    <Modal title="Open with" small onClose={onClose}>
      {options.length ? (
        <form
          className="open-with"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <fieldset disabled={busy}>
            <legend className="sr-only">Viewer</legend>
            {options.map((o) => (
              <label key={o.id}>
                <input type="radio" name="viewer" value={o.id} checked={o.id === on} onChange={() => choose(o.id)} />
                <span>
                  {o.title}
                  <small>
                    {o.about}
                    {o.id === (used?.id ?? builtIn?.id) && ` · used for ${kindName(kind)}`}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
          <label className="always">
            <input type="checkbox" checked={keep} disabled={busy} onChange={(e) => setKeep(e.currentTarget.checked)} />
            <span>Always use it for {kindName(kind)}</span>
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="dialog-actions">
            <span className="grow">
              <SectionLink href="/settings/viewers">Viewers in Settings</SectionLink>
            </span>
            <wa-button disabled={busy} onClick={onClose}>
              Cancel
            </wa-button>
            <wa-button type="submit" variant="brand" disabled={busy}>
              Open
            </wa-button>
          </div>
        </form>
      ) : (
        <>
          <p>Nothing here can show {kindName(kind)} yet.</p>
          <div className="dialog-actions">
            <span className="grow">
              <SectionLink href="/settings/viewers">Add a viewer in Settings</SectionLink>
            </span>
            <wa-button onClick={onClose}>Close</wa-button>
          </div>
        </>
      )}
    </Modal>
  );
}
