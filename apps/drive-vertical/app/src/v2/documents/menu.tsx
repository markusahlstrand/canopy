import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import type WaButton from '@awesome.me/webawesome/dist/components/button/button.js';
import type WaDropdown from '@awesome.me/webawesome/dist/components/dropdown/dropdown.js';

export type MenuItem = { value: string; label: string; icon?: ReactNode; disabled?: boolean };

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
      const item = (event as CustomEvent<{ item: HTMLElement & { value?: string } }>).detail.item;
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
          with-caret={caret || undefined}
        >
          {children}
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
