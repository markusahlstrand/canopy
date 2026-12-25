# Canopy v2

Replace the placeholder default export in your section's index.tsx. Import its
style.css there and scope selectors under the section class, e.g. .documents.
Only new sections need a new lazy registry row in main.tsx. Use SectionProps
from ../data. The shell supplies today's local day and visible spaces. The
filter narrows display only. Respect each response's access flags.

useRoute() returns section, path (encoded segments after the section), query
(URLSearchParams) and href. Call navigate('/documents/folder?q=tax') from
../route. Pass true as the second argument to replace history. Visited pages
retain their route and local state. Use useLeaveWarning(dirty) for drafts.
Use useActive() to pause custom effects when hidden.

## Data

    const rows = useReads(visible, reads.listFolder({ folderId }))
    // Or useRead(space, query) for one space.
    // Each result has space, loading, data and error.

Import hooks, reads, Queue and Change from ../data. Pass a page count as the third hook argument for paged reads and check hasMore and total. Use the generated query's
required inputs. Reads stop on hide. Render ReadError per result, even if other
spaces succeeded. For a custom model, space.watch(query, land) returns cleanup.

While a read is on its way use Pending, and Loading where there is one thing to wait for.
Both draw the shape of what is coming (rows, table, section, agenda, detail, bar), wait a
moment before they show, and say their label once to a screen reader:

    <Pending of={rows} empty={!items.length} as="rows">Loading folders…</Pending>
    {!items.length && !rows.some((r) => r.loading) && <Empty>No folders yet.</Empty>}

With something on screen Pending is one line that names the spaces still to answer. Use the
spinner (the default) only where nobody knows the shape or the area is small. Never clear what
is shown to load it again. A section's shape while its code loads is in OPENING in loading.tsx.
index.html draws the frame before any script runs, with colours copied from the themes.

    type Rename = Change & { input: Parameters<DriveClient['updateTask']>[0] }
    const queue = space.queue('example.rename', () =>
      new Queue<Rename>(space, async (api, change) => {
        await api.updateTask(change.input)
      }))
    void queue.send({ id, title, key: crypto.randomUUID(), input })

Use a unique queue name and serializable payloads. Queue instances live with
the space. Keep the executor independent of render state. Overlay queue.optimistic
on server rows, disable conflicting actions with queue.pending.has(id), and
render WriteStatus with queue and an edit callback returning a correction
control. Copy rejected text into the editor before queue.discard(id). Submit
corrections with a new key. Retry preserves the original key. Successful
writes refresh active reads. See tasks/model.ts for immediate reconciliation.
There is no offline copy. Reload loses drafts and queued changes.

## The frame

frame.tsx is the sidebar, the top bar and a phone's tabs. From 941px the top bar has the section's
title and its main action; below that both are above the page. PageActions puts a button in the
right place, and PageHeading does the same for a heading of your own (Documents: the folder). What
is fixed or sticky keeps clear of the frame with `--canopy-top`, `--canopy-bottom` and, in the
corner of a phone, `--canopy-corner`.

New (new/) leads to a section with `?new=1`; the section opens its form once it knows where it may
write, and takes `new` out of the address. The folder on screen tells New what may be added with
showFolder(). Files and folders asked for elsewhere wait in new/target.ts until their space is open.

## A document

documents/about.tsx (what is known: readings, description, tags, connections, the file) and
documents/history.tsx (versions and comments in one line of time) are the same in the panel beside
a list, over the whole page and on the document's own page. SourceStatus stands above all of them.

## Flows

flows/editor.tsx draws a flow as steps from the top down: /flows/new (`?from=` copies one) and /flows/<id>. The graph is the
one the runner reads; steps.ts turns it into lines to draw (outline) and puts steps in and takes them out so that nothing is
left hanging. A step two ways lead to is drawn once, and the other way says that it goes on there. fields.tsx is what can be
set on a step. As soon as nothing is missing, matches.tsx asks which documents would be acted on, and each step shows how many
get there. What is not saved is kept for as long as the page is open.

## Views and categories

A space's owners keep its categories and views in Settings › Spaces (settings/sorting.ts changes them, on what is saved
right then). Everyone in it reads them with useSpaceViews() (space-views.ts). documents/views.tsx shows the top of a space
in a view: `view` in the address is which one (`folders` for none) and each `at` a value gone into. It is worked out here
from every file the person can read; List shows the last level with `of`. What a person chose is kept in their browser,
and otherwise the space opens as its default.

## Viewers

documents/viewers/ shows one version of one file. index.tsx lists the viewers in the order they are asked, each with
the types it takes, as in a plugin's manifest; the large ones (PDF, Markdown) are fetched the first time. All get the
same props (types.ts): the file, the address of its bytes and the quote to mark. The PDF viewer is pdf.js without its
own interface; what it fetches by itself is copied to `/pdfjs/<version>/` by vite.config.ts. Markdown may come from
anybody: render-markdown.ts lets a list of plain elements through, and loads no pictures.

A viewer of one's own (own.ts) is an install in one space, used in all of a person's. Its code is an attachment of the
install, kept with PUT /api/viewers and fetched by its SHA-256. frame.tsx runs it in an `<iframe sandbox>` with an origin
nothing shares, and hands it the open file. The policy in that frame says where it may fetch from; the one in index.html
(`frame-src`) stops it from leading itself to another site with the file. Which kinds of file it is always used for is on
the install too (`drive/use-viewer`); a file's kind is its extension. Settings › Viewers adds, chooses and removes.

## People

Settings › Spaces › one space lists who can get in (`GET /api/members`: the kernel's roles joined to the logins the
directory has bound), changes a role (`PUT /api/members/:principal`) and invites. An invitation is a link that works
once; with an address it is only for whoever signs in with it. arrive.ts takes in whoever opens such a link, or the one
that makes someone the owner, before the page asks who they are. The token leaves the address at once and waits in the
tab's session storage while they sign in.

## Menus

menu/ has the one menu: Menu on a button, PointMenu and useMenuAt for a right-click. With a finger both
are a sheet from below, and menu/hold.ts turns a held finger into the same `contextmenu` event, so
answering that event is enough. Items are listed in one order everywhere: open, change, the rest, and
last what takes something away (`danger`). `keys` is the key that does the same without the menu; it is
only drawn there, and the list answers it with pressed(). `quick` puts an item among the large buttons.

## Search and Ask Canopy

palette/ is the dialog behind Cmd+K, Ctrl+K and the search button. It covers every space the
person can read, whatever the sidebar shows. To make a new type findable, add its read to
useFound in palette/index.tsx and its rows to groupResults in palette/results.ts. Each result
needs an address that opens it, such as /tasks?space=…&task=… or /inbox?thread=….
Cmd+K in an editor of your own: call preventDefault and the palette stays closed. Asking is
`<sub-assistant>` over POST /api/assistant, which answers an event stream when asked for one.

## Rules and tests

Use Elements, free Web Awesome and --wa-* tokens. No Tailwind, shadcn or
@canopy/ui. Leave v1 intact and share its pure logic. Use the generated
client wherever covered, never duplicate its fetch calls. Shared components
in ../v2/ui.tsx include Empty, Loading, Pending, ReadError, SpaceLabel, WriteStatus,
Confirm and SidePanel. Mount dialogs only while open.

Build @canopy/scope-drive and @canopy/drive-vertical, then run
`CANOPY_E2E_PORT=19450 pnpm exec playwright test e2e/v2.spec.ts` from the root.
Choose a free base per worktree (default 8987). Reserve base through base+3.
Each run creates a fresh temporary store. Test keyboard, desktop, phone, two
spaces, refusal and failed writes in Chromium. Use invented data for captures.

A deploy removes the code an open tab has not fetched yet. Load split code with `lazy(fetched(load))`
and put a `PageGuard` around it (`page-guard.tsx`). It reloads for a new version only when nothing
typed is unsaved and no write is on its way, which it learns from the leave warnings and from `fetch`.
