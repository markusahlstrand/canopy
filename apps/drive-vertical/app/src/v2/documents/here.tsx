import { useEffect, useRef } from 'react';
import { FolderPlus, RefreshCw, Upload } from 'lucide-react';
import { pressed, useMenuAt, type MenuItem } from '../menu';
import { useFolder } from '../new/target';
import { useActive, type Space } from '../data';

const icon = { size: 16, 'aria-hidden': true } as const;
/** What has a menu, or a press, of its own. */
const TAKEN = 'a, button, input, textarea, select, dialog, tr, wa-button, wa-dropdown, wa-callout, [role=dialog], [contenteditable]';

/** The menu of the folder's empty space, and the keys for what it offers. Goes inside the space it is for. */
export function Here({ space, name }: { space: Space; name: string }) {
  const folder = useFolder();
  const active = useActive();
  const mark = useRef<HTMLSpanElement>(null);
  const items: MenuItem[] = [
    ...(folder?.newFolder ? [{ value: 'folder', label: 'New folder', icon: <FolderPlus {...icon} />, keys: 'Shift+N' }] : []),
    ...(folder?.upload ? [{ value: 'upload', label: 'Upload files', icon: <Upload {...icon} />, keys: 'U' }] : []),
    { value: 'refresh', label: 'Refresh', icon: <RefreshCw {...icon} />, divided: !!(folder?.newFolder || folder?.upload) },
  ];
  const act = (value: string) => {
    if (value === 'folder') folder?.newFolder?.(null);
    else if (value === 'upload') folder?.upload?.();
    else space.refresh();
  };
  const menu = useMenuAt<true>(() => ({ items, label: 'Actions here', about: name, onSelect: act }));
  const latest = useRef({ items, act, menu });
  latest.current = { items, act, menu };
  useEffect(() => {
    const zone = mark.current?.parentElement;
    if (!active || !zone) return;
    const asked = (event: MouseEvent) => {
      const at = event.composedPath();
      const inner = at.slice(0, at.indexOf(zone));
      if (event.defaultPrevented || inner.some((n) => n instanceof Element && n.matches(TAKEN)) || getSelection()?.toString()) return;
      latest.current.menu.open(event, true, null);
    };
    const key = (event: KeyboardEvent) => {
      // Something in front has the keys.
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const choice = pressed(latest.current.items, event);
      if (!choice) return;
      event.preventDefault();
      latest.current.act(choice.value);
    };
    zone.addEventListener('contextmenu', asked);
    addEventListener('keydown', key);
    return () => {
      zone.removeEventListener('contextmenu', asked);
      removeEventListener('keydown', key);
    };
  }, [active]);
  return (
    <>
      <span ref={mark} hidden />
      {menu.drawn}
    </>
  );
}
