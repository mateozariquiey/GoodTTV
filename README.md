# GoodTTV

**English** · [Español](README.es.md)

Twitch without ads, in apps of its own: a browser extension, an Android app and a TV app. The three share the code
that removes the ads, the account and the chat.

> [!WARNING]
> Removing ads breaks Twitch's terms of service. GoodTTV is a personal project: use it at your own risk. It is not in
> any store and has no relationship with Twitch.

| App | For | Status |
| --- | --- | --- |
| [Browser](#browser) (`apps/navegador`) | Chrome, Chromium, Firefox and Zen, with mouse and keyboard | 0.8.2 |
| [Android](#android) (`apps/android`) | Phones with Android 13 or later | 0.8.2, experimental |
| [TV](#tv) (`apps/tv`) | A Linux mini PC connected to the TV, with a remote | 0.8.2, no longer tested on a real TV and not getting new features for now |

All three come in English and Spanish: they follow your system, and you can change it in the settings.

![Extension: a channel with its controls on top of the video, its card and chat; on the left, followed channels that are live](docs/media/escritorio-canal.jpg)

## New in 0.8.2

- **Resume a recording in the browser extension.** If you switch videos and immediately go back,
  Continue Watching now waits for the latest position of the first video from your other device.
- **Less traffic during a long pause.** The extension and Android stop requesting live playlists
  after a long pause. The extension keeps them active in picture-in-picture mode.
- **Reconnecting.** Chat retries as soon as the connection returns. When the player detects a
  network outage, it waits at most four seconds between retries.
- **Android.** The APK is about 3.2 MB, down from 14.6 MB in 0.8.1.
- The TV app carries the same version number with no new features.

## New in 0.8.1

- **Much faster starts on channels with opening ads.** In the browser and on Android, prepared live
  sessions stay warm with lightweight playlist checks and renew cleanly before expiring, and their
  cache is separated from backup sessions so browsing channels no longer evicts them. Up to 24
  visible cards and the full sidebar stay prepared in spaced batches while the page is in view.
- **Escaping long mid-roll ad breaks at startup.** When opening a channel without a public
  recording during a 60 to 180 second ad pod, GoodTTV rotates backup sessions every 10 seconds
  while keeping the shortest wait intact, and polls every 500 ms in the final seconds.
- **Faster VOD-backed starts.** When all sessions hit an opening ad on a channel with a public
  recording, GoodTTV fetches the recording playlist in parallel, warms its CDN connection and
  starts preparing it on hover once the primary session reports an ad.
- **Honest waiting notices and Android resilience.** During an unavoidable opening ad without a
  recording, both the browser extension and Android show the remaining ad wait instead of a false
  "Twitch isn't responding." error at 20 seconds. Android also retries local 503 waits during long
  ad breaks instead of restarting the player, and keeps its prepared cache when reconnecting.
- **Android Home scrolling fix.** Swiping sideways over live streams on Home no longer shifts the
  whole screen: only the Continue Watching row scrolls horizontally.
- The TV app carries the same version number with no new features.

## New in 0.8.0

- **Pinned channels in the extension and on Android.** Pin a channel to see it at the top of Home
  whenever it goes live. Collapse the section to see the count and up to three avatars. When nobody
  is streaming, it still shows “0 live”. Optional sync shares your pins across devices.
- **Home, search and chat.** Open a followed channel while popular streams are still loading.
  Repeat your last search within 15 seconds to see the results without another request. Chat messages
  can appear even when emotes are slow to load.
- **Playback.** GoodTTV can reuse a recent playlist when you return to a live stream. In the browser,
  automatic quality avoids some unnecessary drops while Twitch is still recording a segment.
- **Browser extension.** You can reopen GoodTTV immediately after closing its tab or if the first
  attempt failed because the browser had no window open.
- The TV app carries the same version number with no new features.

## New in 0.7.2

In the browser and on Android, some live streams now start sooner when Twitch serves an opening ad.
GoodTTV requests playlists for channels in view and nearby channels before you select them.
This step downloads no video or audio. Opening a stream directly can still take several seconds.
On Android, this step runs only on unmetered Wi-Fi.

## New in 0.7.1

- **Faster starts in the browser and on Android.** GoodTTV prepares the channels and recordings in view.
  Switching channels, opening a recording and rewinding a live stream can show the first picture sooner.
- **More reliable playback history.** A brief visit from the start keeps your previous position. Choosing
  the beginning yourself updates it, even if the video details are still loading. Retrying a recording
  keeps your quality setting when that option is still available.
- **More accurate jumps on Android.** The 10-second buttons and the timeline now seek to the requested point
  in a recording. You can also keep watching in the mini player while the video details load.
- **“Latest messages” in browser chat.** Scroll up to read at your own pace, then click to catch up.
- The TV app shares the new version number and has no new features.

## New in 0.7.0

- **Sync between your devices** (extension and Android, off by default): "Continue watching" and where you left each
  video follow you from the browser to the phone and back. Turn it on in Settings on one device, which gives you a
  25-character code, and type that code on the others. While the app is in view, what you open or pause on one shows up
  on the other in a few seconds. It needs no Twitch account and GoodTTV still has no servers: everything goes
  end-to-end encrypted through public Nostr relays, which cannot read what you watch but do see each device's IP
  address and when it syncs. [PRIVACY.md](PRIVACY.md) has the details.
- **Pull down to refresh on Android,** in Home, the categories and a category, like in the Twitch app.
- **Thumbnails stay up to date** in the extension and on Android. They used to stay as they were when the list was
  first drawn, for as long as the app was open.
- **A long pause in a live stream stays where you paused** in the extension. The picture used to jump to the live edge
  every minute while paused.
- **The "resumed where you left off" notice** of a video now shows once the video is playing, lasts 4 seconds and can
  be closed. It used to sit on top of the loading screen and read like a question.
- The TV app carries the same version number with no visible changes.

## New in 0.6.0

- **Categories:** a directory of the most watched categories, with their viewers and their live streams, in all three
  apps: at the top in the extension, a button in the Home bar on Android, and a tab on the TV. In the extension, the
  list of followed channels now shows each channel's category at any window width, with a shorter viewer count.
- **Every tab plays its own sound** in the extension, like twitch.tv: one tab no longer silences the others. A tab you
  open without looking at it waits until you do.
- **Much less memory** in the extension and on the TV: the live player lets go of what you have already watched after
  30 seconds. With one channel at 1080p60 that is about 160 MB less, and with four in the grid, about 630 MB less. The
  extension also stops writing everything you watch to the browser's disk cache (around 3 GB an hour at 1080p60).
- **"Retry" when a live stream gets stuck,** in the extension and on the TV. The picture used to freeze with no
  message, and you had to leave the channel and come back.
- **Android:** chat disconnects while the screen is off and comes back when you turn it on, and the app's page is half
  the size. Measured on the phone against 0.5.0: channels open just as fast, with no stalls or dropped frames.
- **The TV app no longer carries the official Twitch player as a fallback,** nor "Twitch controls". If its own player
  fails, it says so and offers "Retry". The TV app is not getting new features for now.
- **Smaller things:** with a player menu open, Esc only closes it, in a video too; "Popular" comes from the same place
  with or without an account; and profile pictures are fetched at the size they are drawn.

## New in 0.5.1

Only the TV app changes. The extension gets the same version number with no visible changes, and Android stays at
0.5.0, which is still the latest version for the phone.

- **English, and a language setting, in the TV app too:** System, English or Español, in Settings. Each press of OK
  moves to the next one, without reloading or stopping the video. System follows your Linux language: Spanish if it is
  Spanish, English otherwise.
- **Search and popular streams without an account** in the TV app, and a channel opened by its name shows its picture,
  category and title.
- **Settings in two columns** in the TV app: your account, the language and the remote on the left; chat, playback and
  "About" on the right.

## New in 0.5.0

- **English, and a language setting,** in the extension and on Android: System, English or Spanish, in the settings.
  System means Spanish if your browser or phone is in Spanish, and English otherwise. The TV app got it in 0.5.1.
- **The first channel opens much faster** in the extension: on the first click after opening the page, the first frame
  takes 1.0-1.2 s instead of about 1.9 s, because the connections to Twitch are opened ahead of time. Changing
  channels after watching one for over a minute gains about 0.3 s. Android opens its connections ahead of time too, but that hasn't been measured on a phone yet.
- **Android reconnects by itself** after a network or Twitch failure, also with the screen off: it retries for almost
  5 minutes and then offers "Retry". With no network it waits for it to come back without spending battery, and it comes
  back within 3 s and about 3 s behind live. If the system closes the app, it returns to the same screen. Tested on the
  emulator so far.
- **"Not live" only when Twitch says so,** on every version: a network failure or a Twitch server error no longer says the
  channel is offline. The extension and the TV app also notice when a broadcast ends, instead of waiting forever.
- **Fewer stalls on channels that deliver in bursts,** in Adaptive mode in the extension: the delay a stall of a few
  seconds adds is kept for that visit, so the next gap doesn't stall again. With 6 s gaps every 90 s, 1 stall instead of 5,
  about 4 s further behind live. Measured with simulated gaps: the real channels didn't repeat theirs during the test.
- **Several tabs:** if the tab playing sound closes or leaves its channel, another visible one takes over, and clicking
  the video of a muted window gives it the sound without pausing it. Hidden tabs wait to refresh your followed channels until
  you come back to them.
- **Security:** the TV app creates its own localhost certificate on each install, instead of shipping one with its private
  key. Electron 44.10.2, and zod and Vite updated for their advisories.

## How it removes ads

Twitch inserts ads into the stream itself, and each viewer session gets them separately. GoodTTV:
- opens several guest sessions of the same channel at once: the web player's, the embedded player's, the popout's and
  the Android app's;
- takes each video segment from a session that is not showing an ad and splices them together using the sequence
  numbers Twitch gives them;
- if every session is in an ad at the same time, fills the gap with the stream's recording (the VOD) until the
  broadcast is back.

The fill needs the channel's VOD to be public and to arrive in time; otherwise the picture freezes while the break
lasts. There are three delay modes: Adaptive (the default), No stalls and Live. Chat is delayed as much as the
picture, so they stay roughly in step.

In the extension, across several channels and 12 starts, the first frame arrives in 0.86 s (median) and 0.06 % of
frames are dropped, with no stalls ([details](docs/verificacion/hasta-0.2.0.md#rendimiento-del-reproductor-propio), in Spanish).

## Browser

An extension that opens GoodTTV in a tab of its own, made for mouse and keyboard. The same code runs in Chrome and
Firefox.

![Extension home: thumbnails of followed channels that are live, who is streaming first; on the left, the column of followed channels](docs/media/escritorio-inicio.jpg)

- **Home:** your followed channels that are live, the channels you watched last, popular streams, which also show without an account, and the title at the top switches to the VODs you left
  halfway.
- **Pinned channels in the extension and on Android.** Use the pin button on a channel, even when it is offline.
  Live pins appear at the top of Home and the browser sidebar. Collapse the section to see their avatars.
  When none are live, it shows “0 live”. Turn on sync in Settings to share your list across devices.
- **A column with your followed channels that are live,** sorted by viewers or, like Twitch's "Recommended for you",
  by how much you watch each one. It can be collapsed.
- **Search always at the top** (`/`), ranked like twitch.tv's.
- **The channel:** the controls sit on top of the video and hide when the mouse rests: quality, theater mode (`T`),
  full screen (`F`, with its own chat beside it), chat (`C`), picture-in-picture and mute (`M`). ↑/↓ switch channel,
  ←/→ move 10 s and `End` goes back to live. If the channel keeps its VOD, the bar reaches back to the start of the
  broadcast. The volume and the quality are remembered, in other tabs too.
- **Chat** with 7TV, BTTV, FFZ and Twitch emotes. Hovering an emote shows its name. To write, `Tab` and `:` complete
  emotes, or you can pick them from a list.
- **VODs** below each channel. They open in the best quality your connection allows, pick up 5 s before where you
  left off, and show their chat in step with the picture.
- **"Siguiendo"** on a channel you follow. Following and unfollowing open twitch.tv: Twitch's API no longer allows it.
- **Categories:** the most watched on Twitch right now, with their viewer counts, and the streams of each one.
- **Several tabs**, each with its own channel and its own sound, as on twitch.tv: they keep playing when you look away.
- **Starts sooner** when the mouse rests on a channel: it gets it ready.
- **"Abrir en GoodTTV"** (open in GoodTTV) in the context menu of twitch.tv links.

![Extension: a VOD with its controls, its chat and the channel's other videos below](docs/media/escritorio-vod.jpg)

**Install:** it is not in the stores. Download it from the
[releases](https://github.com/mateozariquiey/GoodTTV/releases).
- **Zen** (and Firefox Developer Edition or Nightly), with `goodttv-0.8.2.xpi`: in `about:config`, set
  `xpinstall.signatures.required` to `false`. Then, in `about:addons`, gear menu → "Install Add-on From File…".
- **Firefox:** it only accepts unsigned add-ons temporarily: `about:debugging` → "This Firefox" → "Load Temporary
  Add-on…" and the `.xpi`. It is removed when Firefox closes.
- **Chrome and Chromium,** on Windows too, with `goodttv-0.8.2-chrome.zip`:
  1. Unzip it into a folder you will keep.
  2. In `chrome://extensions`, turn on "Developer mode" (top right).
  3. Click "Load unpacked" and choose that folder.

  Do not move or delete the folder afterwards: Chrome loads the extension from it. To update, unzip the new version
  into the same folder and press the reload arrow on the GoodTTV card.

  ![chrome://extensions with "Developer mode" turned on and the "Load unpacked" button highlighted](docs/media/chrome-cargar-en.png)

To build it, `bun run build:navegador` (the extension ends up in `apps/navegador/dist`) or `bun run pack:navegador`
(the `.xpi`). More in [docs/desarrollo.md](docs/desarrollo.md#extensión-de-navegador) (in Spanish).

## Android

**Experimental.** The same ad removal, account and chat, with screens made for touch: Home, search, the most watched categories, the
channel with its chat and videos, VODs and rewinding live. Video plays with Android's own player (Media3) and keeps going with the
screen off, audio only to save data, with its controls in the notification, on the lock screen and on headphones. As
in Twitch's app, a channel you leave keeps playing in a corner, swiping down on the video goes back, and leaving the
app turns it into picture-in-picture.

<p>
  <img alt="Android home: followed channels that are live, each with a small thumbnail" src="docs/media/android-inicio.jpg" width="270">
  <img alt="Android: a channel with the video on top, its card and chat" src="docs/media/android-canal.jpg" width="270">
</p>

It has been tested on one phone only (a Galaxy S25 Ultra with Android 17). Whether chat stays in step with the picture
has been checked by eye, not measured.

**Install** (Android 13 or later): download `GoodTTV-0.8.2.apk` from the
[0.8.2 release](https://github.com/mateozariquiey/GoodTTV/releases/tag/v0.8.2) on the phone and open it. Android will ask you to allow
installing apps from the browser or the file manager, and Play Protect may warn that it does not know the developer.
New versions install over the old one and keep your account, because they are signed with the same key. From a
computer, `adb install -r GoodTTV-0.8.2.apk` does the same. The signing certificate's SHA-256 fingerprint is
`38:CF:EA:F9:1C:2F:8C:C4:B8:35:27:11:BD:77:7F:56:0E:A8:D5:4F:87:37:C4:91:6C:B6:BA:C8:27:32:5A:D6` (`apksigner verify --print-certs` shows it).

To build it you need the Android SDK and JDK 21: see [apps/android/README.md](apps/android/README.md) (in Spanish).

## TV

Made to be used from the couch on a Linux mini PC with a small remote: arrows, OK, Back and Play/Pause. Watch the live
channels you follow, search for channels (also without an account), browse the most watched categories, and read chat with 7TV, BTTV, FFZ and Twitch emotes.
In English or Spanish. The VODs, rewinding and writing in chat of the other apps are not here.

**Status:** since October 2026 it no longer runs on a real TV. It is still built and checked with the automated tests
(unit and end-to-end, in Electron), but nobody uses it day to day. 0.2.2 was the last version tested on the mini PC with
its remote: HDMI audio, hardware video decoding (VA-API), the remote and readability from 3 m
([details](docs/verificacion/0.2.1-0.2.3.md#en-el-mini-pc-la-tv-y-el-mando), in Spanish).

![TV home: followed channels that are live and a preview of the focused one](docs/media/inicio.jpg)

From 0.1.0, with Twitch's official player: [playback](docs/media/reproduccion.jpg) ·
[demo video (84 s, remote keys only)](docs/media/demo.mp4) ·
[search with the on-screen keyboard](docs/media/buscar.jpg) · [quality chooser](docs/media/calidad.jpg)

- **Guide-style home:** on the left, the channels you follow that are live, then the ones you watched recently and
  popular streams; on the right, a large preview of the focused one.
- **Its own ad-free player,** full height, with chat on the right. The title and controls appear when you press a key
  and hide by themselves. ↑/↓ switch channel without leaving playback, and Play/Pause always works. If it fails, it
  says so and offers to try again.
- **Search** with an on-screen keyboard driven by the remote; a physical keyboard works too.
- **Back keeps your place:** leaving playback returns focus to the channel you came from.
- **Account linking from your phone,** with a QR code or a Twitch code. It only asks for read access: your follows and
  chat.

| Remote | Action |
| --- | --- |
| Arrows | Move. During playback, ↑/↓ switch channel |
| OK (Enter) | Select |
| Back (Escape, Back, Backspace) | Go back |
| Play/Pause (or Space) | Pause or resume at any time |

**Install:** download the AppImage from the [releases](https://github.com/mateozariquiey/GoodTTV/releases) (Linux
x86_64) and run it; it starts full screen and needs `libfuse2`. To build it:

```bash
bun install --frozen-lockfile
bun run build && bun run start   # in a window, for testing
bun run package:appimage         # apps/tv/dist/GoodTTV-0.8.2-x86_64.AppImage
```

## The code

A monorepo with Bun workspaces:

| Folder | Contents |
| --- | --- |
| `apps/navegador` | The extension (Manifest V3) |
| `apps/android` | The Android app (Kotlin and the web interface, built with Gradle; not a Bun workspace) |
| `apps/tv` | The TV app (Electron) |
| `packages/sin-anuncios` | Session splicing and VOD fill |
| `packages/interfaz` | What the interfaces share: player, chat and data |
| `packages/servicios` | Account, Twitch API (Helix), chat and storage |
| `packages/contratos` | The API types shared by every app |

Requirements: Node.js 24 or later and Bun 1.4.2.

```bash
bun install --frozen-lockfile
bun run verify   # Biome, TypeScript, unit tests and builds (Android is built apart, with Gradle)
```

The design documents are in Spanish: [architecture](docs/arquitectura.md), [decisions](docs/decisiones.md),
[development](docs/desarrollo.md) and [verification](docs/verificacion.md). Some paths they mention
(`investigacion/`, `herramientas/`, `.lab/`) belong to the working repo and are not published.

## Origin

GoodTTV started as a variant of [VacuumStream](https://github.com/eliottness/VacuumStream) 0.2.1 by Eliott Bouhana,
MIT licensed. This repository keeps its full history. From VacuumStream, the TV app keeps:
- the main process and its security model: isolation and verified IPC;
- code-based sign-in and the token store;
- the Helix adapter;
- the spatial focus algorithm and packaging with electron-builder.

The rest is GoodTTV's own: the TV, desktop and phone interfaces, chat with third-party emotes, the ad-free player, the
extension and the Android app. The reasons behind each decision are in [docs/decisiones.md](docs/decisiones.md).

## Contributing

Issues and pull requests are welcome, in English or Spanish. See [CONTRIBUTING.md](CONTRIBUTING.md) and, for security
reports, [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE), keeping VacuumStream's original attribution. Twitch is a trademark of Twitch Interactive, Inc. GoodTTV
is not affiliated with or endorsed by Twitch. Third-party emotes are loaded from the public 7TV, BetterTTV and
FrankerFaceZ services.
