# Communication sources: GitHub and Slack in Canopy

*Written 2026-12-17. Design note for the first delivery (three PRs: this note and the data model,
then GitHub, then Slack). WhatsApp is deferred and not designed here.*

## 1. What this is

Canopy keeps a copy of the conversations a person has in GitHub and Slack, so they can be read,
searched and later used as sources for Memory (the claims graph) and for My Day follow-ups.

Five rules hold everywhere below:

1. **A source belongs to a person.** Whoever connects their GitHub or Slack account owns that
   connection. Nobody else's messages arrive through it, and nobody else administers it.
2. **A message keeps its source's audience.** Someone who could not read a message in GitHub or
   Slack cannot read it in Canopy. Private in the source stays private.
3. **Inferred relations never grant anything.** A shared contact, a merged graph entity, the same
   email address or a mention does not widen who reads a message. Only a grant the kernel holds
   does, and in this delivery the only reader is the person who connected the source.
4. **It is not a drive space.** No folders, no files, no space members, no sharing. A space is
   involved only when someone explicitly links, say, a repo's discussions to a project space, and
   that is not part of this delivery.
5. **The source is the truth.** An edit in the source replaces the text in Canopy, a delete in the
   source erases it here, and disconnecting stops everything. Until the sources can tell Canopy
   (§9), "here" means at the next pass that sees it: GitHub re-reads every thread that changed, and
   Slack sees edits and deletes only within its 7-day re-read window (§7).

## 2. Where the messages live: a person's inbox scope

A Substrat scope is the unit of isolation: one Durable Object, its own SQLite, its own grants.
Canopy has one scope per space and nothing per person. The messages need a place that is the
person's own, so that rule 1 and rule 2 hold at the scope's own door and not by a filter
in a query.

**Each person who connects a source gets one inbox scope in the tenant.** It is provisioned the
way a space is (the same platform intent, `drive/request-space`), and the person is its owner and
only member. It is recorded in the tenant's `IdentityDO` (`canopy_inboxes`: one slug per login,
claimed before the space is asked for, so two tabs make one) and is:

- never listed as a space: `IdentityDO.listSites()` leaves inboxes out, so the switcher,
  `/api/sites`, v2's space filter, cross-space tasks and the assistant never see one. The app
  reaches it by its slug (`x-site`), which the registry still resolves;
- unshareable (decision A): every people route (invites, invite links, roles, removals) goes
  through `requirePeopleAdmin`, which refuses an inbox with 403 (`IdentityDO.isInbox`). And sharing
  would be worth nothing anyway: every message read checks that the reader is the source's owner
  (§4), so even an owner role in someone else's inbox reads none of it. Refusing a mail address or
  a file source on an inbox is a follow-up; neither reaches the messages;
- not a drive: the drive module's tables exist there (every scope runs every module while Canopy
  declares no scope types), but nothing writes folders or files into it.

**Who gets one, for now:** an inbox is made through the same reservation as `POST /api/sites`, so
in this first delivery only someone who may create a space can set one up (the Inbox says so to
anyone else). Opening it to every member needs a creation path that is not gated on managing the
space the request came from.

**Why not a declared scope type (K-64)?** That is the right end state: an `inbox` type with only
the messages module. Canopy cannot adopt scope types yet. Once an app declares types, a scope beside
the home scope is refused (`sibling_of_home`), and every Canopy space is such a sibling today. That
is a re-platform of spaces in its own right, not part of this work. The inbox scope is written so
the move is a re-provision with no change to the module: no drive table is read or written by the
messages code.

**Why not the tenant `IdentityDO` (where flows live)?** A connector lands by invoking an operation
in a bound scope as the connection's principal (`ScopedConnectionContext.invoke`); it cannot land
in the directory. And K-070 keeps data that grows with time out of directory objects.

## 3. The data model

One message store for every communication source, in `@canopy/scope-drive` beside mail. Mail-in
showed the shape that works: a row per delivery keyed on the source's own id so redelivery is a
no-op, and the bytes or text kept where erasure and permissions already reach. This generalises it
with what conversations need: source, channel, thread, sender, audience and provenance.

Migration `0031` adds four tables (`packages/scope-drive/src/migrations.ts`, field schemas in
`spec/messages.ts`). Each is a kernel entity with a declared parent edge, so a grant on a source
reaches everything under it and nothing else:

```
message_source   the connection, as this scope knows it        (no parent)
  └ message_channel   a repo, a Slack channel, a DM, a group DM  (parent: message_source)
      └ message_thread   an issue, a PR, a discussion, a Slack thread  (parent: message_channel)
          └ message   one comment, review, description, post or reply  (parent: message_thread)
```

```sql
CREATE TABLE drive_message_sources (
  id TEXT PRIMARY KEY NOT NULL,
  connection_id TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  account_ref TEXT, account_label TEXT,
  receiver_ref TEXT, receiver_name TEXT,
  owner TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'disconnected')),
  backfill_from TEXT,
  connected_at TEXT NOT NULL, disconnected_at TEXT, erased_at TEXT,
  last_landed_at TEXT
);
CREATE INDEX drive_message_sources_owner ON drive_message_sources (owner, state);
CREATE TABLE drive_message_channels (
  id TEXT PRIMARY KEY NOT NULL,
  source_id TEXT NOT NULL REFERENCES drive_message_sources(id),
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'channel', 'group', 'dm')),
  name TEXT, url TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'direct')),
  audience TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  updated_at TEXT NOT NULL,
  UNIQUE (source_id, external_id)
);
CREATE TABLE drive_message_threads (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL REFERENCES drive_message_channels(id),
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull_request', 'discussion', 'thread')),
  title TEXT, url TEXT, state TEXT,
  last_message_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (channel_id, external_id)
);
CREATE INDEX drive_message_threads_recent ON drive_message_threads (last_message_at, id);
CREATE TABLE drive_messages (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL REFERENCES drive_message_threads(id),
  source_id TEXT NOT NULL REFERENCES drive_message_sources(id),
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('description', 'comment', 'review', 'review_comment', 'message', 'reply')),
  sender_ref TEXT, sender_name TEXT,
  from_receiver INTEGER NOT NULL CHECK (from_receiver IN (0, 1)),
  body TEXT,
  body_format TEXT NOT NULL CHECK (body_format IN ('markdown', 'slack', 'text')),
  url TEXT,
  sent_at TEXT NOT NULL,
  source_updated_at TEXT, edited_at TEXT, deleted_at TEXT,
  landed_at TEXT NOT NULL, landed_by TEXT NOT NULL,
  UNIQUE (source_id, external_id)
);
CREATE INDEX drive_messages_thread ON drive_messages (thread_id, sent_at, id);
```

What the less obvious columns hold:

- `external_id`: the source's own id (a GitHub node id, `issue:42`, a Slack channel id or `ts`).
  Every landing is keyed on it, so redelivery writes nothing.
- `account_ref` / `account_label`: the account the connection reaches (a GitHub user, a Slack
  team). `receiver_ref` / `receiver_name`: who the person is there, shown in the Inbox. Both are
  filled in by the connector's first `source` change. A later change naming another account is
  refused, because a different account is a different connection.
- `visibility` (`public` | `private` | `direct`) and `audience`: the source's own word for who may
  read a channel: `public-repo`, `private-repo`, `internal-repo`, `public-channel`,
  `private-channel`, `shared-channel`, `mpim` or `im` (§4).
- `from_receiver`: the person wrote it themselves.
- `source_updated_at`: the source's own edit time, which orders edits (§7).
- `landed_at` / `landed_by`: provenance, meaning when it landed and as which connection principal.
- `erased_at`: when disconnecting erased what the source had copied (§8).

`body`, `sender_name`, `title`, `name`, `account_label` and `receiver_name` are declared
`erasable`, which keeps them off every event. A **subject erasure does not reach these rows yet**:
the entities declare no `erasure`, so the kernel lists them as unreached, as it does every drive
entity today. Until a drive-wide erasure declaration lands (a follow-up for the whole module, not
just messages), the person's own erase is disconnecting with erase (§8), which blanks all of it.
The landing operations emit no events. Search uses the kernel's searchables (`message.body`,
`message_thread.title`), so a search answers only what the caller may read.

**Provenance** is the row itself: which source (and so which connection and owner), which channel
and its audience, the source's id and URL, when it was sent, last edited and landed, and by which
principal. Memory will cite a message the way it cites a file version today. That needs
`graph_claims.file_id` made nullable plus a `message_id`, a later migration that is not part of
this delivery.

**Mail stays as it is.** Mail forwarded to a space is a space's mail, whose audience is the space,
and it lands as files where `drive:read` already gates it. The Inbox lists it beside messages
(`drive/list-mail`), with the same grouping by receiving account. Folding mail rows into
`drive_messages` would put a second gate on the same bytes for no reader's benefit, so it waits
until something needs it.

## 4. The audience model

Three checks guard every read, and each one alone is enough to refuse:

1. **The scope.** Messages land only in the owner's inbox scope, and nobody else is a member of it.
2. **The key.** New permission key `drive:read-messages`, checked on the message's
   `message_source` entity and reaching down the parent edges. Only the `owner` role holds it.
   `viewer`, `editor` and `member` never do, and no entity-grant shape offers it. So even a member
   added to an inbox scope by mistake reads nothing.
3. **The person.** Every read also compares the caller with the source's `owner`, the principal
   who added it. A second person holding the same role in the same scope, or granted the key on
   the very channel, still reads nothing. A source they did not connect answers `not_found`, so
   its existence is not something they can learn.

Landing is guarded by `drive:land-messages`, which only the connection's principal holds, through
the binding's on-request landing (the same mechanism as `drive:land-source`). The platform grants
that key only in the scope the connection is bound to, so a connection lands nowhere else. The
landing operation itself checks the key and that the connection is a source someone added in this
scope (`drive/add-message-source`), and nothing more: the scope does not know whether it is an
inbox. **Keeping GitHub and Slack out of shared spaces is the worker's rule** (the GitHub PR): the
connect routes resolve only the caller's own inbox, add the source there as the caller, and bind the
connection to that scope. `drive/add-message-source` trusts the `connectionId` it is given. Calling
it elsewhere makes an inert source that nothing lands in, since no connection is bound there.

Each channel records the source's own audience words (`audience`) and a coarse `visibility`. In
this delivery they are display and policy inputs only: the Inbox shows a lock on private channels
and DMs, and they let the next step be designed against real data. **Nothing reads them to grant
access.**

**What is deliberately not built: sharing a message with another Canopy person.** The only safe
form is one where the source itself confirms, at read time, that the other person is in the
audience. That means their own verified account in that source and a membership check against the
provider (repo permission, channel membership). It is never derived from Canopy's graph or
contacts. It will be designed with the project-space link.

## 5. GitHub

**Connection.** Provider `canopy.github`, a vertical-defined connector in `packages/connectors/github`
beside the existing repo-files code. The credential is one field, `token`, sent only to
`api.github.com` (D-81 `sentTo`). It is a token that acts as the person:

- **Now:** a fine-grained personal access token with read-only access to Issues, Pull requests,
  Discussions and Metadata on the repos the person picks. It sees exactly what the person sees,
  which is what rule 2 needs. An organisation can block fine-grained tokens or require an owner to
  approve each one; until it is approved the token reads none of that organisation's private repos.
  The connect form says so.
- **When Substrat has a consent round for vertical connectors (§9):** a GitHub App user access
  token (`ghu_…`), which is the intersection of the app's installation and the person's own access.
  The connector code is the same, because both are bearer tokens acting as the user.

A GitHub App *installation* token is not used: it reads everything the installation covers, not
what the person can read (an org owner's install covers repos a teammate cannot see), and minting
it means the connector holds the app's private key.

**Connecting** goes through the same platform connection relay as Canopy's other sources
(`upsertConnection` → `bindConnection`), so the token is stored by the platform and never in a
scope row. Before it is stored, the worker asks GitHub `GET /user` who the token is (the a3doc
sign-in already talks to its provider from the worker the same way), and works out which owner it is
for (below). The platform keys a connection on (scope, provider, `externalAccountRef`), and that
reference is `<user id>/<owner id>`, so a token for another owner is a second connection and one for
the same owner renews the first. One person's inbox can never rotate another's. The route then records the source, binds it, and
starts the first sync. The kernel's `requestConnectCredential` (the person types the token into the
platform's own form) is the better end state; it moves there together with Canopy's other sources.

While credential injection is off on every environment, the connector reads the token from
`ctx.secret`, and its `sentTo` keeps it to `api.github.com`. It moves to `injectAs` the day
injection is switched on.

**One token per owner.** A fine-grained token covers one resource owner: the person, or one
organisation. GitHub has no endpoint that says which, so the connector works it out:

| The token | Owner | Certain? |
| --- | --- | --- |
| classic (`ghp_`), or a GitHub App user token (`ghu_`) | `all`: it covers every owner the person reaches | yes |
| fine-grained, its private repos all have one owner | that owner: a fine-grained token reads no other owner's private repos | yes |
| fine-grained, only public repos | unknown: every token reads public repos, so they prove nothing | the person says |
| fine-grained, nothing yet (empty, or waiting for approval) | unknown | the person says |

- **Asking.** When the owner is unknown the form asks, and nothing is stored until it is answered.
  What the person said is marked "(as you said)". It is checked whenever the token's private repos
  show: if they prove another owner, the row says so and nothing is read with the token.
- **Never a silent replace.** A token proven to be for the owner a connection is proven to be for
  renews it. Anything less certain asks first. *Replace token* with a token proven to be for another
  owner is refused, and so is one that reads no private repo where the working connection has some:
  an unapproved token would otherwise look like lost access and erase them.
- **Renewal** rotates the same connection and keeps its `backfillFrom` and cursors, so nothing is
  read again from the start, and the repos are listed again at once.
- **Connections from before this** are keyed on the user id alone, and keep that key, their source
  and their messages. Their owner is learned from the token they already have, by binding again:
  the connector's `bind` runs with the stored secret and notes the answer in the binding's
  options. A token for the same owner then renews in place. If the old token no longer works and its
  owner was never learned, the person is asked whether the new one replaces it or is another owner's.
  An old connection that was *disconnected* before this is not found again: connecting that account
  makes a new connection.
- **Facts on the row:** the owner, the repos read, and the expiry, from GitHub's
  `github-authentication-token-expiration` response header. A token without an expiry, or an answer
  without the header, shows none. The row warns from 14 days before. A failed sweep does not say why, so
  a failing account is checked once per visit, and a `401` is shown as a refused token.
- **At most 50 repos per token**, the most recently pushed; the row says when that is reached.

**A repo two tokens read** lands in both sources, because each token is its own proof of access, and
is shown once: every list, search and count takes the copy of one active source, in a fixed order.
Only the same person's sources of the same provider count, and only repos, by the repo's node id.
When one source is disconnected or loses the repo, the messages only it had are first handed to the
source that still reads the repo. Nothing is handed to a source that does not.

The copies are kept level. What one source lands about a repo is landed in the others too. And each
time a source lists a repo (daily, and when it gains one, reads one again that it had lost, or is
connected again) it takes what the others hold: missing messages, newer edits, and deletes. Deletes are
remembered by id as they land, and only those count: a message blanked because access was lost is not a
delete, and is filled again from the other copy. (Before deletes were remembered both left the same
blank. Losing a repo blanks all of it at once, so a blank younger than a message still there is a delete.) Until two copies are level, one with a message the other never had is shown as well, so nothing
is hidden that only it holds. The same goes for a copy kept after a disconnect.

**What lands:** for each repo the token can read and the person picks, its issues, pull requests
and discussions, each with its body (`description`), comments, reviews and review comments. A repo's
visibility becomes the channel's audience (`public-repo`, `private-repo`, `internal-repo`).

**Backfill and incremental reads**, per repo, resumable, within the platform's 100 outbound uses per
call (the connector budgets 90):

- `GET /repos/{r}/issues?state=all&since=…&sort=updated` (issues and PRs) and
  `GET /repos/{r}/issues/comments?since=…`, `GET /repos/{r}/pulls/comments?since=…`;
- reviews per PR updated since the cursor, `GET /repos/{r}/pulls/{n}/reviews`;
- discussions and their comments through GraphQL (`repository.discussions`, ordered by
  `UPDATED_AT`).

The cursor is the last `updated_at` seen per stream, kept in connector state. Each page is read from
that time, not from a page offset, so an item edited mid-walk (which moves to the end of the list)
cannot move an unread one onto a page already read. Reviews are read page by page before a pull
request leaves the queue; a discussion's comments and replies past its first answer are read cursor
by cursor, a bounded number of further reads each. A repo is its node id: one no longer in the
listing is found again by that id before it is read, so a renamed repo is never read under a name
another repo has since taken. The backfill window is chosen at connect time (default 90 days). The REST rate limit is 5,000 an hour per token and the
connector stops at a `403`/`429` with `x-ratelimit-remaining: 0` and carries on at the next pass.

**Webhooks.** These are the push half. Vertical connectors have no webhook ingress yet (§9). Until
they do, the poll floor stands: the platform's sweep, plus an on-request pass when the person opens
the Inbox (`syncConnections`, at most once a minute).

## 6. Slack

**App.** An internal Slack app the person creates in their own workspace from a manifest Canopy
shows (scopes below). Installing it in the app's settings yields the tokens, so no OAuth redirect
is needed.

- **Bot token** (`xoxb-…`, required): `channels:read`, `channels:history`, `groups:read`,
  `groups:history`, `users:read`, `team:read`. The bot reads only channels it has been invited to:
  its own memberships (`users.conversations`).
- **User token** (`xoxp-…`, optional, the person's own consent for DMs): `im:read`, `im:history`,
  `mpim:read`, `mpim:history`, `users:read`. It is used only for DMs and group DMs the person is in,
  never for channels, so a channel the bot is not in stays out even when the person could read it.
- **Private channels** need both: the bot must have been invited, *and* the person must be a member.
  Membership is asked with the bot token (`users.conversations?user=<person>&types=private_channel`,
  which shows a private channel only when the bot and the person share it). The person is known only
  from a user token, so without one no private channel lands. A person who leaves a private channel
  has it revoked at the next relist.

**Relist and revocation.** Once a day, and on every new binding. A conversation is revoked only on a
real loss: Slack answers `not_in_channel`/`channel_not_found`, the bot's complete membership list no
longer has it, the person left a private channel or a DM, or the user token is gone. Being past the
200-conversation cap never revokes; the cap only stops new conversations being added. A new binding
(a reconnect) keeps the conversations already known, so a reconnect without the user token revokes
the direct messages and private channels copied before. A conversation that answers any other error
rests for an hour while the rest carry on.

Both are sent only to `slack.com`. The workspace (`team_id`) is the connection's account, asked of
Slack (`auth.test`) by the worker before anything is stored, as for GitHub; a user token must be
from the same workspace and not a bot's. Pasting tokens for the same workspace again replaces them,
so leaving out the user token stops reading direct messages (they are revoked at the next relist).
The receiver identity is the user token's own user. Without one, the honest receiver is the app
itself, and the Inbox says the account "reads as the Canopy app".

**Shape.** A conversation is a channel (`#name` for channels, the other person's name for a DM).
Every top-level message is a thread keyed on its `ts`, whose first message is itself (`message`)
and whose replies are `reply`. A Slack thread has no title; the Inbox shows its latest words.
Message ids are `channel:ts`, since a `ts` is unique only within its conversation.

The manifest the person pastes is shipped with the connector (`slackAppManifest`, read scopes only)
and shown in the Inbox's connect form.

**Rate limits (checked 2026-12-17).** Since 2025-05-29, `conversations.history` and
`conversations.replies` are cut to 1 request a minute and 15 messages for commercially distributed
apps that are not in the Marketplace. Internal customer-built apps are not affected and keep Tier 3
(about 50 a minute, up to 1,000 messages a page; Slack recommends 200 or fewer). So Canopy uses an
**internal app per workspace**, never one distributed Canopy app. A shared, distributed app would
make backfill take hours per channel.

**Backfill:** per channel, `conversations.history` with `oldest` at the cursor, 200 a page,
then `conversations.replies` for each parent whose `reply_count` or `latest_reply` moved. A call
stops at 90 outbound uses or at a `429` (honouring `Retry-After`), and the next pass carries on.
Slack's history shows each message as it is now, and leaves a deleted one out (or, if it had
replies, shows a `tombstone`). So each pass reads the last 7 days of history again: an edit lands as
newer text, a top-level message landed in that window and no longer there is deleted, and a parent
shown as a tombstone has its message deleted while its thread stays. Replies are read whole for
threads whose latest reply moved or is in the window (at most 50 a conversation), and sent as a
snapshot, which erases a reply that is gone. A thread quiet for longer than the window that then
wakes up is not seen until Slack can tell Canopy, which needs event ingress (§9).

## 7. Edits and deletes

- **Edit:** a change whose `source_updated_at` is newer replaces `body` and sets `edited_at`. An
  older or equal one is ignored, so redelivery and reordering are harmless. Only the latest text is
  kept: an edit in the source is often a correction the author wants gone.
- **Delete:** the row stays as a tombstone (`deleted_at`, `body` and `sender_name` set to NULL), so a
  thread keeps its shape and a Memory claim citing it can be retracted. A deleted issue, PR or
  discussion tombstones the thread and its messages.
- **Seen how:** GitHub's REST lists do not report deletions. Each issue touched since the cursor has
  its comments read again, one issue at a time from a queue kept in connector state, and a comment
  no longer there is erased. Only a list GitHub answered in one request counts: comments read over
  two pages can shift under a delete in between, so a thread longer than a page is updated but
  nothing in it is erased. A discussion is reconciled only when all its comments and replies were
  read. A deleted issue shows up when the issue itself answers `410`. Slack's history does not carry edit or delete
  events (`message_changed` and `message_deleted` come only as Events API events, which need
  ingress, §9). It shows each message as it is now, so the 7-day re-read (§6) sees an edit as newer
  text and a delete as a message no longer there. **Window:** a Slack edit or delete is seen at the
  next pass when the message, or its thread's latest reply, is from the last 7 days. An older one
  is not seen until event ingress exists.
- **A delete before the message:** a delete the source reports for a message or thread that has not
  landed yet is remembered by id (`drive_message_deletions`, migration `0032`), so a late or retried
  landing of it is ignored.
- **Access lost:** a repo or channel the token can no longer read (`404`/`403`, `not_in_channel`,
  `channel_not_found`) gets its channel marked `revoked`, and its messages are erased like deletes.
  The source revoked the person's access, so Canopy does too. A repo the token reads again later starts
  over: the blanks are dropped and the connector reads it from the start of its window, while what the
  source itself deleted is remembered by id and stays deleted. Only the repo or channel itself counts:
  a stream refused inside a repo the token still reads (pull requests, for a token without that
  permission) is left alone until the next daily relist, and nothing is erased. A rate limit, a
  `5xx` or a GraphQL error is a pause, never a lost repo or a feature turned off. In Slack the
  membership listing decides: a read refused for another reason (`access_denied`) rests the
  conversation and lists again, an archived conversation (still readable in Slack) is kept and no
  longer read, and a listing that fails for now rests while the known conversations are read.

## 8. Retention, consent and the Inbox

**Consent** is per source and explicit. Connecting names what will be copied (repos, or channels,
and whether DMs are included) and how far back. Slack DMs need a separate user token the person
grants themselves (§6). Nothing is read from a channel the bot was not invited to.

**Retention:** messages stay while the source is connected. Disconnecting asks the person whether to
keep what was copied (frozen, read-only, marked disconnected) or erase it. Erase is the default.
Connecting an erased account again gets the same platform connection back (it is keyed on the
account), and starts over: the erased rows are dropped, never revived, and the connector reads
from the new window, because every connect binds a new `backfillFrom`.
A repo another of the person's connected tokens still reads stays, under that one (§5).
Erasing blanks message text, thread titles, channel names and the source's account and person
names, keeping only the ids. A subject erasure does not reach these rows yet (§3).

**Logs and tests** never carry message text or tokens. Landing events carry ids only, and test
fixtures are synthetic.

**Inbox (v2).** A new *Messages* block at the top of the Inbox, read from the person's inbox
scope:

- **Accounts kept apart:** one group per source, headed by the receiving identity
  ("GitHub · @octo", "Slack · Acme · @maya"), with its last sync and any error. Mail keeps its own
  per-space groups ("Mail to family@…").
- Threads newest first, unread-style emphasis on threads with messages the person did not write,
  and a lock on private and direct channels.
- A thread opens in the side panel: its messages in order, each with its sender, time, "edited"
  and a link back to the source.
- Search over messages, in the same box as the Inbox's other search.

My Day follow-ups ("reply to …") and Memory extraction from messages are later steps. This delivery
only makes sure every message carries what they will need: provenance, audience and a stable id.

## 9. What Substrat is missing

Checked against the substrat checkout at `d63c5bd870` and `@substrat-run/*@0.265`:

| Need | State | Smallest workaround |
|---|---|---|
| **Webhook ingress for vertical-defined connectors** ([substrat#4806](https://github.com/substrat-run/substrat/issues/4806)), with per-provider signature checks (GitHub `X-Hub-Signature-256` HMAC, Slack `v0` signing secret with a 5-minute timestamp window, and Slack's `url_verification` echo) | First-party only (D-64 limits, vertical-connectors.md §9 "poll first"). The control plane's `ConnectorRegistration.callback` already takes the raw body and headers for a signed provider (Stripe, #3189). | Poll: the platform's per-connection sweep (an alarm on the connection, never a loop over tenants, K-069) plus an on-request pass when the Inbox opens. A Canopy-side nudge route (`/hooks/{provider}/{token}`, a capability token Canopy mints per source, body never trusted, only triggers the on-request pass) can come next if latency matters. It cannot check a provider signature, because the vertical has no secret store of its own. |
| **OAuth consent round for vertical connectors** (GitHub App user tokens, Slack OAuth v2) and a **token-refresh hook** that writes the new secret back ([substrat#4806](https://github.com/substrat-run/substrat/issues/4806)) | First-party only (`ConnectorRegistration.consent`). Vertical connectors take pasted credentials. The Google data source work (substrat#3561) needs the same thing. | Paste a token through the platform's credential form: a GitHub fine-grained PAT, or the tokens a Slack internal app shows on install. Neither needs a refresh. GitHub App user tokens expire after 8 hours unless expiry is switched off in the app, so they wait for the hook. |
| **Credential injection** (D-91) | Built, `CREDENTIAL_INJECTION` off in every environment. | Held secret with `sentTo` (the D-81 tripwire). Switch to `injectAs` when it is on. |
| **Outbound hosts** `api.github.com`, `slack.com` | Declared per version in `substrat.outbound`. | Add them. It is an egress change and is flagged in the GitHub and Slack PRs. |
| **A per-person scope type** (K-64) | Scope types are built, but an app that declares them refuses siblings of its home scope, which is every Canopy space. | The inbox scope (§2), provisioned as a sibling and marked `inbox` in the directory. |

None of these blocks the first delivery. Webhooks and the consent round decide how fast and how
smooth it feels, not whether it works.

## 10. Lifting the connectors into Substrat

Where a connector runs is a registration fact (D-73), so the GitHub and Slack connectors are built
to move into Substrat's `connectors/` unchanged. Each is its own package
(`packages/connectors/github-messages`, `packages/connectors/slack-messages`) that depends only on
the Substrat connector contract (`@substrat-run/contracts`, `kernel`, `vertical-host`) and has no
`@canopy` import. `@canopy/scope-drive` appears only as a dev dependency, for the end-to-end tests
that land into the real store; those tests stay in Canopy when the code moves.

**What moves (the connector packages):**

- **The API client**: the few reads each source needs, counted against the call's budget, with the
  provider's own rate-limit and refusal codes.
- **Probe**: who a credential is (GitHub `/user`, Slack `auth.test`), which keys the connection.
- **Sync and normalisation**: reading the source and turning it into **source-neutral message
  events** (`source`, `channel`, `channel-revoked`, `thread`, `thread-deleted`, `message`,
  `message-deleted`, `thread-snapshot`). An event names the source's own audience for a channel
  (`private-repo`, `private-channel`, `im`…) as a fact about the source, and never a Canopy permission.
- **Webhook signature verification**: GitHub `X-Hub-Signature-256` and Slack `v0` signatures with
  the 5-minute window. They are pure functions, ready for the day ingress exists.
- **OAuth install**: GitHub App user tokens (authorize URL, code exchange, refresh) and Slack
  OAuth v2 (`oauth.v2.access`). These are also pure functions over the contract's `fetch`, waiting
  for the consent round.

**What stays in Canopy (`scope-drive`, `drive-vertical`):** the message store and its landing
(idempotency, edit ordering, tombstones, snapshots, erasure); the audience model, meaning that only
the source's owner reads and a source's audience never grants anything (§4); the inbox scope; the
connect routes, while credentials are still pasted; the Inbox; and later Memory and My Day.

**What Substrat needs to host them** (the rows of §9, as platform primitives):

1. **Inbound webhook routing**: a provider endpoint that verifies the signature with the
   connector's function and the app's signing secret held by the platform, finds the connection by
   the provider's own key (GitHub installation or user, Slack `team_id`), and wakes that
   connection's alarm or dispatches the event to it. It is never a fan-out over tenants.
2. **OAuth app install**: the consent round, holding the app's client secret, and writing back
   refreshed tokens.
3. **Host bindings and injection** (D-81, D-91): tokens injected at the platform's exit to the
   declared hosts, so the connector code holds none.

All three are [substrat#4806](https://github.com/substrat-run/substrat/issues/4806), except
injection, which is built and switched off.

**Should the message event be a Substrat-level schema?** Eventually yes, and not yet. Any vertical
with conversations (a CRM, support, a project tool) would consume the same events, and one schema in
`@substrat-run/contracts` (like `connectionProbe`) would let a connector serve them all. For now
there is one consumer. So each connector package declares the event types it emits (identical in
both), Canopy's store validates them with its own schema (`scope-drive/spec/messages.ts`), and a
compile-time test in `drive-vertical` keeps the three in step. When a second vertical wants
messages, the type moves to contracts as a versioned schema, and the store imports it.

## 11. Delivery

1. **This note and the data model:** migrations `0031` and `0032`, the four entities, `drive:read-messages` and
   `drive:land-messages`, the landing operation (`drive/land-message-changes`, idempotent, ordered
   by `source_updated_at`, tombstones), `drive/list-message-threads`, `drive/get-message-thread`,
   `drive/message-sources`. Tests include a second person who must read nothing, both outside
   the scope and as a member of it.
2. **GitHub:** the inbox scope, the `canopy.github` connector, the connect flow and the Inbox
   Messages block.
3. **Slack:** the `canopy.slack` connector with the app manifest and DM consent.

**Decided by the user on 2026-12-17:** (A) a per-person inbox scope, unlisted and unshareable;
(B) a fine-grained personal access token for GitHub now, with the connector ready for a GitHub App
user token later (organisations may block fine-grained tokens or require an owner's approval, and
the connect form says so); (C) poll first, driven by each connection's alarm, until
[substrat#4806](https://github.com/substrat-run/substrat/issues/4806) brings webhook ingress and the
OAuth round; (D) disconnecting erases that source's messages by default, behind a clear confirmation.

**Production acknowledgements these PRs will need:** migrations `0031` and `0032` (additive, nothing discarded);
the permission surface (two new keys, `owner` gains `drive:read-messages`, two new connection
landings); outbound hosts `api.github.com` and `slack.com`.

## 12. Feeds

*Added 2026-12-22. Connector: `packages/connectors/feed` (`canopy.feed`).*

A feed a person follows (RSS 2, RSS 1, Atom) lands in the same store: the feed is a public channel,
each article a thread with one message in it. That gives it search, erasure on disconnect, and the
thumbs and weights of `relevance.md` with nothing of its own.

- **One connection per feed**, keyed on the feed's address. A feed that breaks or is removed touches
  no other, and it is the shape the platform needs to let each connection reach its own address.
- **Following** takes a site's address or its feed's. The feed is read once before anything is
  stored, so what is wrong with an address is told in the form.
- **Addresses** are https on a public name: no IP address, port, sign-in or local name.
- **Reading** is at most every 15 minutes, with `ETag` and `Last-Modified`. An article that leaves
  the feed stays; an edit is taken when the feed dates it. Text is kept as words, never as markup.

**Blocked in the hosted app until [substrat#4846](https://github.com/substrat-run/substrat/issues/4846).**
The platform refuses a host that is not in `substrat.outbound`, which is fixed per version, and a feed
can be anywhere. Until then following a feed answers "Canopy may not read <host> yet", unless its host
is declared by name, as `s3.ahlstrand.es` is. When it ships, the `url` field declares that it holds the
address this connection reaches. The first read, before anything is stored, needs the same allowance
for the typed address (its point 2), and a site that names a feed on another host needs both.
