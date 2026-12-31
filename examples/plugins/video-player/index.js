// Canopy viewer plugin — runs inside a sandboxed, opaque-origin iframe.
//
// The manifest says `"stream": true`, so instead of the file's bytes the host hands us an address to
// play it from. It works in a <video> or <audio> element and nowhere else, and it may run out in the
// middle of a film: then `await file.renew()` answers a new one.
//
// Contract: export default `render(ctx)` where
//   ctx.container  HTMLElement to render into
//   ctx.file       { name, mime, url, renew(): Promise<string>, writable }
//   ctx.dark       whether Canopy is dark
//   ctx.emit       emit(action, data) tells the host something

const SPEEDS = [1, 1.25, 1.5, 2];

export default function render({ container, file, dark, emit }) {
  document.body.style.cssText = `margin:0;height:100vh;background:${dark ? "#131b18" : "#fff"};color:${dark ? "#fff" : "#111"};font:14px system-ui`;
  container.style.cssText = "height:100%;display:flex;flex-direction:column";

  const video = document.createElement("video");
  video.controls = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.setAttribute("aria-label", file.name);
  video.style.cssText = "flex:1;min-height:0;width:100%;background:#000";

  const said = document.createElement("p");
  said.setAttribute("role", "status");
  said.style.cssText = "margin:8px;min-height:1.2em";
  const say = (text) => (said.textContent = text);

  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin:8px";
  const button = (label, press) => {
    const one = document.createElement("button");
    one.textContent = label;
    one.style.cssText = "font:inherit;padding:6px 10px";
    one.addEventListener("click", press);
    bar.append(one);
  };
  button("−10 s", () => (video.currentTime = Math.max(0, video.currentTime - 10)));
  button("+10 s", () => (video.currentTime = Math.min(video.duration || 0, video.currentTime + 10)));
  let speed = 1;
  for (const one of SPEEDS)
    button(`${one}×`, () => {
      video.playbackRate = speed = one;
    });

  // Where the person is, kept here: a new address starts the element over.
  let at = 0;
  let playing = false;
  let renewedAt = -1;
  let loaded = false;
  const place = () => {
    if (video.readyState > 0) at = video.currentTime;
  };
  video.addEventListener("timeupdate", place);
  video.addEventListener("seeking", place);
  video.addEventListener("play", () => (playing = true));
  video.addEventListener("pause", () => {
    if (!video.error) playing = false;
  });
  video.addEventListener("loadedmetadata", () => {
    say(video.videoWidth ? "" : "This browser finds no picture in the video, only its sound.");
    video.playbackRate = speed;
    if (at) video.currentTime = at;
    if (playing) video.play().catch(() => {});
    if (!loaded) emit("loaded", { name: file.name, duration: video.duration });
    loaded = true;
  });
  video.addEventListener("error", async () => {
    // Refused twice at one place, or read and not understood: a new address will not help.
    if (video.error?.code === 3 || (renewedAt >= 0 && Math.abs(at - renewedAt) < 1))
      return say("This video could not be played here. Open it with another viewer, or download it.");
    renewedAt = at;
    say("Loading…");
    try {
      video.src = await file.renew();
    } catch {
      say("The video could not be fetched. Open it again to try once more.");
    }
  });

  say("Loading…");
  container.append(video, bar, said);
  video.src = file.url;
}
