import { useState } from 'react';
import { extractEntities, labelWithAi, type LabelResult } from '../../api';
import type { Space } from '../data';
import { Loading } from '../ui';
import { useWork, type Settings } from './use-settings';

const CHOICES = [
  { key: 'autoLabel', label: 'Summaries', about: 'Writes a short summary, says what kind of document it is, and suggests a name. What people wrote themselves is kept.' },
  { key: 'extractEntities', label: 'Facts for Memory', about: 'Finds the people, companies and places in a document and what it says about them. They are suggestions until someone accepts them.' },
] as const;
type Key = (typeof CHOICES)[number]['key'];

/** Every file under the space's top folder, a few hundred at a time: one request takes no more. */
async function all(ask: (after?: string) => Promise<LabelResult>) {
  let after: string | undefined;
  let queued = 0;
  do {
    const page = await ask(after);
    queued += page.queued;
    // A page without a place to go on from is the last, whatever else it says.
    after = page.more && page.next !== after ? page.next : undefined;
  } while (after);
  return queued;
}
/** Has a model read the space's documents: those it has not read, or all of them `again`. */
export const readDocuments = (slug: string, again = false) =>
  all((after) => labelWithAi({ folderId: 'root', ...(again ? { relabel: true } : {}), ...(after ? { after } : {}) }, slug));
export const underWay = (n: number) => `Reading ${n === 1 ? '1 document' : `${n} documents`}. Follow it in Activity.`;

/** Whether a model reads what comes into the space, and a way to read what was there before. */
export function Reading({ space, settings, unread, change }: { space: Space } & Settings) {
  const { slug } = space.site;
  const { busy, error, said, work } = useWork(slug);
  /** As it will be, while that is being saved. */
  const [next, expect] = useState<{ key: Key; on: boolean }>();
  const turn = (key: Key, on: boolean) => {
    expect({ key, on });
    void work(async () => {
      await change((now) => ({ ...now, [key]: on || undefined }));
      return 'Saved.';
    }).finally(() => expect(undefined));
  };
  const readAll = () =>
    work(async () => {
      const labelled = settings?.autoLabel ? await readDocuments(slug) : 0;
      const extracted = settings?.extractEntities ? await all((after) => extractEntities({ folderId: 'root', ...(after ? { after } : {}) }, slug)) : 0;
      const most = Math.max(labelled, extracted);
      return most ? underWay(most) : 'Every document here has been read.';
    });

  const on = !!(settings?.autoLabel || settings?.extractEntities);
  return (
    <section aria-labelledby="space-reading" className="panel space-reading">
      <h3 id="space-reading">Reading documents</h3>
      <p className="muted">A model on Cloudflare gets the text of each document that comes in, up to about 20 pages.</p>
      {settings
        ? CHOICES.map(({ key, label, about }) => (
            <div key={key}>
              <wa-switch
                checked={next?.key === key ? next.on : !!settings[key]}
                disabled={busy}
                aria-describedby={'reading-' + key}
                onChange={(e: Event) => turn(key, (e.currentTarget as HTMLInputElement).checked)}
              >
                {label}
              </wa-switch>
              <p id={'reading-' + key} className="muted">
                {about}
              </p>
            </div>
          ))
        : !unread && <Loading as="rows" rows={2}>Loading what is read here…</Loading>}
      {on && (
        <div className="actions">
          <wa-button size="small" appearance="outlined" disabled={busy} onClick={readAll}>
            Read documents already here
          </wa-button>
        </div>
      )}
      {(error || unread) && <p role="alert">{error || unread}</p>}
      <p role="status">{busy ? 'Working…' : said}</p>
    </section>
  );
}
