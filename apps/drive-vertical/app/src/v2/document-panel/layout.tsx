import { lazy, Suspense, useEffect, type CSSProperties, type ReactNode } from 'react';
import { PREVIEW_WIDTH_VAR, clampPreviewWidth, usePreviewWidth } from '../../preview-resize';
import { Loading } from '../loading';
import { PageGuard } from '../page-guard';
import { fetched } from '../../updated';
import { useDocPanel } from './context';
import { useNarrow } from './narrow';
import { useLocation } from '../route';
import { closeTask, readTask, taskKey } from '../tasks/open';
import './panel.css';

// The panel's code (the viewers, the preview) is fetched when the first document is opened.
const Panel = lazy(fetched(() => import('./panel')));
const TaskPanel = lazy(fetched(() => import('../tasks/panel')));

/**
 * The page with the open document, or the open task, beside it. Wide: the page keeps its place and its width gives way,
 * or, expanded, the panel lies over it and the page stays as it was underneath.
 * Narrow: the panel covers the screen, and what is behind it can neither be reached nor scrolled.
 */
export function PanelLayout({ children }: { children: ReactNode }) {
  const panel = useDocPanel();
  // A document lies in front of the task it was opened from.
  const doc = !!panel?.target;
  const task = readTask(useLocation().query);
  const open = doc || !!task;
  const [width] = usePreviewWidth();
  const small = useNarrow();
  const covering = small && open;
  useEffect(() => {
    document.documentElement.classList.toggle('doc-cover', covering);
    const behind = [
      document.getElementById('page'),
      // But for the notifications in the corner, which are shown above the panel.
      ...Array.from(document.querySelectorAll('canopy-app-shell > :not(.split, .corner-notes)')),
    ];
    for (const element of behind) if (element) (element as HTMLElement).inert = covering;
    // The shell's own menu button is in its shadow DOM, which the loop above cannot reach.
    const shell = document.querySelector<HTMLElement & { covered: boolean }>('canopy-app-shell');
    if (shell) shell.covered = covering;
    return () => {
      if (shell) shell.covered = false;
      document.documentElement.classList.remove('doc-cover');
      for (const element of behind) if (element) (element as HTMLElement).inert = false;
    };
  }, [covering]);
  /** The panel's place while, or instead of, its code. */
  const shell = (children: ReactNode, busy?: boolean) => (
    <aside
      className="documents doc-panel"
      aria-label={doc ? 'Document' : 'Task'}
      aria-busy={busy}
      style={{ [PREVIEW_WIDTH_VAR]: clampPreviewWidth(width) + 'px' } as CSSProperties}
    >
      <div className="doc-body">{children}</div>
    </aside>
  );
  const opening = shell(<Loading as="detail">{doc ? 'Loading document…' : 'Loading task…'}</Loading>, true);
  return (
    <div className="split" data-full={(doc && !small && panel?.mode === 'full') || undefined}>
      {children}
      {open && (
        <PageGuard
          what={doc ? 'document' : 'task'}
          resetKey={doc ? panel.target!.space + ' ' + panel.target!.fileId : taskKey(task!)}
          waiting={opening}
          // Narrow, the panel covers the screen, so there must be a way out of it.
          frame={(message) =>
            shell(
              <>
                <div>
                  <wa-button size="small" appearance="outlined" onClick={() => (doc ? panel.close() : closeTask())}>
                    Close
                  </wa-button>
                </div>
                {message}
              </>,
            )
          }
        >
          <Suspense fallback={opening}>
            {doc ? <Panel /> : <TaskPanel spaces={panel!.spaces} target={task!} />}
          </Suspense>
        </PageGuard>
      )}
    </div>
  );
}
