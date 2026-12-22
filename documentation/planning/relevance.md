# What needs you, and what is worth knowing

*Design note, 2026-12-22. Code: `packages/scope-drive/src/relevance.ts`, `spec/relevance.ts`, and
`inbox/relevance.tsx` in v2.*

GitHub, Slack and later feeds, Linear and mail bring in far more than anyone reads. My Day shows a
little of it, and has to be right about which. Two questions are kept apart, because getting them
wrong costs differently:

| | To answer | Worth knowing |
|---|---|---|
| Asks | Is somebody waiting for you? | Would you want to have seen this? |
| Decided by | Rules on who wrote last, and to whom | Your thumbs and weights, then recency |
| Shown | All of it | The first five |
| A thumbs down | Has no effect | Hides it, and can lower its channel or writer |

**To answer** is a direct message, a mention, or something written after you in the same
conversation. It ends when you answer, when the issue closes, or when you put it away; a
conversation put away comes back when something new is written in it. An app's own notices
(`name[bot]`) never count.

**Worth knowing** starts from recency alone. A weight runs from -3 (never) to 3 (always first) and
is held per channel (a repo, a Slack channel, a feed) and per person. A weight outranks any recency.
A thumb moves a weight one step, and the mark remembers the step it took, so taking the thumb back
undoes exactly that, also at the ends of the scale.

**Held back** is everything else from the last seven days, counted, with the reason for each. It is
the way to notice that a weight was wrong.

Weights and marks are keyed on the source's own ids and hold no text or names. They survive
disconnecting an account and connecting it again. Only the person who connected a source reaches
them, by the same checks as the messages (`communication-sources.md` §4).

## Not done

- Subjects. A weight is about where something was written or who wrote it, not what it is about.
  Learning subjects needs a model to read every message, which is a separate decision.
- Review requests, assignments and Linear: the connectors do not report them yet.
- Files, tasks and calendar have their own places on My Day and are not ranked here.
