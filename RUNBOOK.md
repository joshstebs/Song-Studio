# Song Studio runbook

## Google Colab

Use the [Colab notebook and matching source archive](COLAB.md) to run the GPU smoke test in an existing Colab session. The notebook can submit through the composer, play the results inline, and download a verification bundle.

## Start on a fresh GPU box

Use an authorized machine with Node.js 24 or newer, Python 3.11–3.12, Git, uv, FFmpeg, and FFprobe. For NVIDIA, confirm a driver compatible with the CUDA wheel selected by the ACE-Step checkout. Its pinned Linux x86-64 wheels use CUDA 12.8. Confirm that FFmpeg has the `libmp3lame` encoder. Allow disk space for the Python environment, model checkpoints, and audio. The RTX 5090 and L4 can use the XL base variant when the visible VRAM meets the threshold.

```sh
node --version
python3 --version
ffmpeg -version
ffmpeg -hide_banner -encoders | grep libmp3lame
nvidia-smi
```

From your copy of the Song Studio repository:

```sh
npm ci
npm run build
mkdir -p .engine
git clone https://github.com/joshstebs/ACE-Step-1.5.git .engine/ACE-Step-1.5
git -C .engine/ACE-Step-1.5 checkout ca1e85fe9430179831e6bc6be790c332190a3866
```

If the clone is unavailable, use the verified fork archive from Josh and extract it at the same path. For a separate checkout set `ACESTEP_REPO_DIR` and `PYTHON_BIN` to absolute paths.

```sh
cd .engine/ACE-Step-1.5
uv sync --python 3.12 --locked
uv run acestep-download --model acestep-v15-base
# On a 20+ GB GPU with MODEL_VARIANT=auto, fetch the XL base model as well.
uv run acestep-download --model acestep-v15-xl-base
# Optional, needed for draft/continue in lyrics assist.
uv run acestep-download --model acestep-5Hz-lm-0.6B
cd ../..
npm start
```

The first selected-model download pulls the shared checkpoints when needed. Use the same `ACESTEP_CHECKPOINTS_DIR` path for download and runtime when overriding the cache directory.

Open [Song Studio](http://127.0.0.1:4173) on the machine, or forward the product port from an already authorized remote host:

```sh
ssh -N -L 4173:127.0.0.1:4173 YOUR_USER@YOUR_GPU_HOST
```

The inference port stays on the remote loopback interface. Song Studio has a single-user local trust model. Keep the product bound to loopback for a rented box and use the SSH tunnel.

If the GPU is unavailable, the model adapter selects CPU. The app and example library can launch independently of installed models. For a CPU-only walkthrough of the job and edit flow use `npm run demo` with the demo Python environment installed as described in the [README](README.md).

## Check, stop, and restart

```sh
curl -fsS http://127.0.0.1:7863/health
curl -fsS http://127.0.0.1:4173/api/health
```

Look for `configured`, `device`, `vramGiB`, and `selectedModel`. `loadedModel` is populated when the first model job succeeds in loading its weights. View job status and errors in **Job queue**. To stop a foreground session press **Ctrl+C** in its terminal. For a process manager send **SIGTERM** to the launcher. Restart using the same data path so the queue can restore pending work. An interrupted generation without a completed inference record surfaces as failed.

For frontend development, run `npm run dev` or `npm run dev -- --fixture`. Vite serves port 4173 and proxies product requests to port 4174. Stop any demo or production instance using those ports first.

For a backup, stop the app and copy the entire `SONG_STUDIO_DATA` directory. It contains the SQLite database, media, uploads, inference ledger, and any locally added LoRA adapters. For a single project, use **Library → Project backups** and restore its ZIP to create a separate project. Save arrangements before backing them up. A project JSON export serves as a manifest, with the source audio stored separately.

## Optional model setup

**LoRA.** Train with your authorized source recordings and the corresponding ACE-Step variant through the upstream trainer. Put the resulting adapter directory in `data/adapters/<name>/`. It needs `adapter_config.json` and `adapter_model.safetensors`. Choose a take containing vocals under **Personas → New persona**, then enter the folder name. For stronger conditioning, create a separated take first and use its vocal stem. [ACE-Step LoRA tutorial](https://github.com/joshstebs/ACE-Step-1.5/blob/ca1e85fe9430179831e6bc6be790c332190a3866/docs/en/LoRA_Training_Tutorial.md)

**Demucs.** The default **Separate stems** operation uses native ACE-Step extraction for drums, bass, and vocals. The `other` track is the residual of the source mix after those tracks are subtracted. For htdemucs, install the maintained Demucs package in the inference Python environment, preserving that environment's matching torch and torchaudio builds. Set `DEMUCS_WEIGHTS` to a local directory with the htdemucs bag YAML and corresponding checkpoints you are authorized to use. Inference uses Demucs's local `--repo` option. [Maintained Demucs installation and license](https://github.com/adefossez/demucs/blob/829d21890023800713e5dd231c67e43ecc06069b/README.md)

**ElevenLabs.** Set `ELEVENLABS_API_KEY` in the process environment or an ignored `.env` and restart. Optionally set `ELEVENLABS_COST_PER_MINUTE` from your plan. The engine picker exposes it in Song mode. Selecting it displays a per-job cost approval checkbox. Review **Settings → Storage and usage** before repeating any job that stopped with an uncertain outcome.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Engine setup badge | Confirm the Python process, `PYTHON_BIN`, ACE-Step checkout path, and `/health`. The example library is available while the engine is being set up. |
| CUDA unavailable | Confirm the GPU is visible to the OS and installed PyTorch. From the ACE-Step checkout run `uv run python -c "import torch; print(torch.version.cuda, torch.cuda.is_available())"`. |
| Model load failure or out of memory | Check the job error and Python output. Select `MODEL_VARIANT=acestep-v15-base`, use a short 30-second test, confirm the right checkpoint path, and check memory use with `nvidia-smi`. The inference queue already serializes jobs. |
| Decoder or file errors | Confirm the upload decodes with FFprobe and is under 100 MB and ten minutes. Ensure the data directory can store the WAV sources, stems, edits, and exports. |
| Lyrics assist unavailable | Download the LM named by `ACE_LM_MODEL`. Local generation from supplied lyrics can run without the extra LM. |
| LEGO or native separation errors | Use an ACE-Step base variant. For the optional Demucs path, confirm the YAML and its checkpoint files are present in the local model repository. |
| Fixture reports missing stems | The offline mode recovers recorded stems for its supported takes. Switch to a real model for arbitrary audio. |
| Audio will not play | Click Play from a user gesture, check the master volume, and confirm the source WAV plays in the library. |

## Tests

```sh
npm test
```

The test uses Python, NumPy, FFmpeg, and isolated temporary storage. Set `PYTHON_BIN=.venv/bin/python` if NumPy is installed only in the demo environment. The [demo script](DEMO.md) provides the remaining manual GPU listening checks.
