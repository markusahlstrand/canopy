import { SpaceStyleFields } from './space-style-fields';
import type { SpaceSettings } from '../../src/space-settings';
import { Button, Input, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@canopy/ui';
import { useCreateSpace } from './create-space-flow';
/**
 * The dialog over the shared create-space flow ({@link useCreateSpace}), which owns the requests, and polling. Everything it reports sits outside the scrolling form, where it cannot be missed.
 */
export function CreateSpaceDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (slug: string) => void }) {
  const flow = useCreateSpace({ open, onCreated });
  const { request, busy, locked, name } = flow;
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value); }}>
    <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[480px]">
      <DialogHeader className="px-5 pt-5">
        <DialogTitle>Create a space</DialogTitle>
        <DialogDescription>A shared place for a family, team, or project. You’ll be its owner.</DialogDescription>
      </DialogHeader>
      <form id="create-space" onSubmit={event => { event.preventDefault(); flow.submit(); }} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
        <section className="space-y-2">
          <label htmlFor="space-name" className="text-xs font-medium text-muted-foreground">Space name</label>
          <Input id="space-name" autoFocus maxLength={100} placeholder="Space name (e.g. Family)" value={name}
            disabled={locked}
            onChange={event => flow.rename(event.target.value)} />
          <SpaceStyleFields icon={flow.icon} color={flow.color} disabled={locked} onIcon={icon => flow.setIcon(icon as SpaceSettings['icon'])} onColor={color => flow.setColor(color as SpaceSettings['color'])} />
        </section>
        <section className="space-y-1 rounded-lg border border-dashed p-3">
          <h3 className="text-sm font-medium">People, files and plugins</h3>
          <p className="text-xs text-muted-foreground">After the space opens, invite members, choose plugins for everyone, or connect a source, in its settings.</p>
        </section>
      </form>
      <div className="shrink-0 space-y-2 border-t px-5 py-3 empty:hidden">
        {flow.checking ? <p role="status" className="text-sm text-muted-foreground">Checking previous space requests…</p> : null}
        {flow.error ? <p role="alert" className="text-sm text-destructive">{flow.error} Your creation request can still complete; check its status before starting another.</p> : null}
        {flow.statusMissing ? <p role="status" className="text-sm text-muted-foreground">The latest status did not include this request. It may still complete; Canopy will keep checking.</p> : null}
        {flow.checkFailed ? <Button type="button" variant="outline" onClick={flow.retryCheck}>Retry status check</Button> : null}
        {flow.progress ? <p role={request?.status === 'failed' ? 'alert' : 'status'} className="rounded-lg bg-muted px-3 py-2 text-sm">{flow.progress}</p> : null}
        {flow.stalled ? <div className="space-y-2 text-sm"><p>{flow.stalledAdvice}</p><Button type="button" variant="outline" onClick={flow.startDifferent}>Start a different space</Button></div> : null}
      </div>
      <DialogFooter className="border-t px-5 py-3">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Close</Button>
        <Button type="submit" form="create-space" disabled={flow.submitDisabled}>{flow.submitLabel}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
