# Pi dictation

In Pi’s prompt, press **Alt+Space** to start the default microphone and **Alt+Space** again to stop. The footer shows the mode and destination. Dictation never presses Enter for you.

- **Review** (default): record one clip. When you stop, its transcript is inserted at the prompt cursor without a confirmation dialog. Edit it there before submitting.
- **`/dictation live`**: paste successive phrases at the current cursor while recording. A local WebRTC voice activity detector gates uploads and keeps a short lead-in so the start of a word isn't clipped. Brief hesitations stay in the same clip for context; a longer pause (about a second) or stopping delivers the phrase. Long phrases split at shorter pauses or, at the latest, after 24 seconds. This is phrase-by-phrase rather than word-by-word streaming.
- **`/dictation review`** switches back. **`/dictation model`** picks a destination for this session. By default the extension follows the active provider, not the active chat model. It asks before using a different provider.
- **Esc** (or **`/dictation cancel`**) cancels recording or pending transcription without inserting anything further. Text already inserted in Live stays editable. Outside dictation, Esc keeps its normal Pi behavior.

## Dictating numbered lists

Say **“Number one, buy bread, two, buy milk, three, buy eggs”** to insert:

```text
1. buy bread,
2. buy milk,
3. buy eggs
```

Pause briefly after each number. In Live, start with **“number one,”** so the first item can be formatted immediately; the next item can arrive in a later clip. Both modes preserve the wording and punctuation inside each item. Formatting runs locally without an extra model call.

## Dictating file references

Say **“open the Pi settings dot JSON file”** or **“open tilde slash dot pi slash agent slash settings dot JSON”** to insert `open @~/.pi/agent/settings.json`. The shorthand follows Pi’s configured agent directory; the explicit home path always means `~`.

Both modes recognize existing literal paths and spoken `slash`, `dot`, `dash`, `underscore` and `space`. For example, **“src slash my space notes dot md”** inserts `@"src/my notes.md"` if that file exists. Relative paths use the Pi session’s working directory. A bare filename is checked locally first, then against unique filenames in the current Git tree (including non-ignored untracked files). Missing or ambiguous references stay as spoken. No referenced file contents are read or uploaded by dictation.

In Live, say the path as one phrase: each transcribed clip is resolved independently, so later speech never rewrites an earlier edit.

## Providers and privacy

| Pi login | Dictation destination |
| --- | --- |
| `openai-codex` (ChatGPT OAuth) | ChatGPT’s `/backend-api/transcribe` dictation route. The service picks the model; a specific model or availability on every plan is not guaranteed. |
| `openai` (OpenAI API key) | `gpt-4o-mini-transcribe` on the public audio API, billed to that key. The separate Responses-only `openai` OAuth login is not an audio API key. |
| `google-vertex` | An audio-capable Gemini Flash/Lite model from Pi’s available catalog, preferring Flash-Lite. Uses the same Vertex credentials, project and location as Pi. Access and billing depend on the project. |

Only the clip and, for Gemini, a transcription instruction go to the selected service. No prompt draft, chat history or tools are sent. Audio is kept in memory locally and recording stops at four minutes. Discarding a transcript does **not** undo an upload. Provider failures are reported, not retried against a different account. No credential file is read by the extension; Pi resolves the login at request time.

## Install / verify

Requires Pi 1.8. Dictation automatically selects a capture backend on the machine **running Pi**:

- **macOS:** Install FFmpeg (`brew install ffmpeg`). Pi uses FFmpeg’s **AVFoundation** input to stream the default microphone, not the camera or system playback. On first use, allow microphone access for the terminal app hosting Pi. If denied, enable it under **System Settings → Privacy & Security → Microphone** and relaunch the terminal. The shortcut is **Option+Space**; configure your terminal to send Option as Alt/Meta if it inserts a nonbreaking space instead.
- **Linux:** Install PipeWire’s `pw-record` (`pipewire-audio` on Arch). Pi uses the default PipeWire input.

From the dotfiles root, run `stow pi` and `npm ci --prefix pi/.pi/agent/extensions/dictation` (the local speech detector is required for Live only). Then `/reload` or restart Pi. These dotfiles move Pi’s session-rename shortcut to **Alt+R**.

Offline tests (Node 24+; mock microphone and providers, no credentials needed):

```sh
node --test pi/.pi/agent/extensions/dictation/test/*.mjs
```
