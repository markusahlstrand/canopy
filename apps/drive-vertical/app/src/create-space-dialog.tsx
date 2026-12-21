import { SpaceStyleFields } from './space-style-fields';
import type { SpaceSettings } from '../../src/space-settings';
import { Button, Input, Icon, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@canopy/ui';
import { A3docMfaStep, LoginFormFields } from './source-settings';
import { STORAGE_CHOICES, useCreateSpace, type StorageChoice } from './create-space-flow';
/**
 * The dialog over the shared create-space flow ({@link useCreateSpace}), which owns the requests, polling and
 * connecting. Everything it reports sits outside the scrolling form, where it cannot be missed.
 */
export function CreateSpaceDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (slug: string) => void }) {
  const flow = useCreateSpace({ open, onCreated });
  const { storage, request, mfa, connectFailed, connecting, busy, locked, loginLocked, holdingLogin, name } = flow;
  const choice = ({ id, icon, title, detail }: StorageChoice) =>
    <label key={id} className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 has-[:disabled]:cursor-default has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${storage === id ? 'border-primary bg-primary/5' : ''}`}>
      <input type="radio" name="space-storage" value={id} className="sr-only" checked={storage === id} disabled={locked} onChange={() => flow.setStorage(id)}/>
      <Icon name={icon} size={18} className={storage === id ? 'text-primary' : 'text-muted-foreground'} />
      <div><p className="text-sm font-medium">{title}</p><p className="text-xs text-muted-foreground">{detail}</p></div>
    </label>;
  return <Dialog open={open} onOpenChange={value => { if (!busy && !holdingLogin) onOpenChange(value); }}>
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
        <section role="radiogroup" aria-labelledby="space-storage" className="space-y-2">
          <h3 id="space-storage" className="text-xs font-medium text-muted-foreground">Storage</h3>
          {STORAGE_CHOICES.map(choice)}
          {storage !== 'canopy' ? <div role="group" aria-label={storage === 's3' ? 'S3 bucket' : `${flow.sourceName} login`} className="space-y-2 rounded-lg border px-3 py-2.5">
            {mfa ? <A3docMfaStep url={mfa.url} value={mfa.address} disabled={connecting} onChange={address => flow.setMfa({ ...mfa, address })}/>
              : <LoginFormFields value={flow.held} disabled={loginLocked} onChange={flow.setHeld}/>}
          </div> : null}
        </section>
        <section className="space-y-1 rounded-lg border border-dashed p-3">
          <h3 className="text-sm font-medium">People and plugins</h3>
          <p className="text-xs text-muted-foreground">After the space opens, invite members and choose plugins for everyone in its space settings.</p>
        </section>
      </form>
      <div className="shrink-0 space-y-2 border-t px-5 py-3 empty:hidden">
        {flow.checking ? <p role="status" className="text-sm text-muted-foreground">Checking previous space requests…</p> : null}
        {flow.error ? <p role="alert" className="text-sm text-destructive">{flow.error} Your creation request can still complete; check its status before starting another.</p> : null}
        {flow.statusMissing ? <p role="status" className="text-sm text-muted-foreground">The latest status did not include this request. It may still complete; Canopy will keep checking.</p> : null}
        {flow.checkFailed ? <Button type="button" variant="outline" onClick={flow.retryCheck}>Retry status check</Button> : null}
        {flow.progress ? <p role={request?.status === 'failed' ? 'alert' : 'status'} className="rounded-lg bg-muted px-3 py-2 text-sm">{flow.progress}</p> : null}
        {mfa && !connecting ? <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={flow.startAgain}>Start again</Button>
          {connectFailed ? null : <Button type="button" variant="outline" size="sm" onClick={flow.openWithoutLogin}>Open the space without {flow.sourceName}</Button>}
        </div> : null}
        {connectFailed && !connecting ? <div role="alert" className="space-y-2 text-sm"><p className="text-destructive">The space was created, but {flow.sourceName} did not connect: {connectFailed.message}</p><p className="text-muted-foreground">{flow.failedAdvice}</p><Button type="button" variant="outline" onClick={flow.openCreated}>Open the space</Button></div> : null}
        {flow.stalled ? <div className="space-y-2 text-sm"><p>{flow.stalledAdvice}</p><Button type="button" variant="outline" onClick={flow.startDifferent}>Start a different space</Button></div> : null}
      </div>
      <DialogFooter className="border-t px-5 py-3">
        <Button type="button" variant="ghost" disabled={busy || holdingLogin} onClick={() => onOpenChange(false)}>Close</Button>
        <Button type="submit" form="create-space" disabled={flow.submitDisabled}>{flow.submitLabel}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
