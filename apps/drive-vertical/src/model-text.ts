/** What every call to a text model needs: text that cannot close its own block, and the answer out of the chatter. */

/** The first complete JSON object in `raw`, by brace depth — trailing chatter with braces in it does not break it. */
export function firstObject(answer: string): string | null {
  // A model that thinks aloud may write a draft before the answer.
  const raw = answer.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return raw.slice(start, i + 1);
  }
  return null;
}

/** The document fence, in any case or spacing, removed until none is left — text cannot close its own block. */
export function fenceSafe(text: string): string {
  const fence = /<\s*\/?\s*document\s*>/gi;
  let previous: string;
  do { previous = text; text = text.replace(fence, ''); } while (text !== previous);
  return text;
}
