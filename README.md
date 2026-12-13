# untube

[![npm version](https://img.shields.io/npm/v/untube.svg)](https://www.npmjs.com/package/untube)
[![npm downloads](https://img.shields.io/npm/dm/untube.svg)](https://www.npmjs.com/package/untube)
[![node version](https://img.shields.io/node/v/untube.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)
[![Socket Badge](https://socket.dev/api/badge/npm/package/untube)](https://socket.dev/npm/package/untube)
[![License](https://img.shields.io/npm/l/untube.svg)](LICENSE)

A lightweight, extremely fast YouTube video downloader and metadata scraper for Node.js. Ported from the core extraction logic of [yt-dlp](https://github.com/yt-dlp/yt-dlp).

---

## Table of Contents
- [Installation](#installation)
- [Fetching Metadata (Basic Usage)](#fetching-metadata-basic-usage)
- [Downloading Videos (Streaming)](#downloading-videos-streaming)
- [Configuration Options](#configuration-options)
- [SABR Downloads](#sabr-downloads)
  - [Signed-in playback and format discovery](#signed-in-playback-and-format-discovery)
  - [Manual fallback after a soft block](#manual-fallback-after-a-soft-block)
- [Format Selection & Merging](#format-selection--merging)
- [Format Utilities](#format-utilities)
- [YouTube Music Search](#youtube-music-search)
- [Cookie Handling](#cookie-handling)
- [API Reference](#api-reference)
- [Development](#development)
- [Disclaimer](#disclaimer)
- [License](#license)

---

## Installation

**npm**
```bash
npm install untube
```

**pnpm**
```bash
pnpm add untube
```

**yarn**
```bash
yarn add untube
```

**bun**
```bash
bun add untube
```

---

## Fetching Metadata (Basic Usage)

If you only need video details without downloading the stream, use `untube.getVideoInfo()`. This is the fastest way to get metadata.

```typescript
import untube from 'untube';

// Basic usage
const info = await untube.getVideoInfo('dQw4w9WgXcQ');

// A full URL works too — watch links, youtu.be, /shorts/, /embed/, /live/,
// music.youtube.com, and `list=RD…` radio/mix links (the playing video's ID)
const fromUrl = await untube.getVideoInfo('https://www.youtube.com/shorts/PBA1M5rNOuk');

console.log('Title:', info.title);
console.log('Views:', info.view_count);
console.log('Duration:', info.duration, 'seconds');

// With options (e.g., proxy or cookies)
const infoWithProxy = await untube.getVideoInfo('dQw4w9WgXcQ', {
    proxy: 'http://user:pass@host:port',
    cookies: './cookies.txt'
});
```

---

## Downloading Videos (Streaming)

`untube` provides a readable stream that you can pipe anywhere (e.g., to a file, to `fluent-ffmpeg`, or an HTTP response).

```typescript
import fs from 'node:fs';
import untube from 'untube';

// Setup AbortController to cancel download if needed
const controller = new AbortController();

// Start downloading a video
const stream = untube('dQw4w9WgXcQ', {
    format: 'highestvideo', // Select quality
    signal: controller.signal, // Optional: pass the abort signal
});

// Listen to events
stream.on('info', (info, format) => {
    console.log(`Downloading: ${info.title}`);
    console.log(`Selected Format: ${format.resolution} (${format.container})`);
});

stream.on('progress', (progress) => {
    // Progress event is only available in 'parallel' mode (default)
    console.log(`Progress: ${progress.percent}% (${progress.downloadedBytes} bytes)`);
});

stream.on('error', (err) => {
    console.error(`Error: ${err.message}`);
});

// Pipe the stream directly to a file
stream.pipe(fs.createWriteStream('video.mp4'));
```

---

## Configuration Options

### `untube(idOrUrl, options)`

`idOrUrl` accepts a video ID or a YouTube URL (watch, `youtu.be`, `/shorts/`, `/embed/`, `/live/`, `music.youtube.com`, or a `list=RD…` mix link).
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `format` | `string` | `'highest'` | Quality preset (e.g., `'highestaudio'`, `'1080p'`) or specific `itag`. |
| `filter` | `string \| function` | `undefined` | Filter formats (e.g., `'audioonly'`, `'videoonly'`). |
| `mode` | `'parallel' \| 'sequential'` | `'parallel'` | Download strategy. `'parallel'` is faster; `'sequential'` is better for live playback. |
| `sabr` | `boolean` | `false` | Force WEB SABR playback. Overrides `client`. |
| `proxy` | `string` | `undefined` | Proxy URL (HTTP/HTTPS). |
| `cookies` | `string \| RawCookie` | `undefined` | Path to Netscape cookie file or `RawCookie` instance. |
| `signal` | `AbortSignal` | `undefined` | Signal to abort the download. |

### `untube.getVideoInfo(idOrUrl, options)`
| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `sabr` | `boolean` | `false` | Force WEB SABR playback. Overrides `client`. |
| `proxy` | `string` | `undefined` | Proxy URL (HTTP/HTTPS). |
| `cookies` | `string \| RawCookie` | `undefined` | Path to Netscape cookie file or `RawCookie` instance. Cookie files are updated in place with rotations/deletions from YouTube's `Set-Cookie` responses. |
| `client` | `string` | `undefined` | Force a specific InnerTube client (`visionos`, `mweb`). Defaults to trying them in that order. |
| `potProviderUrl` | `string` | `undefined` | Optional bgutil-compatible PO token provider. Accepts either a base URL (e.g. `http://127.0.0.1:4416`) or the full `/get_pot` endpoint. **When omitted, tokens are minted in-process** and cached in memory. |

> **Note on PO tokens:** `mweb` and `web` need a PO token for playback. A successful `visionos` request skips the minter. Token minting runs in-process by default: the first call that needs one costs a few seconds (it boots a sandbox and evaluates YouTube's BotGuard interpreter), and later calls reuse the cached token or mint in well under a second. `closeMinter()` releases all local minter sessions if you want the process to exit promptly. Local minting uses the configured `proxy`; sessions and token caches are separated by proxy URL. Integrity tokens refresh before their reported expiry, and cached PO tokens never outlive that expiry.

GVS tokens for `mweb` and `web` bind to the video ID when YouTube enables the content-token experiment, otherwise to the full account Data Sync ID for logged-in sessions or visitor data for guests. Missing account binding fails explicitly instead of minting a guest token. Provider binding echoes must match the requested binding and never replace visitor data.

For direct formats, `getVideoInfo()` probes a final media URL after signature solving and token attachment. If the CDN returns 403 for `mweb`, it discards cached tokens for that proxy, resets the local minter, and retrieves fresh metadata once. A repeated 403 fails or falls back to another available client. Minting failures on `mweb` now reject the request instead of returning URLs without a PO token. Network errors during the probe remain best-effort.

---

## SABR Downloads

> [!WARNING]
> **SABR is experimental for long videos.** Downloads may slow to playback speed or stall. In a test with a 10-minute 35-second video, downloads stalled after the first 60-70 seconds of media. The tests ended before we could confirm whether the downloads would resume.
>
> For faster downloads, try direct URLs first (omit `sabr`). If you use SABR, set a timeout appropriate for the full download (for example, `signal: AbortSignal.timeout(120_000)` for two minutes) and handle retries in your application.

Pass **`sabr: true`** to `untube()` or `untube.getVideoInfo()` to force WEB SABR playback for on-demand videos. This option overrides `client`. Cookies are optional.

| Option | Playback behavior |
| --- | --- |
| Omitted or `sabr: false` | Try direct URLs only. SABR-only responses count as soft blocks. |
| `sabr: true` | Use WEB SABR only. If unavailable, the request fails. |

### Download audio or video

This example saves AAC audio (itag 140). To save a video-only MP4 from the same sample, change the format to `'160'` and the filename to `video.mp4`. Available itags vary by video.

```js
import untube from 'untube'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

try {
    const audio = untube('jNQXAC9IVRw', { sabr: true, format: '140' })
    await pipeline(audio, createWriteStream('audio.m4a'))
} finally {
    await untube.closeMinter()
}
```

When `format.protocol === 'sabr'`, `format.url` is a shared streaming endpoint. Use `untube()` to handle the protocol. Each download outputs one track. Video downloads also receive and discard companion audio. SABR uses its own streaming mode and does not emit percentage progress. Live streams are unsupported.

### Signed-in playback and format discovery

Use the same options for metadata and playback. The cookie file uses [Netscape format](#cookie-handling) and may be updated during playback. Remove the `cookies` field for guest access.

```js
import untube from 'untube'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

const id = 'jNQXAC9IVRw'
const options = { sabr: true, cookies: './cookies.txt' }

try {
    const info = await untube.getVideoInfo(id, options)
    console.log('Player login', info.logged_in)
    console.table(info.formats.map(({ format_id, protocol, ext, resolution }) =>
        ({ format_id, protocol, ext, resolution })
    ))

    const video = untube.chooseFormat(info.formats, { quality: 'highestvideo' })
    const stream = untube(id, { ...options, format: video.format_id })
    await pipeline(stream, createWriteStream(`video.${video.ext}`))
} finally {
    await untube.closeMinter()
}
```

### Manual fallback after a soft block

Your application controls retries. This example retries audio extraction once with SABR when the direct clients report a soft block. Other errors propagate to the caller.

```js
import untube from 'untube'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

const id = 'jNQXAC9IVRw'
const download = sabr => pipeline(
    untube(id, { sabr, format: '140' }),
    createWriteStream('audio.m4a')
)

try {
    await download(false)
} catch (error) {
    if (!error.message.includes('Soft-block detected')) throw error
    await download(true)
} finally {
    await untube.closeMinter()
}
```

### Testing SABR locally

Run `node scripts/test-sabr.mjs` after building to test audio and video against YouTube. Pass a cookie file as the first argument to test a signed-in session without modifying the file.

## Format Selection & Merging

> **⚠️ Important Note on Video & Audio:**  
> YouTube separates most video and audio into different streams (DASH formats). 
> 
> - If you choose a video-only format (like `highestvideo`), the resulting file will **not have sound**. 
> - If you want a single file with both video and audio, you must download the video and audio streams separately and merge them yourself using a tool like **ffmpeg**.

### Common Presets
- **Presets:** `'highest'`, `'lowest'`, `'highestaudio'`, `'lowestaudio'`, `'highestvideo'`, `'lowestvideo'`.
- **Resolutions:** `'1080p'`, `'720p'`, etc.
- **Format ID / itag:** Use specific itags like `'137'` (1080p video-only) or `'140'` (m4a audio).

---

## Format Utilities

`untube` includes utility functions to help you manage and filter formats from the `info` object.

```typescript
const info = await untube.getVideoInfo('videoId');

// 1. Filter formats using presets
// Available presets: 'audioandvideo', 'video', 'videoonly', 'audio', 'audioonly'
const audioOnly = untube.filterFormats(info.formats, 'audioonly');

// 2. Filter using custom logic
const mp4Only = untube.filterFormats(info.formats, f => f.container === 'mp4');

// 3. Choose a specific format manually
const bestAudio = untube.chooseFormat(info.formats, { quality: 'highestaudio' });

// 4. Sort formats from highest to lowest quality
const sorted = untube.sortFormats(info.formats);

// 5. Pull a video ID out of any YouTube URL (returns null if there is no single video)
const id = untube.extractVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc'); // 'dQw4w9WgXcQ'
```

---

### `untube.ytmusic(query, options)`
Search for songs or videos directly from YouTube Music.

```typescript
import untube from 'untube';

// Basic usage
const results = await untube.ytmusic('Never gonna give you up');

// With options (e.g., proxy or cookies)
const resultsWithProxy = await untube.ytmusic('Never gonna give you up', {
    proxy: 'http://user:pass@host:port',
    cookies: './cookies.txt'
});

console.log('Top Result:', results[0].title);
console.log('Artist:', results[0].artist);
console.log('Album:', results[0].album);
console.log('Duration:', results[0].duration, 'seconds');
```

### `untube.ytmusic.getTrackInfo(idOrUrl, options)`
Fetch detailed track metadata (title, artist, album, duration, thumbnails) directly from YouTube Music by track video ID or URL.

```typescript
import untube from 'untube';
// or import { getTrackInfo } from 'untube';

// Fetch track metadata by YouTube Music URL or ID
const track = await untube.ytmusic.getTrackInfo('https://music.youtube.com/watch?v=dQw4w9WgXcQ');

console.log('Title:', track.title);
console.log('Artist:', track.artist);
console.log('Album:', track.album);
console.log('Duration:', track.duration, 'seconds (', track.duration_string, ')');
console.log('Thumbnail:', track.thumbnail);
```

---

## Cookie Handling

Using cookies is highly recommended to avoid rate limits, access age-restricted videos, or bypass regional restrictions.

The default client order stays `visionos` then `mweb` even when cookies are supplied. The watch page can be signed in while `visionos` plays as a guest. For account playback, pass `{ client: 'mweb', cookies: 'cookies.txt' }` for direct URLs or `{ sabr: true, cookies: 'cookies.txt' }` for WEB SABR. Check `info.logged_in` to see the playback status.

### 1. Using a File (Netscape format)
Export cookies in **Netscape format** from your browser (e.g., using "Get cookies.txt LOCALLY" extension) and provide the file path:
```typescript
untube('videoId', { cookies: './cookies.txt' });
```

### 2. Advanced: Remote Storage (Database)
Use the `RawCookie` class for custom read/write logic (e.g., storing in a database):
```typescript
const myRawCookie = new untube.RawCookie(
    async () => await fetchFromDB(), // Must return Netscape string
    async (newCookies) => await saveToDB(newCookies)
);
untube('videoId', { cookies: myRawCookie });
```

---

## API Reference

### `VideoInfo`
| Property | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` | Video ID. |
| `title` | `string` | Video title. |
| `description` | `string` | Video description. |
| `duration` | `number` | Duration in seconds. |
| `view_count` | `number` | Total views. |
| `uploader` | `string` | Channel name. |
| `thumbnail` | `string` | Highest resolution thumbnail URL. |
| `formats` | `YouTubeFormat[]` | Array of available formats. |
| `captions` | `YouTubeCaption[]` | Array of available subtitles. |
| `logged_in` | `boolean \| null` | Playback login status. Always `false` for guest-only `visionos`. For `mweb` and WEB SABR, the player response takes precedence over the watch page. |
| `watch_logged_in` | `boolean \| null` | Watch-page login status from `ytcfg.LOGGED_IN`. Returns `null` when unavailable. |
| `has_auth_cookies` | `boolean` | Whether the original cookie jar contained a SAPISID-family cookie and LOGIN_INFO. If true and `watch_logged_in === false`, the session may have expired. |

### `YouTubeFormat`
| Property | Type | Description |
| :--- | :--- | :--- |
| `format_id` | `string` | The itag of the format. |
| `ext` | `string` | File extension (e.g., `'mp4'`, `'webm'`). |
| `resolution` | `string` | e.g., `'1080p'`, `'audio only'`. |
| `vcodec` | `string` | Video codec. `'none'` for audio-only. |
| `acodec` | `string` | Audio codec. `'none'` for video-only. |
| `filesize` | `number \| null` | File size in bytes. |
| `url` | `string` | Direct streaming URL or shared SABR endpoint. |
| `protocol` | `string` | Check for `sabr` before using the URL directly. |

### `YTMusicTrackInfo`
| Property | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` | YouTube Music track video ID. |
| `title` | `string` | Track title. |
| `artist` | `string` | Artist name. |
| `album` | `string \| undefined` | Album title if available. |
| `duration` | `number \| undefined` | Track duration in seconds. |
| `duration_string` | `string \| undefined` | Formatted duration string (e.g., `'3:34'`). |
| `thumbnail` | `string` | Highest resolution thumbnail URL. |
| `thumbnails` | `any[]` | Array of available thumbnail objects. |
| `webpage_url` | `string` | Full YouTube Music webpage URL. |

---

## Development

```bash
npm install   # installs dependencies and runs the build
npm run build # regenerates the sandbox assets, then compiles with tsc
```

The sandbox scripts in `assets/` are inlined into `src/pot/sandbox/assets.generated.ts` at build
time. That file is generated and not committed, so after editing `assets/page/*.js` or
`assets/vendor/*.js`, run `npm run build` again to embed the new source in `dist/`.

There is no automated test suite; `dev-test/` holds scratch scripts used during development.

## Disclaimer

This project is created for educational purposes only. Users are responsible for complying with YouTube's Terms of Service and local copyright laws.

## License

This project is licensed under the [GPL-3.0-or-later](LICENSE).

It was Unlicense (public domain) up to and including 3.1.0. PO token minting is implemented
in-process from 4.0.0 on, which brings in code that cannot be relicensed permissively:

- `src/pot/**` — ported from the author's `ytapi` experiment, itself derived from YMusicV4.
- `assets/vendor/*.js` — vendored from [YMusicV4](https://github.com/ymusic-io/YMusicV4), which is
  GPL-3.0. Shipped read-only.

If you need a permissive license, stay on 3.1.0 and keep minting tokens through an external
provider via `potProviderUrl`.
