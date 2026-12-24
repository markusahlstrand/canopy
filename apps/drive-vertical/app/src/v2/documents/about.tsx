import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Building2, CalendarDays, ChevronDown, FileText, ListChecks, MapPin, Plus, UserRound, X, type LucideIcon } from 'lucide-react';
import { documentFields, keptEarlier, predicateById, type GraphClaim } from '@canopy/scope-drive/spec/model';
import { isLockedName } from '../../../../src/editable-text';
import { inV1 } from '../../address';
import { fileLink } from '../../file-links';
import { betterName, betterNameSource, originalName } from '../../names';
import { shortDate } from '../../schedule-dates';
import { reads, useRead, type Space } from '../data';
import { useSpaceViews } from '../space-views';
import type { DriveClient } from '../api.generated';
import { Corrections, EditFact, SourceActions, type Receipt } from '../memory/corrections';
import { dateLabel, EntityLink, label } from '../memory/evidence';
import { Identifier } from '../memory/identifier';
import { Loading, ReadError, SectionLink } from '../ui';
import { Access } from './access';
import { ChangeStatus, useChanges } from './changes';
import { abilities } from './abilities';
import { timestamp } from './display';
import { useFileDraft, useKept } from './drafts';
import { humanSize } from '../../human-size';
import { SourceNote } from './source';
import { useWrite } from './write';

export type Props = { space: Space } & Awaited<ReturnType<DriveClient['getFile']>>;
type Details = Awaited<ReturnType<DriveClient['fileDetails']>>;
type Part = Props & { details: Details; writable: boolean };

/** What Canopy knows about a document: what it read, what people wrote about it, and what it is connected to. */
export function About(props: Props) {
  const { space, file, canWrite } = props;
  const fileId = file.id;
  const details = useRead(space, reads.fileDetails({ fileId }));
  const writable = canWrite && !!details.data?.canWrite;
  return (
    <div className="about">
      <ReadError space={space} name="Details" error={details.error} />
      <Readings {...props} />
      {!details.data && details.loading && <Loading as="rows" rows={2}>Loading details…</Loading>}
      {details.data && (
        <>
          <Description {...props} details={details.data} writable={writable} />
          <Tags {...props} details={details.data} writable={writable} />
        </>
      )}
      <Connected {...props} />
      <section aria-labelledby={'file-' + fileId}>
        <h3 id={'file-' + fileId}>File</h3>
        <FileFacts {...props} details={details.data} writable={writable} />
        <Access inherited space={space} id={file.folder_id} />
        {isLockedName(file.name) && (
          <p className="about-v1">
            <a href={inV1(fileLink(fileId, space.site.slug))}>Open with Locked Notes in v1</a>
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * What is under way with it at its source, and what is in the way. Nothing where there is neither.
 * It stands above the preview and the rest: what the person just asked for is told wherever they are.
 */
export function SourceStatus({ space, file, canWrite }: Props) {
  const source = useRead(space, reads.getSource());
  const { data: details, error: failed } = useRead(space, reads.fileDetails({ fileId: file.id }));
  const connection = source.data?.source ?? null;
  const can = abilities({ known: !source.error && !!source.data, canWrite, connection });
  const changes = useChanges(space, !!connection, details?.send?.state === 'sending');
  return (
    <>
      <SourceNote
        space={space}
        fileId={file.id}
        info={source.data}
        writable={canWrite && !!details?.canWrite && !source.error && !failed}
        send={details?.send}
      />
      <ReadError name="Source" space={space} error={source.error} />
      {connection && <ChangeStatus space={space} changes={changes} can={can} only={file.id} />}
    </>
  );
}

/** The few values a person looks a document up for, as they were read from it. */
function Readings({ space, file, version }: Props) {
  const graph = useRead(space, reads.fileGraph({ fileId: file.id }));
  const readings = (!graph.error && version && graph.data?.readings?.filter((r) => r.versionId === version.id)) || [];
  if (!readings.length) return null;
  return (
    <section className="about-readings" aria-label="Read from document">
      <dl>
        {readings.map((r) => (
          <div key={r.id}>
            <dt>{documentFields[r.predicate]}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>
      <details>
        <summary>Not confirmed by a person. See where it says so</summary>
        {readings.map((r) => (
          <p key={r.id}>
            {documentFields[r.predicate]}: {r.quote ? <q>{r.quote}</q> : 'No quote available'}
          </p>
        ))}
      </details>
    </section>
  );
}

function Description({ space, file, details, writable }: Part) {
  const { run, busy, status } = useWrite(space);
  const [edit, set] = useFileDraft(space, file.id, 'details');
  if (!edit || !writable)
    return details.description || writable ? (
      <section aria-label="Description" className="about-description">
        {details.description && <p>{details.description}</p>}
        {writable && (
          <button
            type="button"
            className="text-button"
            onClick={() => set({ description: details.description, labels: details.labels.join('\n'), revision: details.revision })}
          >
            {details.description ? 'Edit description' : 'Add a description'}
          </button>
        )}
      </section>
    ) : null;
  // The tags have their own place, so only what is newer than this text counts as changed elsewhere.
  const stale = details.revision > edit.revision;
  const input = {
    fileId: file.id,
    expectedRevision: edit.revision,
    description: edit.description,
    labels: edit.labels.split('\n').map((l) => l.trim()).filter(Boolean),
  };
  return (
    <section aria-label="Description" className="about-description">
      <label>
        Description
        <textarea disabled={busy} value={edit.description} onChange={(e) => set({ ...edit, description: e.target.value })} />
      </label>
      {stale && !busy && <p role="alert">Changed elsewhere. Cancel to load the latest details.</p>}
      <div className="about-buttons">
        <wa-button
          size="small"
          variant="brand"
          disabled={busy || stale}
          onClick={() => void run(input, (c) => c.updateFileDetails(input), () => set(undefined))}
        >
          Save
        </wa-button>
        <wa-button size="small" disabled={busy} onClick={() => set(undefined)}>
          Cancel
        </wa-button>
      </div>
      {status}
    </section>
  );
}

const MOST_TAGS = 20;
/** The document's labels. Each is saved as it is added or taken away. */
function Tags({ space, file, details, writable }: Part) {
  const { run, busy, status } = useWrite(space);
  const [draft, keep] = useFileDraft(space, file.id, 'details');
  const latest = useRef({ draft, keep });
  latest.current = { draft, keep };
  // As they will be, while that is being saved.
  const [next, expect] = useState<string[]>();
  const [adding, add] = useState(false);
  const [text, set] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const tags = (busy && next) || details.labels;
  if (!writable && !tags.length) return null;
  const save = (labels: string[], done?: () => void) => {
    expect(labels);
    const input = { fileId: file.id, expectedRevision: details.revision, description: details.description, labels };
    void run(
      input,
      async (c) => {
        const saved = await c.updateFileDetails(input);
        // A description being written goes on from here, rather than being called out of date by this.
        const { draft, keep } = latest.current;
        if (draft?.revision === input.expectedRevision && saved?.revision)
          keep({ ...draft, labels: labels.join('\n'), revision: saved.revision });
      },
      done,
    );
  };
  const tag = text.trim();
  const has = tags.some((t) => t.toLowerCase() === tag.toLowerCase());
  const close = () => {
    set('');
    add(false);
    requestAnimationFrame(() => button.current?.focus());
  };
  return (
    <section aria-labelledby={'tags-' + file.id}>
      <h3 id={'tags-' + file.id}>Tags</h3>
      <ul className="tags">
        {tags.map((t) => (
          <li key={t} className="tag">
            {t}
            {writable && (
              <button type="button" aria-label={'Remove tag ' + t} title="Remove" disabled={busy} onClick={() => save(tags.filter((x) => x !== t))}>
                <X size={14} aria-hidden />
              </button>
            )}
          </li>
        ))}
        {writable && !adding && tags.length < MOST_TAGS && (
          <li>
            <button ref={button} type="button" className="tag-add" aria-label="Add a tag" title="Add a tag" onClick={() => add(true)}>
              <Plus size={16} aria-hidden />
              {!tags.length && 'Add a tag'}
            </button>
          </li>
        )}
        {writable && adding && (
          <li>
            <form
              className="tag-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!tag || busy) return;
                if (has) return set('');
                save([...tags, tag], () => set(''));
              }}
            >
              <input
                autoFocus
                aria-label="New tag"
                placeholder="New tag"
                maxLength={100}
                value={text}
                onChange={(e) => set(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return;
                  // The panel would close on it otherwise.
                  e.preventDefault();
                  close();
                }}
                onBlur={() => !text.trim() && add(false)}
              />
              <button type="submit" disabled={!tag || busy}>
                Add
              </button>
            </form>
          </li>
        )}
      </ul>
      {status}
    </section>
  );
}

const ICON: Record<string, LucideIcon> = { Person: UserRound, Organization: Building2, Place: MapPin, document: FileText, date: CalendarDays, task: ListChecks };
function Badge({ kind }: { kind: string }) {
  const Icon = ICON[kind] ?? FileText;
  return (
    <span className="badge" data-kind={kind} aria-hidden>
      <Icon size={18} strokeWidth={1.8} />
    </span>
  );
}
/** One thing the document is connected to: how, and to what. */
function Connection({ kind, how, meta, end, children }: { kind: string; how: ReactNode; meta?: ReactNode; end?: ReactNode; children: ReactNode }) {
  return (
    <div className="connection">
      <Badge kind={kind} />
      <span className="connection-what">
        <small>{how}</small>
        <strong>{children}</strong>
      </span>
      {meta && <small className="connection-meta">{meta}</small>}
      {end}
    </div>
  );
}

function Connected({ space, file, version, canWrite }: Props) {
  const fileId = file.id;
  const graph = useRead(space, reads.fileGraph({ fileId }));
  const tasks = useRead(space, reads.fileTasks({ fileId }));
  const [adding, add] = useState<{ fileId: string; versionId: string }>();
  const [linking, link] = useState(false);
  const receipts = useKept<Receipt>(space, fileId);
  const { run, busy, status } = useWrite(space);
  const editable = canWrite && graph.data?.canWrite && !graph.error && version ? version : undefined;
  const linkable = canWrite && !!tasks.data?.canWrite;
  const claims = graph.data?.claims ?? [];
  const now = claims.filter((c) => (c.status === 'accepted' || c.status === 'suggested') && !keptEarlier(c));
  const past = claims.filter((c) => !now.includes(c));
  const rows = tasks.data?.tasks ?? [];
  const loading = (!graph.data && graph.loading) || (!tasks.data && tasks.loading);
  return (
    <section aria-labelledby={'connected-' + fileId}>
      <h3 id={'connected-' + fileId}>Connected</h3>
      <ReadError space={space} name="Linked tasks" error={tasks.error} />
      <Corrections key={fileId} held={receipts}>
        <ReadError space={space} name="Graph" error={graph.error} />
        {now.map((claim) => (
          <Fact key={claim.id} space={space} claim={claim} writable={!!editable} />
        ))}
        {rows.map((t) => (
          <Connection
            key={t.linkId}
            kind="task"
            how={t.status === 'completed' ? 'Task, done' : 'Task'}
            meta={t.due && shortDate(t.due)}
            end={
              linkable && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label={'Unlink ' + t.title}
                  title="Unlink"
                  disabled={busy}
                  onClick={() => run(t.linkId, (c) => c.unlinkTask({ taskId: t.id, linkId: t.linkId }))}
                >
                  <X size={16} aria-hidden />
                </button>
              )
            }
          >
            <SectionLink href={'/tasks?' + new URLSearchParams({ space: space.site.slug, task: t.id })}>{t.title}</SectionLink>
          </Connection>
        ))}
        {loading && <Loading as="rows" rows={2}>Loading what it is connected to…</Loading>}
        {!loading && !now.length && !rows.length && !graph.error && !tasks.error && <p className="muted">Nothing yet.</p>}
        {past.length > 0 && (
          <details className="about-past">
            <summary>Earlier and rejected ({past.length})</summary>
            {past.map((claim) => (
              <Fact key={claim.id} space={space} claim={claim} writable={!!editable} />
            ))}
          </details>
        )}
        {adding && adding.fileId === fileId ? (
          <EditFact space={space} {...adding} stale={!editable || adding.versionId !== editable.id} close={() => add(undefined)} />
        ) : (
          (editable || linkable) && (
            <div className="about-buttons">
              {editable && (
                <wa-button size="small" appearance="outlined" onClick={() => add({ fileId, versionId: editable.id })}>
                  Add a fact
                </wa-button>
              )}
              {linkable && (
                <wa-button size="small" appearance="outlined" onClick={() => link(!linking)}>
                  {linking ? 'Close' : 'Link a task'}
                </wa-button>
              )}
            </div>
          )
        )}
      </Corrections>
      {linking && linkable && (
        <TaskPicker
          space={space}
          linked={rows.map((t) => t.id)}
          busy={busy}
          link={(ref) => run(['link', ref], (c) => c.linkTask({ taskId: ref, ref: fileId }), () => link(false))}
        />
      )}
      {status}
    </section>
  );
}

const STATUS: Partial<Record<GraphClaim['status'], string>> = { suggested: 'Suggested', rejected: 'Rejected', superseded: 'Replaced' };
/** A fact read from the document. Where it says so, and the ways to correct it, are one click away. */
function Fact({ space, claim, writable }: { space: Space; claim: GraphClaim; writable: boolean }) {
  const [open, set] = useState(false);
  const { subject, object } = claim;
  const predicate = predicateById(claim.predicate);
  const kind = object.kind === 'entity' ? object.entity.type : object.kind === 'value' ? object.valueKind : 'document';
  const name = label(object);
  const byHand = claim.status === 'accepted' && claim.extractedBy.startsWith('manual:');
  return (
    <div className="document-fact">
      <Connection
        kind={kind}
        how={(subject.kind === 'document' ? '' : label(subject) + ' ') + (predicate?.label ?? claim.predicate)}
        meta={keptEarlier(claim) ? 'Was true earlier' : byHand ? 'Added by a person' : STATUS[claim.status]}
        end={
          <button
            type="button"
            className="icon-button"
            aria-expanded={open}
            aria-label={'More about ' + name}
            title="More"
            onClick={() => set(!open)}
          >
            <ChevronDown size={16} aria-hidden />
          </button>
        }
      >
        {object.kind === 'entity' ? <EntityLink space={space} entity={object.entity} /> : name}
      </Connection>
      {open && (
        <div className="fact-more">
          {claim.quote && !predicate?.sensitive && <q>{claim.quote}</q>}
          <small>
            {claim.validTime ? dateLabel(claim.validTime) : 'Document date unknown'} · Recorded {timestamp(claim.ingestTime)} · Version{' '}
            {claim.versionId}
          </small>
          <Identifier space={space} claim={claim} writable={writable && !!claim.editToken} />
          {writable && <SourceActions space={space} claim={claim} />}
        </div>
      )}
    </div>
  );
}

function TaskPicker({ space, linked, busy, link }: { space: Space; linked: string[]; busy: boolean; link: (id: string) => void }) {
  const { data, error } = useRead(space, reads.listTasks({ show: 'open' }));
  const [term, set] = useState('');
  return (
    <div className="task-picker">
      <ReadError space={space} name="Tasks" error={error} />
      <input autoFocus aria-label="Find task" placeholder="Find a task" value={term} onChange={(e) => set(e.target.value)} />
      {data?.canWrite &&
        data.tasks
          .filter((t) => !linked.includes(t.id) && t.title.toLowerCase().includes(term.toLowerCase()))
          .slice(0, 20)
          .map((t) => (
            <wa-button size="small" appearance="plain" disabled={busy} key={t.id} onClick={() => link(t.id)}>
              {t.title}
            </wa-button>
          ))}
    </div>
  );
}

/** A name and a value, with the way to change it. */
function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
function FileFacts({ space, file, version, details, writable }: Props & { details?: Details; writable: boolean }) {
  return (
    <dl className="file-facts">
      <Row name="Original name">{originalName(file)}</Row>
      {version && (
        <Row name="Size">
          {humanSize(version.size)} · {version.mime.split(';')[0]}
        </Row>
      )}
      <Row name="Changed">{timestamp(file.updated_at)}</Row>
      {(writable || betterName(file) !== originalName(file)) && <ShownName space={space} file={file} writable={writable} />}
      {details && <Category space={space} file={file} details={details} writable={writable} />}
    </dl>
  );
}

function ShownName({ space, file, writable }: { space: Space; file: Props['file']; writable: boolean }) {
  const { run, busy, status } = useWrite(space);
  const [pin, name] = useFileDraft(space, file.id, 'pin');
  const fileId = file.id;
  const save = (value: string | null) => run(['pin', value], (c) => c.setFileName({ fileId, name: value }), () => name(undefined));
  return (
    <Row name="Shown as">
      {pin !== undefined && writable ? (
        <form
          className="file-name"
          onSubmit={(e) => {
            e.preventDefault();
            if (pin.trim() && !busy) void save(pin.trim());
          }}
        >
          <input autoFocus aria-label="Display name" value={pin} maxLength={200} disabled={busy} onChange={(e) => name(e.target.value)} />
          <button type="submit" className="text-button" disabled={!pin.trim() || busy}>
            Save
          </button>
          <button type="button" className="text-button" onClick={() => name(undefined)}>
            Cancel
          </button>
        </form>
      ) : (
        <>
          {betterName(file)}
          {!file.pinned_name && betterNameSource(file) === 'ai' && ' (suggested)'}{' '}
          {writable && (
            <button type="button" className="text-button" onClick={() => name(file.pinned_name ?? file.suggested_name ?? file.name)}>
              Change<span className="sr-only"> the name shown</span>
            </button>
          )}{' '}
          {writable && file.pinned_name && (
            <button type="button" className="text-button" disabled={busy} onClick={() => save(null)}>
              Remove
            </button>
          )}
        </>
      )}
      {status}
    </Row>
  );
}

function Category({ space, file, details, writable }: { space: Space; file: Props['file']; details: Details; writable: boolean }) {
  const { run, busy, status } = useWrite(space);
  const { data } = useSpaceViews(space);
  const [choosing, choose] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (choosing) select.current?.focus();
  }, [choosing]);
  const current = details.category?.id ?? '';
  const known = data?.categories ?? [];
  const save = (category: string | null) => run(['category', category], (c) => c.setFileCategory({ fileId: file.id, category }), () => choose(false));
  if (!current && !known.length) return null;
  return (
    <Row name="Category">
      {choosing && writable ? (
        <select ref={select} aria-label="Category" disabled={busy} value={current} onChange={(e) => void save(e.target.value || null)}>
          <option value="">None</option>
          {current && !known.some((c) => c.id === current) && <option value={current}>{current}</option>}
          {known.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      ) : (
        <>
          {known.find((c) => c.id === current)?.name ?? (current || 'None')}
          {current && details.category?.source === 'ai' && ' (suggested)'}{' '}
          {writable && current && details.category?.source === 'ai' && (
            <button type="button" className="text-button" disabled={busy} onClick={() => void save(current)}>
              Confirm<span className="sr-only"> category</span>
            </button>
          )}{' '}
          {writable && known.length > 0 && (
            <button type="button" className="text-button" disabled={busy} onClick={() => choose(true)}>
              Change<span className="sr-only"> category</span>
            </button>
          )}
        </>
      )}
      {status}
    </Row>
  );
}
