# radar-site-scanner

Every 15 minutes GitHub Actions takes the website queue from a hosted dashboard, screenshots each site in headless
Chromium (desktop + mobile), stores the images in a private Hugging Face dataset and sends the scan results back.

- `core.ts`: the scan (screenshots, text, links, stack, tech signals)
- `copy.ts`: Copy tek, a whole-site capture into one zip (every file, a frozen offline copy, screenshots of every
  screen, a scroll video, design tokens, text, the APIs it calls, and the brief from the dashboard)
- `copy-cli.ts`: the same from the command line (`node copy-cli.ts <url> --name X`), writes to ./copies
- `worker.ts`: queue → scan → upload → results. Copy tek requests (`/api/worker/copies`) go first; when idle it
  archives every tech site (lighter pack); a request on a site that is down falls back to that archive, then to the
  Wayback Machine. Every scanned site is also sent to the Wayback Machine (Save Page Now).
- `.github/workflows/scan.yml`: the schedule

Secrets: `RADAR_URL`, `WORKER_TOKEN`, `HF_TOKEN`, `HF_REPO`. Run it by hand from the Actions tab ("Run workflow").
