# Song Studio

A standalone, local-first workspace for composing original songs from prompts and lyrics, comparing takes, and editing a multitrack arrangement. ACE-Step 1.5 is the default engine. Projects, audio, job records, and settings live on your machine.

## Try the offline demo

With Node.js 24+, Python 3.11 or 3.12, and FFmpeg/FFprobe with MP3 support installed:

```sh
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r inference/requirements-demo.txt
npm run build
npm run demo
```

Open [Song Studio on localhost](http://127.0.0.1:4173). The library starts with three original examples. Demo generation plays a deterministic synthetic score with a vowel melody. It uses the real product and inference job pipeline, and distinguishes the sample audio from model output. The demo uses `data/demo` and has the paid engine disabled.

For model downloads, a fresh GPU setup, and shutdown or recovery, see [RUNBOOK.md](RUNBOOK.md). [DEMO.md](DEMO.md) contains a five-step listening script.

## What you can do

- **Compose** with an autosaved draft per project, reusable generation presets, section-tagged lyrics, style tags, tempo, key, time signature, duration up to ten minutes, seed, reference audio, and two to four vocal or instrumental takes. Cover mode accepts an upload or a take in the current project. It also offers a vocal-to-backing-track mode.
- **Use a vocal persona** across songs in a project. Personas reuse a reference, style tags, and optionally compatible LoRA weights. Add a trained adapter from the upstream ACE-Step training workflow. A reference by itself provides style and timbre conditioning.
- **Edit a section** by selecting a range on the source waveform, looping it with optional context, and switching between takes at the same playhead position. Repaint the marked section or replace the lyrics for a tagged section. Extend, crop, split, and fades also create child takes. Repaint and extension preserve original PCM samples outside the selected interval.
- **Arrange and mix** with clips, trim, split, position, repeat, track mute/solo, volume, pan, EQ, compression, and short reverb. Layer generation conditions each new part on the prior parts through the ACE-Step base model. Independent stem replacement conditions on the other tracks. Separate a mix using native ACE extraction or an explicitly supplied Demucs model directory.
- **Write lyrics** with the optional ACE-Step language model. Tap lines in time with playback, then adjust their markers on the waveform. The editor groups tagged sections, checks possible rhymes by spelling, and highlights lines and tokens when ACE-Step returns alignment. OpenWispr can enter text in the focused lyrics field through its system dictation shortcut.
- **Manage takes** with favorites, search, project filters, linked take history, side-by-side settings, and a preferred take. Export the current mix to WAV or MP3, download individual WAV stems, or export a JSON manifest with take settings and relative media URLs. Use **Library → Project backups** to download a ZIP with takes, audio, stems, saved arrangements, lyric timing, the composition draft, and vocal references. Restore creates a separate project. Shared generation presets and local LoRA adapter files stay on the source installation.

Use **Timeline** to zoom, snap to beats or bars when the take has a tempo, and undo or redo clip and mixer edits. Unsaved arrangements recover in the same browser. The **Lyrics** editor also supports undo and redo. Use **Ctrl/Cmd+Z** and **Ctrl/Cmd+Shift+Z**.

Use **Library → Import audio** to create an editable take from a recording. Add notes and a rating in the studio, then compare them in **History**. Enable **Match loudness** in the section editor to turn the louder source down to the quieter take’s integrated level. Exported audio uses the saved mix levels.

The **Job queue** shows elapsed time, stages, available estimates, and errors. Queued jobs can be cancelled. Active local inference stops at its next available checkpoint.

## Architecture and dependencies

| Component | Dependencies and purpose |
| --- | --- |
| Browser (`src/`) | React 18 and TypeScript for the UI, Vite for development and production builds, and Tailwind CSS for the styling baseline. Supports standalone edge hosting via `VITE_API_BASE` (see [DEPLOY.md](DEPLOY.md)). Web Audio handles playback and the live mixer. |
| Product API (`server/`) | Node 24 built-in HTTP, SQLite, WebCrypto, and file APIs. FFmpeg and FFprobe verify, normalize, master (`loudnorm` EBU R128), edit, mix, and encode audio. Includes optional Cloudflare Access RS256 JWT verification, private Cloudflare R2 S3-SigV4 sync, and fixed-target Vast.ai / Google Cloud GPU controls adapted from JoshBox. |
| GPU Inference (`inference/`) | Standalone Python HTTP service (`INFERENCE_HOST` / `INFERENCE_PORT` / `INFERENCE_TOKEN`) with a SQLite job ledger, one serial GPU worker, and HTTP input/output audio transfer when separated from the API server. Automatically configures `float32` + stage-level CPU offload on pre-Ampere GPUs (such as Tesla T4) and `bfloat16` on Ampere+ GPUs. |

The project and inference ledgers share a job ID. Repeating the same request with the same idempotency key returns the existing job. Local submissions can reattach after the product restarts. If the inference process stops mid-generation, it records an interrupted job on restart so a fresh generation is an explicit action. Paid requests with an uncertain outcome are recorded in the usage log. Audio is verified before it is published with an atomic rename and recorded in a completed job.

### Compute

| Machine | Auto selection | Notes |
| --- | --- | --- |
| CPU only | `acestep-v15-base` | Uses CPU PyTorch. Allow significant RAM and time for real inference. Use the fixture for a quick CPU demo. |
| Less than 12 GB VRAM | `acestep-v15-base` | CPU offload enabled. The upstream under-4-GB claim describes a memory-optimized configuration and depends on model, duration, and options. |
| 12 to under 20 GB | `acestep-v15-base` | Preserves support for contextual generation and extraction. |
| About 20 GB or more | `acestep-v15-xl-base` | Suitable starting point on a compatible RTX 5090 or L4. The service reports actual CUDA memory and the loaded model. |

An explicit `MODEL_VARIANT` overrides automatic selection. Use an ACE-Step **base** variant for LEGO, stem extraction, and replacement. Turbo variants trade these tasks for faster song generation. [Upstream model matrix](https://github.com/joshstebs/ACE-Step-1.5/blob/ca1e85fe9430179831e6bc6be790c332190a3866/README.md#model-zoo)

### Environment

| Variable | Default and purpose |
| --- | --- |
| `ENGINE` | `ace-step`. `fixture` runs the synthetic test engine. |
| `MODEL_VARIANT` | `auto`. Override with a compatible ACE-Step model directory name. |
| `INFERENCE_URL` | `http://127.0.0.1:7863`. A different loopback URL lets you manage the Python process separately. Both processes need the same local data path. |
| `ACESTEP_REPO_DIR` | `.engine/ACE-Step-1.5`. ACE-Step source checkout. |
| `ACESTEP_CHECKPOINTS_DIR` | `checkpoints` under the ACE-Step checkout. Use an absolute path for an override. |
| `ACE_LM_MODEL` | `acestep-5Hz-lm-0.6B`. Loaded on the first lyrics-assist job. |
| `PYTHON_BIN` | The ACE-Step or demo virtual environment when found, otherwise `python3`. Use an explicit path for a custom installation. |
| `SONG_STUDIO_DATA` | `data`, or `data/demo` for the demo launch command. |
| `SONG_STUDIO_EXAMPLES` | Set to `0` for an empty first-run library. |
| `PORT` | `4173`. The product binds to loopback by default. |
| `DEMUCS_WEIGHTS` | Optional absolute path to a local htdemucs model repository you are authorized to use. |
| `ELEVENLABS_API_KEY` | Unset. Enables Music 2.5 in the composer once configured. Stored on the server only. Each cloud job requires in-app approval. |
| `ELEVENLABS_COST_PER_MINUTE` | Unset. Enter your plan's rate for local per-take estimates. Usage remains logged when the estimate is unavailable. |

## Sources, licenses, and output terms

| Source | Verified license and scope |
| --- | --- |
| ACE-Step 1.5 code | MIT at the inspected revision. Python uses its public generation, alignment, and LoRA interfaces. [Fork license](https://github.com/joshstebs/ACE-Step-1.5/blob/ca1e85fe9430179831e6bc6be790c332190a3866/LICENSE) |
| ACE-Step 1.5 weights | Hugging Face model cards list MIT for the main checkpoint, base, XL base, and optional 0.6B lyrics model. The main card explicitly permits commercial use of generated music. It does not make an exclusive ownership or copyright guarantee. Rights in provided lyrics, recordings, or voices come from their owners. [Main card](https://huggingface.co/ACE-Step/Ace-Step1.5/tree/19671f406d603126926c1b7e2adc169acbcade22), [base card](https://huggingface.co/ACE-Step/acestep-v15-base/tree/e432212fec32b8965a14ffa57ae653438d6abd14), [XL base card](https://huggingface.co/ACE-Step/acestep-v15-xl-base/tree/220c1166efbdd9583eafcb12eb160594bbfcb241), [0.6B LM card](https://huggingface.co/ACE-Step/acestep-5Hz-lm-0.6B/tree/148d8ea0225bdab342ee1ae3a354275ccd60ca80) |
| ACE-Step UI | The inspected README declares MIT and points to a missing license file. The layout and interaction patterns informed a fresh React UI. [Fork README](https://github.com/joshstebs/ace-step-ui/blob/a1fdf91829ec6f7b98844f80e323529cd155dbf2/README.md#license) |
| ACE-Step DAW | AGPL-3.0. Its layered workflow was evaluated as a design reference. The implementation calls ACE-Step directly from the Python service. [Fork license](https://github.com/joshstebs/ACE-Step-DAW/blob/2bebdd2cbaaef1092a06ff613c7868c9f3bd4b6c/LICENSE) |
| Demucs | MIT for both inspected code forks. The maintained fork states the license of the htdemucs weights is unclear due to training-data terms. The app ships with ACE-Step extraction as the default and supports operator-provided htdemucs files. [Requested fork license](https://github.com/joshstebs/demucs/blob/e976d93ecc3865e5757426930257e200846a520a/LICENSE), [maintained fork license](https://github.com/adefossez/demucs/blob/829d21890023800713e5dd231c67e43ecc06069b/LICENSE), [weights note](https://github.com/adefossez/demucs/blob/829d21890023800713e5dd231c67e43ecc06069b/README.md#license) |
| VoiceStudio | AGPL-3.0 for the app. The inspected API covers speech generation, voice cloning, transcription, and dubbing. The default OmniVoice weights are noncommercial. The reviewed paths cover speech, and singing-voice consistency remains unverified. VoiceStudio was left out of the inference service. [Fork license](https://github.com/joshstebs/VoiceStudio/blob/039e8fa11d78cb340e6913b0f824df2fc887b636/LICENSE), [speech API](https://github.com/joshstebs/VoiceStudio/blob/039e8fa11d78cb340e6913b0f824df2fc887b636/docs/speech-platform.md), [weights inventory](https://github.com/joshstebs/VoiceStudio/blob/039e8fa11d78cb340e6913b0f824df2fc887b636/docs/licensing/model-inventory.md) |
| OpenWispr | MIT. System dictation inserts at the cursor on the documented macOS and Android platforms. Direct microphone capture in Song Studio and a Linux OpenWispr integration are pending. [Fork license](https://github.com/joshstebs/openWispr/blob/0bf53cad34dfbbf36685a83420cb1b9580ae92b4/LICENSE), [platform documentation](https://github.com/joshstebs/openWispr/blob/0bf53cad34dfbbf36685a83420cb1b9580ae92b4/README.md) |
| ElevenLabs Music 2.5 | Optional proprietary API, governed by plan terms. The self-serve commercial plans exclude film, TV, radio, and Studio Games. Review your own plan and intended use. [Compose endpoint](https://elevenlabs.io/docs/api-reference/music/compose), [Music Terms](https://elevenlabs.io/music-terms) |
| Fonts and icons | DM Sans and Space Grotesk use SIL OFL 1.1. Lucide uses ISC. [DM Sans](https://github.com/googlefonts/dm-sans), [Space Grotesk](https://github.com/floriankarsten/space-grotesk), [Lucide](https://github.com/lucide-icons/lucide/blob/main/LICENSE) |

Use original lyrics and describe musical qualities directly. The prompt check catches common imitation requests. Artist, song, and lyric matching against an external catalog is unavailable. AI tracks carry an `ai_generated` flag and UI label, and full-mix WAV/MP3 exports carry the same provenance in their comments. Offline samples are labeled as synthetic examples.

## Acceptance evidence

Run `npm test` from the repository root. The smoke test starts both services in an isolated data directory with the offline fixture and checks the SQLite and audio paths through HTTP. The browser workflow was also exercised in Chromium at desktop and mobile sizes.

| Acceptance item | Status and evidence |
| --- | --- |
| 1. Thirty-second GPU vocal song | **Verified on CUDA (Tesla T4, 14.6 GiB VRAM).** Browser composer submission generated two distinct 48 kHz stereo vocal takes (`~33s` per take at 50 steps) with verified sung English lyrics and cleaned lyric alignment cues. |
| 2. Non-destructive repaint and extension | **Verified on CUDA and offline suite.** Byte-for-byte PCM verification confirmed sample-exact preservation outside the 12–20s repainted chorus and across extended takes. |
| 3. Recognizable persona across two songs | **Verified on CUDA.** Reference-conditioned vocal persona generated two distinct ballad takes retaining vocal timbre and persona metadata. |
| 4. Four stems, mute/solo, and WAVs | **Offline pass.** Four nonempty 48 kHz PCM stems decoded. A soloed export matched the vocals WAV byte for byte and a fully muted export was silent. Chromium played the mixer and downloaded a stem. Native extraction and htdemucs require a real model run. |
| 5. Contextual layers and independent regeneration | **Offline clip and replacement flow passes. Model behavior pending.** Replacing the bass changed its PCM and left the other three files identical. The real adapter sends the mix of previous layers as the documented ACE-Step context input. |
| 6. No-key use and paid mode | **No-key and simulated usage pass. Live verification pending.** The smoke test generated without a key, rejected the paid path, then used a simulated Music 2.5 response to verify approval, two takes, cost estimates, and idempotent usage. A live request requires configured credentials and explicit spend approval. |
| 7. Exports | **WAV, MP3, and project JSON pass.** The smoke test read each export. MIDI limitations are documented below. |
| 8. Build, tests, and operating docs | **Pass.** Production build, local smoke test, and Chromium workflow exercised. See [RUNBOOK.md](RUNBOOK.md) for setup and troubleshooting. |

### MIDI and remaining limitations

MIDI export is unavailable. The inspected ACE-Step generation response exposes audio and lyric alignment with no note-event stream. In a CPU evaluation with Basic Pitch 0.4.0 using its ONNX model, the bundled 30-second score yielded 4 of 35 expected vocal melody notes from the full mix and 9 of 35 from the isolated synthetic vowels, using exact MIDI pitch and a 120 ms onset tolerance. That did not support shipping melody or chord transcription. The evaluation dependencies stay outside the app. [ACE-Step inference contract](https://github.com/joshstebs/ACE-Step-1.5/blob/ca1e85fe9430179831e6bc6be790c332190a3866/docs/en/INFERENCE.md), [Basic Pitch](https://github.com/spotify/basic-pitch)

The remaining model checks are GPU singing quality, persona consistency, cover fidelity, same-voice continuation, conditioned layers, model-side lyric alignment, native separation, and live ElevenLabs usage. In-app LoRA training is pending. Use the upstream trainer for a compatible adapter. An offline repaint or cover cannot recover unknown stems.

Music videos, plugins, and sharing are on the roadmap.
