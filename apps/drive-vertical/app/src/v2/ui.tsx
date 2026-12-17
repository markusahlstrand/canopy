import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useActive, type Change, type Queue, type Space } from './data';

/** The page's primary action, shown beside its title while the section is active. */
export function PageActions({ children }: { children: ReactNode }) {
  const active = useActive();
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => setTarget(active ? document.getElementById('page-actions') : null), [active]);
  return target ? createPortal(children, target) : null;
}
export function Loading({ children = 'Loading…' }: { children?: ReactNode }) {
  return <p role="status">{children}</p>;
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
function Modal({ title, onClose, children, panel }: { panel?: boolean } & ModalProps) {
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
      className={panel ? 'side-panel' : ''}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="tools">
        <strong>{title}</strong>
        <wa-button size="small" onClick={onClose}>
          Close
        </wa-button>
      </div>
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
  ...props
}: ModalProps & { onConfirm: () => void; confirm?: string }) {
  return (
    <Modal {...props}>
      {props.children}
      <div className="tools">
        <wa-button onClick={props.onClose}>Cancel</wa-button>
        <wa-button variant="danger" onClick={onConfirm}>
          {confirm}
        </wa-button>
      </div>
    </Modal>
  );
}
