import { Search } from 'lucide-react';
import { isApple, shortcutOf } from './shortcut';
import './style.css';

export const apple = isApple();
const shortcut = shortcutOf(apple);

/** The way in for a mouse, a thumb, and whoever has not learned the keys yet. */
export function SearchButton({ onOpen, compact, slot }: { onOpen?: () => void; compact?: boolean; slot?: string }) {
  return (
    <button
      type="button"
      slot={slot}
      className={compact ? 'open-palette compact' : 'open-palette'}
      aria-label="Search or ask"
      aria-keyshortcuts={shortcut.aria}
      aria-haspopup="dialog"
      disabled={!onOpen}
      onClick={onOpen}
    >
      <Search size={compact ? 20 : 16} aria-hidden />
      {!compact && (
        <>
          <span>Search or ask</span>
          <kbd aria-hidden>{shortcut.label}</kbd>
        </>
      )}
    </button>
  );
}
