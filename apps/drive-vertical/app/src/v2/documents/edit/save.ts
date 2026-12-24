import { useRef, useState } from 'react';
import { ApiError, fileBodyAsText, saveText, TEXT_EDIT_LIMIT } from '../../../api';
import { holdReload } from '../../../updated';
import type { FileVersion } from '../../api.generated';
import type { Space } from '../../data';
import { why } from '../../settings/why';

/** Someone saved a version in between. Nothing was written: the person says which is to be the newest. */
export type Conflict = { mine: string; theirs: FileVersion; text: string | null };

const deleted = 'This document has been deleted.';

/**
 * Writes text as a new version of a file, only on top of the version it was made from. An answer that never came
 * is settled by looking: if the newest version says what was sent, it was saved.
 */
export function useSaveText(space: Space, fileId: string) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [conflict, setConflict] = useState<Conflict>();
  const lock = useRef(false);
  /** The id of the version it became, or nothing if it was not saved. */
  async function save(text: string, base: string): Promise<string | undefined> {
    if (lock.current) return;
    if (text.length > TEXT_EDIT_LIMIT) return void fail(`This is more than the ${TEXT_EDIT_LIMIT.toLocaleString()} characters that can be saved here.`);
    lock.current = true;
    setBusy(true);
    fail('');
    const letGo = holdReload();
    const { slug } = space.site;
    try {
      const saved = await saveText(fileId, base, text, slug).catch(async (e) => {
        if (!(e instanceof ApiError) || e.status !== 409) throw e;
        const now = await space.client().getFile({ fileId }).catch((gone) => {
          throw (gone as { status?: number })?.status === 404 ? new Error(deleted) : gone;
        });
        if (!now.version || now.version.id === base) throw e;
        const theirs = await fileBodyAsText(fileId, now.version.id, slug).catch(() => null);
        if (theirs && !theirs.truncated && theirs.text === text) return { current_version_id: now.version.id };
        setConflict({ mine: text, theirs: now.version, text: theirs?.truncated ? null : (theirs?.text ?? null) });
        return undefined;
      });
      if (!saved?.current_version_id) return;
      setConflict(undefined);
      space.saved();
      return saved.current_version_id;
    } catch (e) {
      fail(why(e));
    } finally {
      letGo();
      lock.current = false;
      setBusy(false);
      space.refresh();
    }
  }
  return { busy, error, conflict, save, settle: () => setConflict(undefined), clear: () => fail('') };
}
