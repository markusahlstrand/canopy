import { useState } from 'react';

/** Smaller than this it counts readers or is a mark, whatever the feed called it. */
const SMALLEST = 80;

/**
 * An article's picture, fetched by the browser from where it is published: nothing of it is kept in
 * Canopy, and the site is not told which page asked. One that cannot be shown takes no room.
 */
export function Picture({ of }: { of: string | null | undefined }) {
  const [broken, setBroken] = useState<string>();
  if (!of || broken === of) return null;
  return (
    <span className="picture">
      <img
        src={of}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(of)}
        onLoad={({ currentTarget: { naturalWidth: w, naturalHeight: h } }) => Math.min(w, h) < SMALLEST && setBroken(of)}
      />
    </span>
  );
}
