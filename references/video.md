# Video

A video URL becomes a transcript with a `[mm:ss]` stamp per paragraph, frames, or a corpus of several
videos. It all runs here through `yt-dlp`, without an API or a key.

## Which URLs

`fetch` recognises YouTube, Vimeo, Dailymotion, Twitch, TED, Loom, TikTok, Instagram reels, Facebook, X,
Bilibili and Rumble; other URLs are read as pages. `video fetch|frames|list` take any URL that yt-dlp reads.
A post without a video is read as a page.

## Where the words come from

The first that gives enough text wins, and the header names it:

| Source | What | Cost |
| --- | --- | --- |
| `manual-subs` | The site's subtitles: `--lang`, else the video's language, else English | Seconds |
| `auto-subs` | YouTube's recognition in the video's own language | Seconds |
| `whisper` | Local transcription with `uvx` and `ffmpeg` | Minutes, and about 500 MB the first time |

- The header names the track. If its language is not the video's, it is a translation: do not quote it as
  the speaker's words.
- Whisper stops after 3 videos per process (`WEBINDEX_WHISPER_MAX`, 0 for none) and 30 minutes per video.
- `WEBINDEX_VIDEO_ENGINES` picks the sources and their order.

## When it fails

| Note | Do |
| --- | --- |
| `install yt-dlp` | Offer the install |
| `YouTube refused yt-dlp` | Update yt-dlp first; `doctor` shows its age |
| `asks yt-dlp to log in`, `age-restricted` | Needs the user's own session: `WEBINDEX_YTDLP_ARGS="--cookies-from-browser firefox"`. It reads their cookies, so ask first |
| `under DRM` | Subtitles only |
| `a list of videos` | `video list` |
| private, members only, removed | Nothing: say so |
| `transcript too sparse` | Music or silence. Look at the frames |

## Keep it, then ask

`video fetch <url>` writes `<dir>/<key>/TRANSCRIPT.md`, `segments.json` and `meta.json`, and the next call
reuses them (`--refresh` to read again; if that fails, the old copy stays and the note gives its date).
`video search "<question>"` ranks passages of every kept video, each with its stamp and a link to that second.
The directory is `--out`, else `WEBINDEX_VIDEO_DIR`, else a temp one.

In a signed link, the secret part is replaced by `REDACTED` in everything that is kept. `video frames` then
needs the full link again.

## Frames

`video frames <url|id|dir> [--effort low|med|high]` keeps up to 20, 50 or 100 images, at scene changes and
chapter starts. `FRAMES.md` pairs each with what was said around it. Open the images: slides and code are not
in the transcript.

## Several videos

`video list <playlist|channel> --limit <n>` reads each one and writes `CORPUS.md`, which names them `V1` to
`Vn`. A video that fails keeps its number, with the reason. `video search` there labels its hits `V1`…`Vn`.

## Cite

`[12:34]`, or `[V2 12:34]` in a corpus: the start of the segment that says it.

## Over MCP

`webindex_video_fetch`, `_search`, `_frames`, `_list`. On a server with `--public-only`, `--extract-root` or
`--allow-remote`, only the known hosts are read, lists only from YouTube, and `dir` is a name, not a path.
With `WEBINDEX_NO_WRITE`, frames and lists refuse.
