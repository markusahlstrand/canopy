# Writing a plugin

The current drive vertical installs sandboxed file viewers and standalone app plugins at runtime. Open **Plugins → Plugin Studio** to paste a `canopy.json` manifest and a self-contained JavaScript entry, choose local files, or import a public GitHub repository or ZIP. The manifest's `contributes.viewers` match patterns register file previews; `contributes.detailView` puts an app in the drive rail. The four bundled catalog plugins are installable there too.

The old portal's build-time registration files are retired. Runtime source runs in an opaque-origin iframe and must export a default `render(ctx)` function. Declare `item:read` for a viewer, `item:write` only for save-back, and public `net:fetch` hosts for CDN imports. Studio asks for capability approval before saving a personal or space install. See [Build a plugin with AI](09-build-a-plugin-with-ai.md) for a prompt handoff.

In the new Canopy a viewer is added under **Settings → Viewers**: one that comes ready, a ZIP or a `.js` file, or one from GitHub or npm. A viewer that names `net:fetch` hosts is added only once the person has approved everything it asks for, the first time as well as when a later version asks for more. An assistant cannot give that approval, so it cannot add or replace such a viewer. Its code may be up to 5 MB and is kept in the space's file storage. `render(ctx)` gets `container`, `file` (`name`, `mime`, `bytes`, `writable`; a [player](#playing-large-files) gets an address instead of `bytes`), `mark` (a quote to show, if the file was opened from a fact) and `dark` (whether Canopy is dark). Saving back is not there yet, so `file.writable` is `false`.

### Playing large files

A viewer is normally handed the whole file as `file.bytes`, up to 20 MB. A player of video or sound says
`"stream": true` on its entry in `contributes.viewers`, and is given an address instead, for a file of any size:

- `file.url`: put it in the `src` of a `<video>` or `<audio>`. There is no `file.bytes`.
- `await file.renew()`: a new address for the same file. The one before may run out within minutes, also in the
  middle of a film: on the element's `error`, set the new address and go back to where the person was. It is
  refused when the file cannot be reached.

```js
video.src = file.url;
video.addEventListener('error', async () => { video.src = await file.renew(); });
```

The frame may play from that one address and nowhere else, and cannot `fetch` it. Everything else about the frame
stays as it is: no cookies, no storage, and no network but the hosts named in `net:fetch`. The person sees that a
viewer plays from an address before adding it. Viewers that do not say `stream` still get `file.bytes`.

This also covers a film that is only in the space's own storage. Canopy's own player shows it instead, and says so,
where the film is stored in many small pieces (as some cameras do), or where the storage lets no page read its files
(CORS): there is then no address your viewer could use.

A whole example is in [`examples/plugins/video-player`](../examples/plugins/video-player).

### Validate a plugin before importing it

Run `pnpm plugin:validate path/to/plugin` (or pass its `canopy.json`). The command
checks the canonical manifest schema and verifies that the declared entry exists
inside the plugin directory. It does not execute plugin code. Invalid manifests,
missing entries, and escaped entry paths exit nonzero, so the same command works in CI.
This validates declarations and packaging; it does not certify a plugin as trusted.

The entry must be a plain relative path such as `index.js` or `dist/main.js`:
no leading `./`, no `..`, no empty segments and no backslashes. Loaders look the
entry up literally, so a path that needs normalising would pass here and fail
(or resolve elsewhere) on import.

Pass `--manifest-only` for a plugin whose code ships with the host, like
`examples/plugins/model-editor`; it checks the manifest and skips the entry.
The package's tests validate every plugin under `examples/plugins`.

Pass `--generated` to also apply the legacy `POST /api/plugins/custom` manifest
rules: only `item:read`, `item:write` and `net:fetch`, at least one viewer or a
`detailView`, and a kebab-case id of 2–49 characters. The CLI and endpoint share
this validation function. Default validation covers the broader portable manifest
schema; endpoint acceptance also depends on the submitted source and authorization.

For CI or an authoring tool, add `--json` to print one JSON object to stdout:

```sh
pnpm --silent plugin:validate --json examples/plugins/image-viewer
```

The report has `formatVersion: 1`, `valid`, an `errors` array, the validation
`profile` (`portable` or `generated`), and `manifestOnly`. Successful reports also
include `plugin: { id, version }`. Errors, including unreadable files and invalid
arguments, use the same JSON format without stderr diagnostics. Exit codes remain
0 for valid input, 1 for validation or file errors, and 2 for incorrect arguments.
Use `--silent` with pnpm, or invoke `node packages/plugin-validator/src/cli.mjs`
directly, so the package runner's banner does not precede the JSON report.
