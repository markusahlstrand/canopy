/** Said over a view that could not reach the server and is showing what this device holds. */
import type { ReactNode } from 'react';
import { Button } from '@canopy/ui';

export function SavedCopyNote({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return <div role="status" className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
    <span className="min-w-0 flex-1">Couldn’t reach the server. {children}</span>
    <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button>
  </div>;
}
