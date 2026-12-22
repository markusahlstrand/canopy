import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import type WaButton from '@awesome.me/webawesome/dist/components/button/button.js';
import type WaDropdown from '@awesome.me/webawesome/dist/components/dropdown/dropdown.js';
import './style.css';

export type MenuItem = {
  value: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  /** One of a choice, and whether it is the one made. */
  checked?: boolean;
  /** Set off from those above. */
  divided?: boolean;
  /** Takes something away. */
  danger?: boolean;
  /** The key that does the same without the menu, as `KeyboardEvent.key` has it. `Shift+N` with shift. */
  keys?: string;
  /** Wanted often: one of the large buttons at the top of the sheet a phone shows. */
  quick?: boolean;
};

const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const drawn: Record<string, string> = { Delete: mac ? '⌫' : 'Del', Enter: '↵' };
const keysOf = (keys: string) => drawn[keys] ?? keys.replace('Shift+', '⇧');
/** Whether something is being typed in, where a letter is a letter. */
const typing = (event: KeyboardEvent) => {
  const at = event.composedPath()[0];
  return at instanceof HTMLElement && (at.isContentEditable || at.matches('input:not([type=checkbox]), textarea, select'));
};
/** The choice a key stands for, if any of these has it and may be used. */
export function pressed(items: readonly MenuItem[], event: KeyboardEvent): MenuItem | undefined {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || typing(event)) return undefined;
  const key = event.key === 'Backspace' ? 'Delete' : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  const keys = (event.shiftKey ? 'Shift+' : '') + key;
  return items.find((item) => item.keys === keys && !item.disabled);
}

const COARSE = '(pointer: coarse)';
const watch = (notify: () => void) => {
  const query = matchMedia(COARSE);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
/** Whether this is used with a finger: menus are then a sheet from below. */
export const useTouch = () => useSyncExternalStore(watch, () => matchMedia(COARSE).matches);

const choices = (items: readonly MenuItem[]) =>
  items.map((item) => (
    <Fragment key={item.value}>
      {item.divided && <wa-divider />}
      <wa-dropdown-item
        value={item.value}
        disabled={item.disabled || undefined}
        type={item.checked === undefined ? undefined : 'checkbox'}
        checked={item.checked}
        variant={item.danger ? 'danger' : undefined}
        aria-keyshortcuts={item.keys}
      >
        {item.icon && <span slot="icon">{item.icon}</span>}
        {item.label}
        {item.keys && <span slot="details" aria-hidden data-keys={keysOf(item.keys)} />}
      </wa-dropdown-item>
    </Fragment>
  ));
const chosen = (event: Event) => {
  const item = (event as CustomEvent<{ item: HTMLElement & { value?: string; type?: string; checked?: boolean } }>).detail.item;
  // Choosing the one that is on toggles its mark off, and nothing changes to put it back.
  if (item.type === 'checkbox') item.checked = true;
  return item.value ?? '';
};

function Sheet({ items, label, about, onSelect, onClose }: { items: readonly MenuItem[]; label: string; about?: string; onSelect: (value: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = box.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const quick = items.filter((item) => item.quick).slice(0, 4);
  // One or two alone are no row of buttons.
  const top = quick.length > 2 ? quick : [];
  const button = (item: MenuItem, line: boolean) => (
    <button
      key={item.value}
      type="button"
      role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={item.checked}
      className={line ? 'line' : undefined}
      data-divided={(line && item.divided) || undefined}
      data-danger={item.danger || undefined}
      disabled={item.disabled}
      aria-disabled={item.disabled || undefined}
      onClick={() => {
        // Closed first: what opens next has to be on top, and focus goes back there after it.
        box.current?.close();
        onSelect(item.value);
      }}
    >
      {item.icon}
      {item.label}
      {line && item.checked && <Check className="mark" aria-hidden />}
    </button>
  );
  // On the page itself: inside a row, a tap here would be a tap on the row too.
  return createPortal(
    <dialog ref={box} className="menu-sheet" aria-label={label} onClose={onClose} onClick={(e) => e.target === e.currentTarget && box.current?.close()}>
      <div className="handle" aria-hidden />
      {about && <h2>{about}</h2>}
      <div role="menu" aria-label={label}>
        {!!top.length && (
          <div className="quick" role="presentation">
            {top.map((item) => button(item, false))}
          </div>
        )}
        {items.filter((item) => !top.includes(item)).map((item) => button(item, true))}
      </div>
    </dialog>,
    document.body,
  );
}

/**
 * A button with a menu: wa-dropdown with wa-dropdown-item, and a sheet from below for a finger.
 * The trigger needs a name that a screen reader can read, so icon-only triggers pass
 * visually hidden text as children.
 */
export function Menu({
  items,
  onSelect,
  children,
  triggerRef,
  variant = 'neutral',
  appearance,
  caret = false,
  placement = 'bottom-end',
  className,
  size,
  about,
}: {
  items: MenuItem[];
  onSelect: (value: string, trigger: HTMLElement | null) => void;
  children: ReactNode;
  triggerRef?: RefObject<WaButton | null>;
  variant?: WaButton['variant'];
  appearance?: WaButton['appearance'];
  caret?: boolean;
  placement?: WaDropdown['placement'];
  className?: string;
  size?: WaButton['size'];
  /** What the menu is for, written at the top of the sheet. */
  about?: string;
}) {
  const menu = useRef<WaDropdown>(null);
  const own = useRef<WaButton>(null);
  const trigger = triggerRef ?? own;
  const touch = useTouch();
  const [sheet, openSheet] = useState(false);
  const shown = items.length > 0;
  const latest = useRef(onSelect);
  latest.current = onSelect;
  useEffect(() => {
    const element = menu.current;
    if (!element) return;
    const select = (event: Event) => latest.current(chosen(event), trigger.current);
    element.addEventListener('wa-select', select);
    return () => element.removeEventListener('wa-select', select);
  }, [trigger, shown, touch]);
  if (!shown) return null;
  const button = (
    <wa-button
      slot={touch ? undefined : 'trigger'}
      ref={(e) => void (trigger.current = e)}
      variant={variant}
      appearance={appearance}
      size={size}
      with-caret={caret || undefined}
      onClick={touch ? () => openSheet(true) : undefined}
    >
      {children}
    </wa-button>
  );
  return (
    <span className={className}>
      {touch ? (
        button
      ) : (
        <wa-dropdown ref={(e) => void (menu.current = e)} placement={placement}>
          {button}
          {choices(items)}
        </wa-dropdown>
      )}
      {sheet && (
        <Sheet
          items={items}
          label={trigger.current?.textContent?.trim() || 'Menu'}
          about={about}
          onSelect={(value) => onSelect(value, trigger.current)}
          onClose={() => openSheet(false)}
        />
      )}
    </span>
  );
}

/** The same menu at a point, for a right-click or a held finger. It opens as it appears and is gone once it closes. */
export function PointMenu(props: {
  items: MenuItem[];
  at: { x: number; y: number };
  label: string;
  about?: string;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  // As it was opened: a mouse plugged in meanwhile does not move it.
  const [touch] = useState(() => matchMedia(COARSE).matches);
  return touch ? <Sheet {...props} /> : <AtPoint {...props} />;
}
function AtPoint({ items, at, label, onSelect, onClose }: Parameters<typeof PointMenu>[0]) {
  const menu = useRef<WaDropdown>(null);
  const latest = useRef({ onSelect, onClose });
  latest.current = { onSelect, onClose };
  useEffect(() => {
    const element = menu.current!;
    const select = (event: Event) => latest.current.onSelect(chosen(event));
    const hidden = (event: Event) => {
      if (event.target === element) latest.current.onClose();
    };
    element.addEventListener('wa-select', select);
    element.addEventListener('wa-after-hide', hidden);
    let gone = false;
    void element.updateComplete.then(async () => {
      const trigger = element.querySelector<WaButton>('[slot=trigger]')!;
      await trigger.updateComplete;
      if (gone) return;
      // Keys are the menu's from the start: left on the row, an early Escape would clear the selection instead.
      trigger.focus();
      element.open = true;
    });
    return () => {
      gone = true;
      element.removeEventListener('wa-select', select);
      element.removeEventListener('wa-after-hide', hidden);
    };
  }, []);
  return (
    <span className="point-menu" style={{ left: at.x, top: at.y }}>
      <wa-dropdown ref={(e) => void (menu.current = e)} placement="bottom-start">
        <wa-button slot="trigger" appearance="plain" tabIndex={-1}>
          <span className="sr-only">{label}</span>
        </wa-button>
        {choices(items)}
      </wa-dropdown>
    </span>
  );
}

type Point = { x: number; y: number; from: HTMLElement | null };
/**
 * A right-click menu for things drawn by React: `menu.open(event, items…)` from `onContextMenu`, and `menu.drawn` on the
 * page. `T` is what it was opened on.
 */
export function useMenuAt<T>(draw: (on: T) => { items: MenuItem[]; label: string; about?: string; onSelect: (value: string, from: HTMLElement | null) => void }) {
  const [open, set] = useState<Point & { on: T }>();
  const it = open && draw(open.on);
  return {
    open(event: { clientX: number; clientY: number; preventDefault: () => void }, on: T, from: HTMLElement | null) {
      if (!draw(on).items.length) return;
      event.preventDefault();
      set({ on, from, x: event.clientX, y: event.clientY });
    },
    drawn: open && it && (
      <PointMenu
        key={`${open.x} ${open.y}`}
        items={it.items}
        at={open}
        label={it.label}
        about={it.about}
        onSelect={(value) => it.onSelect(value, open.from)}
        onClose={() => {
          set(undefined);
          giveBack(open.from);
        }}
      />
    ),
  };
}
/** Once a menu has left the page, which drops focus: back to where it was, unless a choice took it elsewhere. */
export function giveBack(to: HTMLElement | null) {
  setTimeout(() => {
    const at = document.activeElement;
    if (!at || at === document.body || at.closest('.point-menu')) to?.focus();
  });
}
