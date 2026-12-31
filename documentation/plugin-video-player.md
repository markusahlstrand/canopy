# Video Player

Plays videos of any size, with buttons for the speed and for ten seconds back or on.

## What it does

Canopy has a video player of its own. This one is an example of a viewer that takes its place, and of one that
plays a file **from an address** instead of being handed its bytes. Add it under **Settings → Viewers** (a ZIP of
its folder), then choose it with **Open with…**, or for good under **Used for**. It also plays films that are only in
the space's own storage, except those stored in many small pieces, which Canopy's own player shows. It has no full
screen: the frame a viewer runs in does not allow it.

## At a glance

- **Type:** File viewer (sandboxed)
- **Handles:** `video/mp4`, `.mp4`, `.m4v`, `.webm`, `.mov`
- **Capabilities:** `item:read`
- **Declares:** `"stream": true`
- **Source:** `examples/plugins/video-player/`

## See also

- [Writing a plugin](05-writing-a-plugin.md#playing-large-files): what `stream` gives a viewer.
