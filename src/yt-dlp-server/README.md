# yt-dlp companion server

The generator's frontend does **not** talk to YouTube directly. It talks to
this tiny server (it runs on your own machine), which uses
[yt-dlp](https://github.com/yt-dlp/yt-dlp) to read track lists and pipe
media bytes to your browser. The finished files stay in your browser: WAV is
encoded on-device, MP3 is encoded here, MP4 is merged here.

## Setup (one minute)

1. Install Python 3.9+ and [ffmpeg](https://ffmpeg.org/download.html)
   (ffmpeg is required for `.mp3` and for merged `.mp4`; plain audio for
   `.wav` works without it).
2. `pip install yt-dlp`
3. `python server.py` — listens on `http://localhost:8765`.

Keep that terminal window open while you use the generator. The page's
"yt-dlp server" field defaults to `http://localhost:8765`; if you run the
server elsewhere (another port, another machine on your network), type that
address into the field and press **Test** — it is remembered in this browser.

```sh
# custom port / playlist cap / listen address
YTDLP_PORT=8811 YTDLP_MAX_PLAYLIST=100 python server.py
```

## Why a local server?

YouTube only serves media to clients that pass its bot checks, and browser
pages can't: no CORS headers, no PO-token. Public "conversion" APIs work
around that until they get paywalled or blocked. yt-dlp running on your own
machine has your own IP and cookies, so it keeps working — and nothing you
download ever passes through a third party.

Do **not** put this server on the public internet as-is (no auth): anyone
who can reach it can make it download videos.

## Troubleshooting

- **The page says "Can't reach the server" but it's running:** restart it
  (`Ctrl+C`, then `python server.py`) so you're on the latest `server.py` —
  browsers require a private-network permission header that older copies
  didn't send. Then press **Test** on the page (it automatically retries via
  `127.0.0.1` if `localhost` doesn't answer, which fixes IPv4/IPv6 mismatches).
  If it still fails, check that no firewall is blocking local connections.
- **MP3 / merged MP4 fail:** install ffmpeg and make sure it's on your PATH
  (`ffmpeg -version`), then restart the server.
- **`BrokenPipeError: [Errno 32] Broken pipe` in the log:** harmless — some
  client (usually your own browser) opened a connection and closed it before
  reading the reply. The server keeps running; no action needed.
- **The generator and the server must run on the same device.**
  `localhost` always means "this machine": if the server runs on your phone
  (e.g. a-Shell on iOS) but you open the generator on your computer, the
  computer's browser looks for the server on the computer and finds nothing.
  Open the generator in the same phone's browser instead (or run the server
  on the computer).
