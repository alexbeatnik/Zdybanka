# Zdybanka

<img src="web/img/logo.svg" alt="" width="160">

A social network for your home. Each device keeps its own database, and people exchange news when their devices are on the same network. There is no cloud and no company in the middle.

*Zdybanka* (Здибанка) comes from a Ukrainian word for a get-together. The interface is in English and Ukrainian.

[Download](https://github.com/alexbeatnik/Zdybanka/releases) · [Run from source](#run-from-source) · [Security](SECURITY.md) · [Докладний посібник українською](docs/GUIDE.uk.md)

![The feed in the desktop app: a post with a mountain landscape, with friends online on the right](docs/screenshots/desktop-feed.webp)

| Music | Chat |
|---|---|
| ![The music library in the desktop app](docs/screenshots/desktop-music.webp) | ![A chat with a photo in the desktop app](docs/screenshots/desktop-chat.webp) |

On Android:

<p>
  <img src="docs/screenshots/android-feed.webp" alt="The feed on a phone" width="30%">
  <img src="docs/screenshots/android-music.webp" alt="The music library on a phone" width="30%">
  <img src="docs/screenshots/android-chat.webp" alt="A chat with a photo on a phone" width="30%">
</p>

## What it does

- **Feed and profiles.** Posts with photos, video and music, reactions, comments, albums, bookmarks and search.
- **Chats.** Private and group messages, voice messages, files, stickers and reactions.
- **Video.** Your own library with series and seasons, subtitles and audio tracks. **Continue watching** opens the episode you stopped at, at the same second, then the next one.
- **Music.** Albums, artists, playlists, lyrics, an equaliser and a shared queue.
- **Podcasts.** Find a show in the open Apple Podcasts directory or by its RSS address, subscribe, listen from where you stopped and save episodes. No accounts on other sites.
- **Films, music and photos from a disk.** Add a folder from the computer, a USB drive or a NAS (`smb://…`). Files are played from where they are and are never changed.
- **Watch and listen together.** Everyone's player stays in sync.
- **Family.** A shared calendar with reminders, shopping lists and private albums.
- **News.** Posts from public Telegram channels, without a Telegram account.
- **Friends nearby.** Devices find each other on the network. You confirm a six-digit code once, and after that posts, messages and media are exchanged whenever you meet.
- **Several devices of your own.** A phone and a laptop can share one profile.

## Install

Get the file for your system from [Releases](https://github.com/alexbeatnik/Zdybanka/releases):

| System | File |
|---|---|
| macOS, Apple silicon | `Zdybanka-<version>-arm64.dmg` |
| macOS, Intel | `Zdybanka-<version>-x64.dmg` |
| Windows 10 or later | `Zdybanka-Setup-<version>.exe` |
| Linux, x86-64 | `Zdybanka-<version>-x86_64.AppImage` or `Zdybanka-<version>-amd64.deb` |
| Android, arm64 | `Zdybanka-<version>-android-arm64.apk` |

The first time you open it:

- **macOS** blocks apps without a developer certificate. Open **System Settings → Privacy & Security** and choose **Open Anyway**. When macOS asks about devices on your local network, allow it, or friends nearby will not be found.
- **Windows** may show SmartScreen. Choose **More info → Run anyway**.
- **Linux**: make the AppImage executable with `chmod +x`, or install the `.deb`.
- **Android** asks you to allow installing apps from the browser or file manager. A new version installs over the old one and keeps your data.

The desktop app does not include [ffmpeg](https://ffmpeg.org). Install it to compress videos and to play formats such as MKV and AVI:

| System | Command |
|---|---|
| macOS | `brew install ffmpeg` |
| Debian, Ubuntu, Raspberry Pi OS | `sudo apt install ffmpeg` |
| Windows | `winget install ffmpeg` |

The Android app already has it.

**Language.** The app starts in the language of your system. Change it on the sign-in page or in **Settings → Appearance**.

**Updates.** Once a day the app asks GitHub if there is a newer version and offers the right file. It never downloads or installs anything by itself. You can turn the check off in **Settings → About**.

## Run from source

You need [Node.js](https://nodejs.org) 22.13 or later.

```bash
npm install
```

```bash
npm start
```

Open `http://localhost:3000`. The server also prints the addresses for other devices on the network. One device has one account: whoever signs up first owns the device, and after that it offers only sign-in. Everyone else runs Zdybanka on their own device.

To look around with sample people and posts, run this first. It creates the users olena, taras, maria and andriy with the password `demo1234`:

```bash
npm run demo
```

### Docker

```bash
docker compose up -d --build
```

The data is stored in `./data`, and ffmpeg is included in the image.

### Desktop app

Run `npm install` in the root folder first, then:

```bash
cd desktop && npm install && npm start
```

`npm run dist` builds an installer for your system in `desktop/dist/`.

### Android app

The phone runs the full server with its own database. You need Java 21, the Android SDK with NDK, Python 3 and GNU make 4. The first build compiles Node.js and ffmpeg for Android and can take a few hours.

```bash
cd mobile && npm install && npm run node:android && npm run ffmpeg:android && npm run add:android && npm run apk
```

There is also an iOS client (`npm run add:ios`). It connects to a server on another device and is not a node by itself.

## Settings

All environment variables are optional. These are the main ones, and the full list is in the [guide](docs/GUIDE.uk.md#налаштування) (in Ukrainian).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | server port |
| `HOST` | `0.0.0.0` | network interface; `127.0.0.1` means this computer only |
| `DATA_DIR` | `./data` | where the database and uploads are stored |
| `REGISTRATION` | `open` | `closed`: the account can be created only on the device itself, not from another one on the network |
| `WEB_LANG` | — | `en` or `uk`: the language of pages for people who have not chosen one |
| `VIDEO_RES` | `360` | uploaded videos are compressed to this height |
| `MEDIA_COMPRESS` | `1` | `0` turns off video and audio compression |
| `LIBRARY_CACHE_GB` | `20` | space for converted copies of videos and music from a disk |
| `TELEGRAM` | `1` | `0` turns off news from Telegram channels |
| `PODCASTS` | `1` | `0` turns off podcasts |
| `P2P` | `1` | `0` turns off exchange with friends nearby |
| `P2P_DISCOVERY` | `1` | `0`: do not look for devices, connect only by address |
| `P2P_SPACE_GB` | `10` | space for media from other devices; `0` means no limit |
| `DEVICE_NAME` | computer name | how friends see this device |
| `UPDATE_CHECK` | `1` | `0` turns off the check for a new version |

Disk folders and news channels are managed in **Settings → This device**. There are console commands too, for example to set a new password:

```bash
npm run device -- help
```

## Backup

Everything is in the data folder: stop the server and copy it. There is also an encrypted backup. Put a long password in a private file outside the data folder, then:

```bash
export ZDYBANKA_PASSWORD_FILE="$HOME/.config/zdybanka/backup-password"
```

```bash
npm run backup -- create /Volumes/Backup/zdybanka-copy
```

```bash
npm run backup -- verify /Volumes/Backup/zdybanka-copy
```

`npm run backup -- restore <copy> <new folder>` restores it. The copy cannot be opened without the password.

## Development

| Folder | What is inside |
|---|---|
| `server/` | Express 5, SQLite (`node:sqlite`), WebSocket, exchange between devices |
| `web/` | the client: plain JavaScript without a build step |
| `desktop/` | the Electron app |
| `mobile/` | the Capacitor app: a full node on Android, a client on iOS |
| `e2e/` | interface tests written in plain sentences for [Manul](https://github.com/alexbeatnik/manul-browser) |

```bash
npm test
```

```bash
npm run test:e2e
```

```bash
npm run test:desktop
```

The tests use temporary data and never touch yours. They run on every pull request, on macOS, Windows and Linux. The code comments and most of the technical documentation are in Ukrainian.

- [REST API and WebSocket events](docs/API.md) (in Ukrainian)
- [How devices exchange data](docs/P2P.md) (in Ukrainian)
- [Tests and releases](docs/RELEASING.md)
- [Security](SECURITY.md)

## Licence

[Apache License 2.0](LICENSE). Copyright 2026 Oleksii Poliakov.

The Android app includes ffmpeg built with x264, distributed under [GPL 2.0 or later](https://www.gnu.org/licenses/old-licenses/gpl-2.0.html). It is a separate program that the app runs. Its source is [ffmpeg 9.1](https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz) and [x264](https://code.videolan.org/videolan/x264), and the build steps are in [`mobile/scripts/build-ffmpeg-android.sh`](mobile/scripts/build-ffmpeg-android.sh).
