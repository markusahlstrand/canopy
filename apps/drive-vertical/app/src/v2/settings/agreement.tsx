import { useState } from 'react';
import { predicateById, type AgreementPreview } from '@canopy/scope-drive/spec/model';
import { reads, useRead, type Space } from '../data';
import { useWrite } from '../documents/write';
import { dateLabel } from '../memory/evidence';
import { Loading, ReadError } from '../ui';

const WHY: Record<AgreementPreview['nearMisses']['byReason'][number]['reason'], string> = {
  fewDocuments: 'Not enough documents: it needs 3 with 3 different dates, or 5',
  lowConfidence: 'Read with too little certainty in some documents',
  quoteNotFound: 'The quoted words were not found in some documents',
  rejected: 'Someone rejected it',
  reopened: 'Someone made it a suggestion again',
  otherSubject: 'The same value belongs to someone else too',
  identityCheck: 'Who it is about still needs checking',
  sameName: 'Another person or company has the same name',
};
const field = (predicate: string) => (predicate === 'telephone' ? 'Phone' : predicate === 'url' ? 'Website' : (predicateById(predicate)?.label ?? predicate));
const facts = (n: number) => `${n} ${n === 1 ? 'fact' : 'facts'}`;

function Example({ e }: { e: AgreementPreview['examples'][number] }) {
  // Worded as the accepted fact will be (`agreedLabel`): what is known of its dates, never more.
  const newest = e.documents.filter((d) => d.counts && d.date).map((d) => d.date!).sort().at(-1);
  return (
    <li>
      <strong>{e.subject}</strong> · {field(e.predicate)} · {e.value}
      {e.path === 'many' && <small> · {newest ? `Date uncertain, newest dated ${dateLabel(newest)}` : 'Date unknown'}</small>}
      <ul className="agreement-documents">
        {e.documents.map((d) => (
          <li key={d.fileId} className={d.counts ? '' : 'muted'}>
            {d.name} · {d.date ? dateLabel(d.date) : 'no date'}
            {!d.counts && ' · does not count'}
          </li>
        ))}
      </ul>
      {!e.path && <small>{e.misses.map((m) => WHY[m]).join(' · ')}</small>}
    </li>
  );
}

/**
 * Accepting phone numbers and websites that several documents agree on. Shows what turning it on
 * would accept, over every waiting suggestion the reader may decide, before anything changes.
 */
export function Agreement({ space }: { space: Space }) {
  const preview = useRead(space, reads.agreementPreview({}));
  const { run, busy, status } = useWrite(space);
  const [said, say] = useState('');
  const p = preview.data;
  // One write per batch, each its own request (and so its own idempotency key), until the space says it is done.
  // `goOn`: the setting is already what is asked (a retry after a failed batch, or the rest still waiting), so
  // even the first batch only goes on with it, and stops if someone changed it meanwhile.
  const change = async (enabled: boolean, revert = false, goOn = false) => {
    let applied = 0, withdrawn = 0, more = true, stopped = false;
    const started = crypto.randomUUID();
    for (let batch = 0; more; batch++) {
      let answered = false;
      // Later batches only go on with this run; a setting changed meanwhile stops them.
      await run({ enabled, revert, started, batch }, async (client) => {
        const r = await client.setAgreement({ enabled, ...(revert ? { revert } : {}), ...(batch || goOn ? { continue: true } : {}) });
        applied += r.applied;
        withdrawn += r.withdrawn;
        more = r.more;
        stopped = !!r.stopped;
        answered = true;
      });
      if (stopped) {
        say(`Stopped after ${facts(enabled ? applied : withdrawn)}: someone changed the setting meanwhile.`);
        return;
      }
      if (!answered) {
        say(`Stopped after ${facts(enabled ? applied : withdrawn)}. Use the button again to go on.`);
        return;
      }
      if (more) say(enabled ? `Accepted ${facts(applied)} so far…` : `${facts(withdrawn)} made suggestions again so far…`);
    }
    say(enabled ? `On. Accepted ${facts(applied)}.` : revert ? `Off. ${facts(withdrawn)} made suggestions again.` : 'Off. Nothing already accepted was changed.');
  };
  return (
    <section aria-labelledby="space-agreement" className="panel space-agreement">
      <h3 id="space-agreement">Accept facts documents agree on</h3>
      <p className="muted">
        Phone numbers and websites only. A suggestion is accepted without a person when 3 documents with 3 different dates, or 5
        documents, give the same value for the same person or company, and nothing speaks against it. Bank accounts, tax numbers,
        emails and addresses always wait for a person. Each one can be made a suggestion again.
      </p>
      <ReadError name="Preview" space={space} error={preview.error} />
      {!p && !preview.error && <Loading />}
      {p && (
        <>
          <p>
            <strong>{p.enabled ? 'On' : 'Off'}</strong>
            {p.acceptedNow > 0 && ` · ${facts(p.acceptedNow)} accepted this way so far`}
          </p>
          <h4>{p.enabled ? 'Waiting that it would still accept' : 'What turning it on would accept now'}</h4>
          <p>
            <strong>{facts(p.wouldAccept.total)}</strong> of the suggestions you may decide: {p.wouldAccept.dated} from 3 documents with
            different dates, {p.wouldAccept.many} from 5 documents (marked “Date unknown” or “Date uncertain”: may be old).
          </p>
          {p.wouldAccept.byPredicate.length > 0 && (
            <table className="agreement-counts">
              <thead><tr><th>Kind</th><th>3 dated</th><th>5 documents</th></tr></thead>
              <tbody>
                {p.wouldAccept.byPredicate.map((r) => (
                  <tr key={r.predicate}><td>{field(r.predicate)}</td><td>{r.dated}</td><td>{r.many}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          {p.examples.length > 0 && (
            <details>
              <summary>Examples</summary>
              <ul className="agreement-examples">{p.examples.map((e) => <Example key={e.subjectId + e.predicate + e.value} e={e} />)}</ul>
            </details>
          )}
          {p.nearMisses.total > 0 && (
            <details>
              <summary>{facts(p.nearMisses.total)} given by 2 or more documents that it would not accept</summary>
              <ul>{p.nearMisses.byReason.map((r) => <li key={r.reason}>{WHY[r.reason]}: {r.count}</li>)}</ul>
              <ul className="agreement-examples">{p.nearMissExamples.map((e) => <Example key={e.subjectId + e.predicate + e.value} e={e} />)}</ul>
            </details>
          )}
          {p.canChange ? (
            <div className="actions">
              {!p.enabled && (
                <wa-button variant="brand" size="small" disabled={busy} onClick={() => void change(true)}>
                  Turn on and accept {facts(p.wouldAccept.total)}
                </wa-button>
              )}
              {p.enabled && p.wouldAccept.total > 0 && (
                <wa-button variant="brand" size="small" disabled={busy} onClick={() => void change(true, false, true)}>
                  Accept the {facts(p.wouldAccept.total)} still waiting
                </wa-button>
              )}
              {p.enabled && (
                <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => void change(false)}>Turn off</wa-button>
              )}
              {(p.enabled || p.acceptedNow > 0) && (
                <wa-button size="small" appearance="outlined" disabled={busy} onClick={() => void change(false, true, !p.enabled)}>
                  {p.enabled ? 'Turn off and make them suggestions again' : 'Make them all suggestions again'}
                </wa-button>
              )}
            </div>
          ) : (
            <p className="muted">Only someone who manages this space can turn it on.</p>
          )}
          <p role="status">{busy ? 'Working…' : said}</p>
          {status}
        </>
      )}
    </section>
  );
}
