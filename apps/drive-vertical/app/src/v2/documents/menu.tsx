import { Fragment, useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type WaButton from '@awesome.me/webawesome/dist/components/button/button.js';
import type WaDropdown from '@awesome.me/webawesome/dist/components/dropdown/dropdown.js';

export type MenuItem = { value: string; label: string; icon?: ReactNode; disabled?: boolean; /** One of a choice, and whether it is the one made. */ checked?: boolean; /** Set off from those above. */ divided?: boolean };

/**
 * A button with a menu, as main.tsx's account menu: wa-dropdown with wa-dropdown-item.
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
}) {
  const menu = useRef<WaDropdown>(null);
  const own = useRef<WaButton>(null);
  const trigger = triggerRef ?? own;
  const shown = items.length > 0;
  const latest = useRef(onSelect);
  latest.current = onSelect;
  useEffect(() => {
    const element = menu.current;
    if (!element) return;
    const select = (event: Event) => {
      const item = (event as CustomEvent<{ item: HTMLElement & { value?: string; type?: string; checked?: boolean } }>).detail.item;
      // Choosing the one that is on toggles its mark off, and nothing changes to put it back.
      if (item.type === 'checkbox') item.checked = true;
      latest.current(item.value ?? '', trigger.current);
    };
    element.addEventListener('wa-select', select);
    return () => element.removeEventListener('wa-select', select);
  }, [trigger, shown]);
  if (!shown) return null;
  return (
    <span className={className}>
      <wa-dropdown ref={(e) => void (menu.current = e)} placement={placement}>
        <wa-button
          slot="trigger"
          ref={(e) => void (trigger.current = e)}
          variant={variant}
          appearance={appearance}
          size={size}
          with-caret={caret || undefined}
        >
          {children}
        </wa-button>
        {items.map((item) => (
          <Fragment key={item.value}>
            {item.divided && <wa-divider />}
            <wa-dropdown-item value={item.value} disabled={item.disabled || undefined} type={item.checked === undefined ? undefined : 'checkbox'} checked={item.checked}>
              {item.icon && <span slot="icon">{item.icon}</span>}
              {item.label}
            </wa-dropdown-item>
          </Fragment>
        ))}
      </wa-dropdown>
    </span>
  );
}

/** The same menu at a point, for a right-click. It opens as it appears and is gone once it closes. */
export function PointMenu({
  items,
  at,
  label,
  onSelect,
  onClose,
}: {
  items: MenuItem[];
  at: { x: number; y: number };
  label: string;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const menu = useRef<WaDropdown>(null);
  const latest = useRef({ onSelect, onClose });
  latest.current = { onSelect, onClose };
  useEffect(() => {
    const element = menu.current!;
    const select = (event: Event) =>
      latest.current.onSelect((event as CustomEvent<{ item: { value?: string } }>).detail.item.value ?? '');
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
        {items.map((item) => (
          <wa-dropdown-item key={item.value} value={item.value} disabled={item.disabled || undefined}>
            {item.icon && <span slot="icon">{item.icon}</span>}
            {item.label}
          </wa-dropdown-item>
        ))}
      </wa-dropdown>
    </span>
  );
}
