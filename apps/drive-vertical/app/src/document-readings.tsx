import { documentFields, type DocumentReading } from '@canopy/scope-drive/spec/model';

export function DocumentReadings({ readings, className }: { readings: DocumentReading[]; className: string }) {
  if (!readings.length) return null;
  return (
    <section className={className} aria-label="Read from document">
      <h3>Read from document</h3>
      <small>Not confirmed by a person. Check the original before using these values.</small>
      <dl style={{ display: 'grid', gap: 'var(--wa-space-m, 1rem)', margin: 0, overflowWrap: 'anywhere' }}>
        {readings.map((item) => (
          <div
            key={item.id}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))',
              gap: 'var(--wa-space-xs, 0.25rem)',
            }}
          >
            <dt>{documentFields[item.predicate]}</dt>
            <dd style={{ marginInlineStart: 0 }}>
              <strong>{item.value}</strong>
              <div>
                <small>{item.quote ? <q>{item.quote}</q> : 'No quote available'}</small>
              </div>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
