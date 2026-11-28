# Deploying Song Studio (`music.harbourandmain.com`)

Song Studio separates into three independent layers while preserving single-command local and Google Colab workflows:

1. **Frontend (`src/` → `dist/` + `cloudflare/worker.ts`)**: Static React/Vite SPA served at the edge via Cloudflare Workers Assets, gated by cryptographic Cloudflare Access RS256 JWT verification.
2. **Product API (`server/server.mjs`)**: Node 24 HTTP + SQLite service managing projects, drafts, arrangements, audio mastering, R2 object sync, and GPU budget/instance controls. Reachable privately from the Cloudflare Worker via a Cloudflare Tunnel (`SONG_STUDIO_TUNNEL_ORIGIN`).
3. **GPU Inference Worker (`inference/service.py`)**: Standalone Python HTTP worker running ACE-Step 1.5 (and optional Demucs) on Vast.ai, Google Cloud, local CUDA, or Google Colab. Authenticates via `INFERENCE_TOKEN` and supports HTTP input/output audio transfer when separated from the API server.

---

## 1. Local & Separated Service Modes

```sh
# All-in-one local production mode (binds 127.0.0.1:4173 + loopback inference on 7863)
npm ci
npm run build
npm start

# Separated terminals / hosts:
# 1) GPU box (Vast.ai / GCP / local GPU):
INFERENCE_HOST=127.0.0.1 INFERENCE_PORT=7863 INFERENCE_TOKEN=your-long-random-secret python3 inference/service.py

# 2) API server (can run on the same box or a lightweight VM connected via Cloudflare Tunnel):
INFERENCE_URL=https://gpu-internal.example.com INFERENCE_TOKEN=your-long-random-secret SONG_STUDIO_API_ONLY=1 PORT=4174 npm run start:api

# 3) Standalone Vite frontend (or Cloudflare Worker Assets):
VITE_API_BASE=https://music.harbourandmain.com npm run build
```

---

## 2. Cloudflare Worker, R2, D1 Budget, and Access Setup

1. **Create private R2 bucket and D1 budget table** (do not overwrite existing JoshBox buckets):
   ```sh
   npx wrangler r2 bucket create song-studio-private-media
   npx wrangler d1 create song-studio-media-budget
   # Copy the returned database_id into wrangler.jsonc, then initialize the budget ledger:
   npx wrangler d1 execute song-studio-media-budget --remote --file=cloudflare/d1-budget.sql
   ```
2. **Configure Cloudflare Access** on `music.harbourandmain.com` in Zero Trust, then set Worker secrets:
   ```sh
   npx wrangler secret put CF_ACCESS_AUD
   npx wrangler secret put SONG_STUDIO_TUNNEL_ORIGIN
   npx wrangler secret put SONG_STUDIO_API_TOKEN
   ```
3. **Configure R2 credentials on the API server** (`.env`) so generated WAVs, stems, uploads, and exports mirror to private R2 automatically:
   ```ini
   R2_ACCOUNT_ID=...
   R2_BUCKET_NAME=song-studio-private-media
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   SONG_STUDIO_API_TOKEN=...
   ```
4. **Deploy Worker** (only when ready; `workers_dev` and `preview_urls` are disabled by default):
   ```sh
   npm run build
   npx wrangler deploy
   ```

---

## 3. Vast.ai & Google Cloud GPU Management

Song Studio reuses JoshBox's fixed-target GPU safeguards (`server/gpu-infra.mjs` and `scripts/gpu-session.mjs`):

- **Never auto-provisions**: Only starts or stops the explicit `VAST_INSTANCE_ID` or `GCP_INSTANCE_NAME` configured in server environment variables, and requires spend confirmation.
- **GCP STOP Cap Guard**: Refuses to start a Google Cloud VM unless a recurring Compute Engine `instanceTerminationAction=STOP` `maxRunDuration` policy within `GCP_MAX_RUNTIME_MINUTES` is active on the instance.
- **Scoped Cloud NAT (`scripts/gpu-session.mjs`)**: `npm run gpu:up` creates NAT only after the VM reaches `RUNNING`, and `npm run gpu:down` removes NAT once `TERMINATED` so idle NAT never bills.
- **Spend Caps & Idle Auto-Stop**: Set `GPU_DAILY_BUDGET_USD`, `GPU_MAX_SESSION_USD`, and `GPU_IDLE_SHUTDOWN_MINUTES` (default `20` min) to automatically stop idle cloud GPUs when the job queue is empty.
