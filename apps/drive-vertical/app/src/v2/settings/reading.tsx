import { useEffect, useRef, useState } from 'react';
import { extractEntities, getSpaceSettings, labelWithAi, updateSpaceSettings, type LabelResult } from '../../api';
import type { SpaceSettings } from '../../../../src/space-settings';
import { holdReload } from '../../updated';
import { useActive, type Space } from '../data';
import { Loading } from '../ui';
import { stillThere, why } from './space';

const CHOICES = [
  { key: 'autoLabel', label: 'Summaries', about: 'Writes a short summary, says what kind of document it is, and suggests a name. What people wrote themselves is kept.' },
  { key: 'extractEntities', label: 'Facts for Memory', about: 'Finds the people, companies and places in a document and what it says about them. They are suggestions until someone accepts them.' },
] as const;
type Key = (typeof CHOICES)[number]['key'];

/** Every file under the space's top folder, a few hundred at a time: one request takes no more. */
async function all(ask: (after?: string) => Promise<LabelResult>, told: (queued: number) => void) {
  let after: string | undefined;
  do {
    const page = await ask(after);
    told(page.queued);
    // A page without a place to go on from is the last, whatever else it says.
    after = page.more && page.next !== after ? page.next : undefined;
  } while (after);
}

/** Whether a model reads what comes into the space, and a way to read what was there before. */
export function Reading({ space }: { space: Space }) {
  const { slug } = space.site;
  const active = useActive();
  const [settings, setSettings] = useState<SpaceSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [said, say] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  useEffect(() => {
    if (!active) return;
    let left = false;
    void stillThere(slug)
      .then(() => getSpaceSettings(slug))
      .then(
        (now) => !left && setSettings(now),
        (e) => !left && setError(why(e)),
      );
    return () => void (left = true);
  }, [active, slug]);

  async function work(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    say('');
    const letGo = holdReload();
    try {
      await stillThere(slug);
      await task();
    } catch (e) {
      if (alive.current) setError(why(e));
    } finally {
      letGo();
      if (alive.current) setBusy(false);
    }
  }
  const turn = (key: Key, on: boolean) => {
    const before = settings;
    setSettings((was) => was && { ...was, [key]: on || undefined });
    void work(async () => {
      try {
        // On what is there now: the server takes the whole of it, and someone may have changed the rest.
        const now = await getSpaceSettings(slug);
        setSettings(await updateSpaceSettings({ ...now, [key]: on || undefined }, slug));
        say('Saved.');
      } catch (e) {
        setSettings(before);
        throw e;
      }
    });
  };
  const readAll = () =>
    work(async () => {
      const counts = { autoLabel: 0, extractEntities: 0 };
      if (settings?.autoLabel) await all((after) => labelWithAi({ folderId: 'root', ...(after ? { after } : {}) }, slug), (n) => (counts.autoLabel += n));
      if (settings?.extractEntities) await all((after) => extractEntities({ folderId: 'root', ...(after ? { after } : {}) }, slug), (n) => (counts.extractEntities += n));
      const most = Math.max(counts.autoLabel, counts.extractEntities);
      say(most ? `Reading ${most === 1 ? '1 document' : `${most} documents`}. Follow it in Activity.` : 'Every document here has been read.');
    });

  const on = !!(settings?.autoLabel || settings?.extractEntities);
  return (
    <section aria-labelledby="space-reading" className="panel space-reading">
      <h3 id="space-reading">Reading documents</h3>
      <p className="muted">A model on Cloudflare gets the text of each document that comes in, up to about 20 pages.</p>
      {settings
        ? CHOICES.map(({ key, label, about }) => (
            <div key={key}>
              <wa-switch checked={!!settings[key]} disabled={busy} aria-describedby={'reading-' + key} onChange={(e: Event) => turn(key, (e.currentTarget as HTMLInputElement).checked)}>
                {label}
              </wa-switch>
              <p id={'reading-' + key} className="muted">
                {about}
              </p>
            </div>
          ))
        : !error && <Loading as="rows" rows={2}>Loading what is read here…</Loading>}
      {on && (
        <div className="actions">
          <wa-button size="small" appearance="outlined" disabled={busy} onClick={readAll}>
            Read documents already here
          </wa-button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <p role="status">{busy ? 'Working…' : said}</p>
    </section>
  );
}
