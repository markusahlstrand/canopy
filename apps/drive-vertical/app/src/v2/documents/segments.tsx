import './segments.css';

/** A choice of a few, one of them on. */
export function Segments<T extends string>({ of, on, onPick, label }: { of: readonly T[]; on: T; onPick: (one: T) => void; label: string }) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {of.map((one) => (
        <button key={one} type="button" aria-pressed={one === on} onClick={() => onPick(one)}>
          {one}
        </button>
      ))}
    </div>
  );
}
