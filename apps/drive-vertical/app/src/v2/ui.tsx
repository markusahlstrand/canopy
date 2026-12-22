import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { navigate } from './route';
import { useSlot } from './slots';
import { useActive, type Change, type Queue, type Space } from './data';
export { Loading, Pending } from './loading';

/** The page's primary action, shown beside its title while the section is active. */
export function PageActions({ children }: { children: ReactNode }) {
  const active = useActive();
  const target = useSlot('page-actions');
  return active && target ? createPortal(children, target) : null;
}
/** The page's own heading: in the top bar where there is room for it, and otherwise where it stands. */
export function PageHeading({ children }: { children: ReactNode }) {
  const active = useActive();
  const target = useSlot('page-heading');
  return active && target ? createPortal(children, target) : children;
}
export function Empty({ children }: { children: ReactNode }) {
  return <p className="row muted">{children}</p>;
}
export function Unavailable() {
  return (
    <p className="row">
      This section isn’t available in v2 yet. <a href="/">Open Canopy v1</a>
    </p>
  );
}
/** A link to another place in v2. A click with a modifier opens it where the browser would. */
export function SectionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(e.currentTarget.href);
      }}
    >
      {children}
    </a>
  );
}
export function SpaceLabel({ space }: { space: Space }) {
  return <small>{space.site.name}</small>;
}
export function ReadError({ space, name, error }: { space: Space; name: string; error?: string }) {
  if (!error) return null;
  return (
    <wa-callout variant="warning">
      {space.site.name} · {name} · {error}{' '}
      <wa-button size="small" onClick={space.refresh}>
        Refresh
      </wa-button>
    </wa-callout>
  );
}

export function WriteStatus<C extends Change>({
  queue,
  disabled,
  edit,
}: {
  queue: Queue<C>;
  disabled?: boolean;
  edit?: (c: C) => ReactNode;
}) {
  const s = queue;
  return (
    <>
      {[...s.pending.values()].map((c) =>
        c.error ? (
          <wa-callout key={c.id} variant="danger" role="alert">
            <div className="tools">
              <span>
                {s.site.name} · {c.title} · {c.error}
              </span>
              <div className="tools">
                {!c.refusal ? (
                  <wa-button size="small" disabled={disabled} onClick={() => queue.send(c)}>
                    Retry
                  </wa-button>
                ) : (
                  (c.refusal === 400 || c.refusal === 422) && edit?.(c)
                )}
                <wa-button size="small" onClick={() => s.discard(c.id)}>
                  Discard
                </wa-button>
              </div>
            </div>
          </wa-callout>
        ) : (
          <div className="row" role="status" key={c.id}>
            <wa-spinner />
            {c.title} · Saving to {s.site.name}
          </div>
        ),
      )}
    </>
  );
}

type ModalProps = { title: string; onClose: () => void; children: ReactNode };
/** A dialog over the page, closed by Escape or its Close button. `small`: one question, with its answers at the end instead. */
export function Modal({ title, onClose, children, panel, small }: { panel?: boolean; small?: boolean } & ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const active = useActive();
  useEffect(() => {
    const dialog = ref.current!;
    if (active) dialog.showModal();
    return () => dialog.close();
  }, [active]);
  return (
    <dialog
      ref={ref}
      className={panel ? 'side-panel' : small ? 'small' : ''}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {small ? (
        <h2>{title}</h2>
      ) : (
        <div className="tools">
          <strong>{title}</strong>
          <wa-button size="small" onClick={onClose}>
            Close
          </wa-button>
        </div>
      )}
      {children}
    </dialog>
  );
}
export function SidePanel(props: ModalProps) {
  return <Modal {...props} panel />;
}
export function Confirm({
  onConfirm,
  confirm = 'Confirm',
  disabled,
  ...props
}: ModalProps & { onConfirm: () => void; confirm?: string; disabled?: boolean }) {
  return (
    <Modal {...props} small>
      {props.children}
      <div className="dialog-actions">
        <wa-button onClick={props.onClose}>Cancel</wa-button>
        <wa-button variant="danger" disabled={disabled} onClick={onConfirm}>
          {confirm}
        </wa-button>
      </div>
    </Modal>
  );
}
