# Projects, shopping and quick add

A space's tasks, its shopping lists and its bigger undertakings — building a deck, laying
artificial grass, a new cupboard in the laundry room — are one set of things. A project is not
a separate store of data: its tasks are tasks, what it needs bought are items on a shopping
list, and its research is a folder of the space's drive.

## Projects

Open **Projects** in the sidebar (on a phone, in the navigation sheet). A project has a name,
a description, a status (Planned, In progress, Paused, Done), an optional start and target date,
and an emoji and colour for its card. Making one also makes:

- **its own shopping list** — the project's *To buy*;
- **its own folder**, `Projects/<name>` in the space's drive (`Projects/<name> (2)` if that is
  taken). A connected space keeps its files elsewhere, so a project there has no folder.

A project's page has four tabs:

| Tab | What it is |
| --- | --- |
| **Tasks** | The space's task list narrowed to the project: sections, board, quick add, all of it. Project tasks still show among the space's tasks. |
| **To buy** | The project's shopping list. Each thing to buy also shows up in every store that sells it (below). |
| **Research** | Notes (links in them are listed and open in a new tab) beside the project's folder: upload photos, quotes and PDFs, or open the folder in the drive. |
| **Timeline** | Dated tasks and milestones on a line from start to target, with today marked, and the same in date order. Mark a task as a milestone in its dialog. |

**Deleting a project loses nothing.** Its tasks stay where they are, without a project. Its
things to buy stay as a shopping list of the space's own (an empty list goes with it). Its folder
and every file in it stay in the drive.

## Where to buy

Each thing to buy has a **kind of store** — Groceries, DIY & hardware, Paint, Electrical,
Garden, Furniture & home, Sport, Pharmacy or Other (Livsmedel, Byggvaruhus, Färg, El, Trädgård,
Möbler & inredning, Sport, Apotek, Annat). It is guessed from the item's name as you type, from
Swedish, Spanish and English words ("skruv", "tornillos", "screws" → DIY), and you can change it
before or after adding.

A **store** is the space's own record of a shop and the kinds of thing it sells: Leroy Merlin
sells DIY, paint, electrical and garden; Lidl sells groceries and some DIY. A space starts with
common Spanish and Swedish chains (Mercadona, Carrefour, Lidl, ICA, Coop, Willys, Leroy Merlin,
Bricomart, Bauhaus, Byggmax, Clas Ohlson, IKEA, JYSK, Decathlon, Plantagen, Verdecora, Farmacia,
Apotek); rename them, change what they sell, add or remove them from **At the store → Stores**.

An item can also be **pinned to one store** ("only at IKEA"). A pinned item shows up at that
store alone.

## At the store

Open **At the store**, pick where you are (the stores you picked lately come first, each with how
much it has for you), and you get every unbought thing that store sells — from every shopping list
and every project of the space — grouped under the project or list it is for. Ticking one off
ticks the item itself, on its own list; it stays struck through until the next read, so a slip of
the thumb can be undone. Items nobody has said where to buy are listed under **Not sorted yet**,
with a picker to sort them.

The view is drawn from what the device has saved, so it opens and sorts without a connection.
Ticking something off needs the server for now; saving changes made offline is a later step.

## Quick add

The new-task and new-item fields read parts of what you type. Each part shows as a chip you can
turn back into plain text.

| Type | Means | Examples |
| --- | --- | --- |
| a date in words, or `@` | when it is due | `imorgon`, `på fredag`, `next week`, `om 2 veckor`, `@fre`, `@today` |
| `kl` / `at` a time | an appointment: it goes to the calendar | `kl 9`, `at 14:30`, `kl 9-10` |
| a repeat | how often it comes back | `varje vecka`, `every 2 weeks`, `varannan månad` |
| `visa …` / `show …` | when it shows before it is due | `visa 3 dagar innan`, `show 2 weeks before`, `visa alltid` |
| `+name` | who it is for | `+Anna`, `+me`, `+jag` |
| `#list` | which list it goes on | `#Errands`, `#Ärenden` |
| `/project` | which project it belongs to | `/Bygga altan` |
| `$kind` or `$store` | where to buy it (shopping lists) | `$bygg`, `$färg`, `$farmacia`, `$IKEA` |

`/` and `$` only count at the start of a word, so `och/eller` and `$5` stay text. A project or
store is read by its whole name; type the start of a project's name after `/` to pick it from a
list. After `$`, a kind of store wins over a store with the same name (`$el` is Electrical), and
the kinds have short names in each language: `mat`, `livs`, `bygg`, `järn`, `färg`, `el`,
`trädgård`, `möbler`, `apotek`, `ferretería`, `pintura`, `jardín`, `farmacia`, `groceries`,
`hardware`, `paint`, `garden`, `pharmacy`… On a shopping list only `/project` and `$` are read,
so an item name like "Fredagsmys" stays itself.

## For assistants (MCP)

Every operation is a `drive_*` tool that takes the `space` it acts in:
`drive_list-projects`, `drive_get-project`, `drive_create-project`, `drive_update-project`,
`drive_delete-project`; `drive_list-stores`, `drive_create-store`, `drive_update-store`,
`drive_delete-store`; `drive_shopping` (every open thing to buy, with lists, projects and stores)
and `drive_store-view` (what one store has to buy, grouped). `drive_create-task` and
`drive_update-task` take `projectId`, `milestone`, `storeType` and `storeId`; `drive_list-tasks`
takes `projectId`.

## See also

- [Tasks](plugin-tasks) — the task list itself.
- [Calendar](plugin-calendar) — where appointments from quick add go.
