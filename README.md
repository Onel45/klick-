# Klick

Paste a link or upload a long video and get a gallery of finished, captioned, vertical clips, the way OpusClip works. Open any clip in the full editor to fine-tune it.

## Run it

You need Node 20+, ffmpeg and yt-dlp on the machine.

    npm install
    npm start            # http://localhost:3000

With Docker (includes ffmpeg, yt-dlp and the caption font):

    docker build -t klick .
    docker run -p 3000:3000 -e GROQ_API_KEY=... klick

## Features

- **One-step clips**: paste a link or upload, pick length, count, shape and caption template (optionally a topic or a time window), press Get clips. Klick downloads, transcribes, finds the best moments and renders every clip. You get a gallery with a 0-100 score, Hook/Pace/Emotion/Energy sub-scores, a title, a post description and hashtags for each clip.
- **Apply to all**: change the caption template or shape and re-render every clip, or download everything as a .zip.
- **Edit any clip**: Edit opens it in the timeline editor (trim, retype captions, cut words), then Update this clip sends it back.
- **Any link**: YouTube, TikTok, Instagram, Facebook, X, Vimeo and direct files (yt-dlp), or upload a file.
- **Auto captions** with word timing. Five styles: Classic, Outline, Karaoke (active word highlighted), Pop (3 words, active word enlarged), One word.
- **AI clips**: finds the best 15-120 s passages, each starting and ending on a full sentence, with a 0-100 score, title and reason. Export one or all.
- **Face and speaker tracking**: "Follow the speaker" pans the vertical crop to the face on screen. With several people it moves to whoever's mouth is moving, and the editor previews the path. The camera glides with eased pans and holds still while the speaker stays near the middle. Speech in the audio is used to ignore mouth movement while nobody is talking. Needs `pip install "opencv-python-headless<5" numpy` (version 5 no longer ships the face models) (Python 3 on the server; set `PYTHON_BIN` if it is not `python3`/`python`).
- **B-roll**: stock footage cutaways (2 to 4 s) at moments chosen from the transcript, from Pexels, with the speaker's audio kept. Claude picks the moments and search terms when `ANTHROPIC_API_KEY` is set, otherwise Klick uses keywords from the sentence. Needs a free `PIXABAY_API_KEY` (pixabay.com/api/docs) or `PEXELS_API_KEY` (pexels.com/api; Pexels sometimes pauses new keys). Creators are credited on each clip card.
- **Reframe**: 9:16, 1:1, 4:5 with face tracking, fill-and-crop (drag to choose focus), blurred background, or black bars.
- **Edit by text**: select words in the transcript and cut them; the preview skips them and the export removes them.
- **Remove silences**, **even out volume**, and a **hook title** for the first seconds.
- Import/export SRT and VTT.

## Speech-to-text (needed for captions, transcript, AI clips)

Pick one:

| Option | Setup |
| --- | --- |
| Groq (free tier, fast) | `GROQ_API_KEY=...` |
| OpenAI or any compatible API | `OPENAI_API_KEY=...`, optionally `STT_BASE_URL`, `STT_MODEL` |
| Offline | `pip install faster-whisper` (model downloads on first use; `WHISPER_MODEL=small`, `WHISPER_DEVICE=cpu|cuda`) |

Whisper does not officially support Kinyarwanda. English, French and Swahili work well; Auto detect handles mixed audio imperfectly.

## Better clip picking (optional)

Set `ANTHROPIC_API_KEY` and Claude re-ranks the top candidates and writes the titles (`KLICK_LLM_MODEL`, default `claude-sonnet-5-5`). Without it, a built-in heuristic scores clips on opening hook, pace, emotional wording, audio energy and clean start/finish.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | 3000 | |
| `ACCESS_CODE` | none | Require a code before anything works. **Set this if the server is public**, otherwise anyone can use it to download videos. |
| `MAX_ACTIVE_JOBS` | 2 | Parallel downloads/renders/transcriptions |
| `MAX_SOURCE_MINUTES`, `MAX_SOURCE_MB`, `MAX_UPLOAD_MB`, `MAX_CLIP_MINUTES` | 180, 3000, 3000, 60 | Limits |
| `PIXABAY_API_KEY` / `PEXELS_API_KEY` | none | Turns on B-roll (Pexels is used if both are set) |
| `KLICK_MAX_HEIGHT` | 720 | Tallest video downloaded from a link (480, 720 or 1080). Lower is faster |
| `YTDLP_EXTRA` | none | Extra yt-dlp options, for example `--limit-rate 5M` |
| `KLICK_TTL_MINUTES` | 180 | Files are deleted after this long unused |
| `YTDLP_COOKIES_FILE`, `YTDLP_COOKIES_FROM_BROWSER` | none | Signed-in cookies for sites that demand them |
| `YTDLP_PROXY` | none | Proxy for downloads |
| `CAPTION_FONT` | Inter | Font name for burned-in captions |

## Things to know

- **YouTube blocks many server IPs** ("confirm you're not a bot"). It usually works when Klick runs on your own computer. On a VPS or cloud host, supply cookies as above or expect failures.
- YouTube changes often. Keep yt-dlp current: `npm run update-ytdlp`.
- Only clip videos you own or have permission to use. Downloading from these sites can break their terms.
- Karaoke and Pop captions rely on word timings. If you edit a caption's text, it falls back to evenly spaced words.
- Face tracking uses OpenCV's Haar detector and mouth movement to guess the speaker. It works best on front-facing, well-lit people, can miss small or turned faces, and can pick the wrong person when two people move at once. If no face is found the crop stays centred. There is no split-screen layout.
- Tests: `npm test` (needs ffmpeg).

## What is different from OpusClip

Klick's face and speaker tracking is a simpler detector than OpusClip's, with no split-screen layout, and there is no AI-generated B-roll (stock footage only), no social publishing, no accounts or credits. Scores come from transcript and audio heuristics unless `ANTHROPIC_API_KEY` is set, in which case Claude re-ranks the top picks and writes the titles, descriptions and hashtags.
