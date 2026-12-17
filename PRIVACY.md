# Privacy

GoodTTV is a personal open-source project. Its apps have no servers of their own: nothing you do in them is sent to
the developer, and there are no analytics, ads or trackers. This page describes the browser extension; the Android and
TV apps work the same way.

## What stays on your device

The extension keeps its data in your browser profile, in the extension's own storage. It is not encrypted there.
- **Your Twitch session,** if you link your account: the access and refresh tokens Twitch gives GoodTTV, and your
  account's login, id and granted permissions.
- **Your settings:** the delay mode, chat size and visibility, the order of your followed channels, and the volume.
- **Pinned channels.** GoodTTV remembers whether you last pinned or unpinned each channel and when. Keeping
  unpin actions helps prevent older devices from adding channels back. Whether the section is collapsed stays local.
- **What you have watched:** the channels you opened recently, where you left each VOD, how many minutes you watch each
  channel (only to sort your followed channels; it fades over time), and the last Home screen, to show it at once
  when you open GoodTTV.
- **A cache** of channel profile pictures (kept for a week) and of the connection speed measured on the last VOD.

- **Sync,** only if you turn it on: its code and when it last synced.

"Log out" in Settings deletes the Twitch session and the saved Home screen. Removing the extension deletes everything
on your device.

## What is sent, and to whom

- **Twitch** (`twitch.tv`, `ttvnw.net`, `live-video.net`, `cloudfront.net`, `jtvnw.net`): the requests needed to play
  streams and VODs, search, check which pinned channels are live, and show their chat, as any Twitch player does. To speed up playback,
  GoodTTV may request playlists from Twitch for channels in view and nearby channels before you open them.
  If you link your account, its token goes
  with the requests that need it: your followed channels, reading chat and, if you allow it, the messages you write in
  chat and your emotes. Linking uses Twitch's own sign-in page, so GoodTTV never sees your password.
- **7TV, BetterTTV and FrankerFaceZ:** the Twitch id of the channel you open, to load its emotes.

- **Public Nostr relays, only if you turn on sync** (off by default; in Settings): `nos.lol`, `relay.primal.net`,
  `offchain.pub`, `nostr.mom` and `relay.nostr.net`. They are run by third parties, not by GoodTTV. Sync shares the
  channels you opened recently, where you left each VOD and the latest pin or unpin action for each channel
  between your own devices. Sync includes the 2,048 most recently changed channels. Each device publishes that data
  encrypted with a key derived from a code that only your devices have, so the relays cannot read it. They do see each
  device's IP address, a public key that is the same for all your devices, the size of the data and when it is
  published. Turning sync off on a device asks the relays to delete what that device published, and what is left
  expires by itself after 90 days without syncing. Anyone who has the code can read what is synced, so treat it like
  a password. Firefox asks for your permission before the extension sends this data.

Nothing else is sent anywhere. Twitch's and those services' own privacy policies apply to what they receive.

## Permissions

- **`storage`:** to keep the data above on your device.
- **`contextMenus`:** for "Abrir en GoodTTV" when you right-click a twitch.tv link.
- **Access to the sites listed above:** to play streams and VODs and to load chat and emotes from the extension's own
  tab.
- **Browsing activity** (Firefox only, optional): asked when you turn on sync, and given up when you turn it off.

## Contact

Questions or concerns: open an issue at [github.com/mateozariquiey/GoodTTV](https://github.com/mateozariquiey/GoodTTV/issues),
or see [SECURITY.md](SECURITY.md) to report something privately. English or Spanish is fine.
