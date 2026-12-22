/** How long a finger rests before it means the menu, and how far it may drift meanwhile. */
const REST_MS = 480;
const DRIFT = 10;

/**
 * A finger held still asks for the menu of what is under it, as a right-click does: whatever answers `contextmenu`
 * answers both. Android sends that event by itself and iOS does not, so it is sent here where it has not come.
 * What a held finger opened is not also tapped when it lifts.
 */
export function followHolds() {
  let press: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined;
  /** This press has opened a menu: nothing more comes of it. */
  let spent = false;
  const stop = () => {
    clearTimeout(press?.timer);
    press = undefined;
  };
  const kill = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const options = { capture: true, passive: true };
  addEventListener(
    'pointerdown',
    (event) => {
      stop();
      spent = false;
      if (event.pointerType !== 'touch' || !event.isPrimary) return;
      const target = event.composedPath()[0];
      if (!(target instanceof Element) || target.closest('input, textarea, select, [contenteditable]')) return;
      const { clientX, clientY } = event;
      const ask = () => {
        stop();
        const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX, clientY });
        if (target.isConnected && !target.dispatchEvent(menu)) {
          spent = true;
          navigator.vibrate?.(8);
        }
      };
      press = { x: clientX, y: clientY, timer: setTimeout(ask, REST_MS) };
    },
    options,
  );
  addEventListener('pointermove', (e) => press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > DRIFT && stop(), options);
  for (const type of ['pointerup', 'pointercancel', 'scroll']) addEventListener(type, stop, options);
  addEventListener(
    'contextmenu',
    (event) => {
      if (!event.isTrusted) return;
      if (spent) kill(event);
      else stop();
    },
    true,
  );
  addEventListener('click', (event) => spent && event.isTrusted && ((spent = false), kill(event)), true);
}
