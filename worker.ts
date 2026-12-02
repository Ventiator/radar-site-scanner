/**
 * Website scans for the hosted Radar, run by GitHub Actions every 15 minutes (Chromium needs more memory than the
 * Railway box has). Takes the queue from Radar, scans each site, stores the screenshots in the private Hugging Face
 * dataset, then sends the results back to Radar.
 * Env: RADAR_URL, WORKER_TOKEN, HF_TOKEN, HF_REPO (e.g. user/meta-radar-data), MAX_SITES, BUDGET_MIN.
 */
import { uploadFiles } from "@huggingface/hub";
import { chromium } from "playwright";
import { scanPage } from "./core.ts";

const RADAR = (process.env.RADAR_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.WORKER_TOKEN ?? "";
const HF_TOKEN = process.env.HF_TOKEN ?? "";
const HF_REPO = process.env.HF_REPO ?? "";
const MAX = Number(process.env.MAX_SITES ?? 240);
const BUDGET = Number(process.env.BUDGET_MIN ?? 11) * 60_000;
const TABS = 3;
if (!RADAR || !TOKEN || !HF_TOKEN || !HF_REPO) throw new Error("RADAR_URL, WORKER_TOKEN, HF_TOKEN and HF_REPO are required");

const started = Date.now();
const api = async (path: string, init?: RequestInit) => {
  const r = await fetch(`${RADAR}${path}`, { ...init, headers: { "x-worker-token": TOKEN, "content-type": "application/json", ...init?.headers }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};

const queue = (await api(`/api/worker/sites?limit=${MAX}`)) as { mint: string; url: string }[];
console.log(`${queue.length} sites queued`);
if (!queue.length) process.exit(0);

type Result = Record<string, unknown>;
let files: { path: string; content: Blob }[] = [];
let results: Result[] = [];
let ok = 0;
let failed = 0;

/** Screenshots first, then the results that point at them, so the dashboard never links a missing file. */
async function flush() {
  if (!results.length) return;
  const f = files;
  const r = results;
  files = [];
  results = [];
  if (f.length) await uploadFiles({ repo: { type: "dataset", name: HF_REPO }, accessToken: HF_TOKEN, files: f, commitTitle: `screenshots: ${f.length} files` });
  await api("/api/worker/sites", { method: "POST", body: JSON.stringify({ results: r }) });
}

const browser = await chromium.launch({ args: ["--disable-dev-shm-usage", "--mute-audio"] });
let i = 0;
await Promise.all(Array.from({ length: TABS }, async () => {
  while (i < queue.length && Date.now() - started < BUDGET) {
    const { mint, url } = queue[i++];
    const now = Date.now();
    try {
      const s = await scanPage(browser, url, { light: true });
      files.push({ path: `shots/${mint}-d.webp`, content: new Blob([new Uint8Array(s.desktop)]) });
      if (s.mobile) files.push({ path: `shots/${mint}-m.webp`, content: new Blob([new Uint8Array(s.mobile)]) });
      results.push({
        mint, url, checked_at: now, status: s.status, final_url: s.finalUrl, title: s.info.title, description: s.info.description,
        headings: JSON.stringify(s.info.headings), text: s.info.text, links: JSON.stringify(s.info.links), stack: JSON.stringify(s.info.stack),
        signals: JSON.stringify(s.info.signals), shot_desktop: `media/shots/${mint}-d.webp`, shot_mobile: s.mobile ? `media/shots/${mint}-m.webp` : null,
        error: null, color: s.color, theme: s.theme,
      });
      ok++;
    } catch (e) {
      results.push({ mint, url, checked_at: now, error: String((e as Error).message ?? e).slice(0, 300) });
      failed++;
    }
    if (results.length >= 15) await flush().catch((e) => console.log(`flush failed: ${(e as Error).message}`));
  }
}));
await flush();
await browser.close();
console.log(`done: ${ok} scanned, ${failed} failed, ${queue.length - ok - failed} left for the next run, ${Math.round((Date.now() - started) / 1000)}s`);
