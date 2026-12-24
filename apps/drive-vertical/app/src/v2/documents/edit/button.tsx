import { Pencil } from 'lucide-react';
import { useTextDraft } from '../drafts';
import type { Props } from '../about';
import { mayDiscard, setEditing, useEditing, useMayEdit } from './state';

/** Opens the text for writing, where it is text and may be written. */
export function EditButton({ space, file, version, canWrite, onEdit }: Props & { onEdit?: () => void }) {
  const may = useMayEdit(space, file, version, canWrite);
  const [draft] = useTextDraft(space, file.id);
  const editing = useEditing(space, file.id) || !!draft;
  if (!may) return null;
  return (
    <button
      type="button"
      className="icon-button"
      aria-label="Edit"
      title="Edit"
      aria-pressed={editing}
      onClick={() => {
        if (!mayDiscard()) return;
        setEditing(space, file.id, true);
        onEdit?.();
      }}
    >
      <Pencil size={18} aria-hidden />
    </button>
  );
}
