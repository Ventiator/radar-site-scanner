/**
 * Website scans for the hosted Radar, run by GitHub Actions back to back (each run works ~40 min, then starts the
 * next; Chromium needs more memory than the Railway box has). Takes the queue from Radar, scans each site, stores the screenshots in the private Hugging Face
 * dataset, then sends the results back to Radar.
 * Env: RADAR_URL, WORKER_TOKEN, HF_TOKEN, HF_REPO (e.g. user/meta-radar-data), MAX_SITES, BUDGET_MIN.
 */
import { uploadFiles } from "@huggingface/hub";
import { chromium } from "playwright";
import { scanPage } from "./core.ts";
import { capture, zipPack } from "./copy.ts";

const RADAR = (process.env.RADAR_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.WORKER_TOKEN ?? "";
const HF_TOKEN = process.env.HF_TOKEN ?? "";
const HF_REPO = process.env.HF_REPO ?? "";
const MAX = Number(process.env.MAX_SITES ?? 60);
/** How long one run keeps going: it scans what's queued, checks again every minute, and stops after this. */
const BUDGET = Number(process.env.BUDGET_MIN ?? 40) * 60_000;
const TABS = 3;
if (!RADAR || !TOKEN || !HF_TOKEN || !HF_REPO) throw new Error("RADAR_URL, WORKER_TOKEN, HF_TOKEN and HF_REPO are required");

const started = Date.now();
const api = async (path: string, init?: RequestInit) => {
  const r = await fetch(`${RADAR}${path}`, { ...init, headers: { "x-worker-token": TOKEN, "content-type": "application/json", ...init?.headers }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};

type Result = Record<string, unknown>;
let files: { path: string; content: Blob }[] = [];
let results: Result[] = [];
let ok = 0;
let failed = 0;
let chain: Promise<void> = Promise.resolve();

/** Screenshots first, then the results that point at them, so the dashboard never links a missing file. */
async function send() {
  if (!results.length) return;
  const f = files;
  const r = results;
  files = [];
  results = [];
  if (f.length) await uploadFiles({ repo: { type: "dataset", name: HF_REPO }, accessToken: HF_TOKEN, files: f, commitTitle: `screenshots: ${f.length} files` });
  await api("/api/worker/sites", { method: "POST", body: JSON.stringify({ results: r }) });
}
/** One upload at a time (parallel commits to the same branch would conflict). */
function flush() {
  chain = chain.then(send).catch((e) => console.log(`flush failed: ${(e as Error).message}`));
  return chain;
}

const browser = await chromium.launch({ args: ["--disable-dev-shm-usage", "--mute-audio"] });

async function scanAll(queue: { mint: string; url: string }[]) {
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
      // Small batches when the queue is short, so a fresh coin shows up within a minute or two.
      if (results.length >= (queue.length < 10 ? 1 : 15)) await flush();
    }
  }));
  await flush();
}

/**
 * Copy tek: whole-site captures asked for in the dashboard. The zip goes to the dataset (copies/), then Radar is told
 * where it is. Checked before every round of site scans, so a request starts within half a minute.
 */
type CopyJob = { id: number; url: string; name: string | null; ticker: string | null; colors: string | null; notes: string | null; image: string | null; image_name: string | null };
const COPY_MS = 8 * 60_000;
async function copies() {
  for (let n = 0; n < 5; n++) {
    let job: CopyJob | null = null;
    try {
      job = (await api("/api/worker/copies")) as CopyJob | null;
    } catch (e) {
      console.log(`copies: ${(e as Error).message}`);
    }
    if (!job) return;
    const t = Date.now();
    console.log(`copy #${job.id}: ${job.url}`);
    let report: Record<string, unknown>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pack = await Promise.race([
        capture(browser, job.url, {
          name: job.name, ticker: job.ticker, colors: job.colors, notes: job.notes,
          image: job.image ? { name: job.image_name ?? "image.png", data: Buffer.from(job.image, "base64") } : null,
        }, (s) => console.log(`  ${s}`)),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("the capture took too long")), COPY_MS); }),
      ]);
      clearTimeout(timer);
      const zip = zipPack(pack);
      const file = `${job.id}-${pack.root}.zip`;
      // Same queue as the screenshot uploads: two commits at once would conflict.
      const up = chain.then(() => uploadFiles({ repo: { type: "dataset", name: HF_REPO }, accessToken: HF_TOKEN, files: [{ path: `copies/${file}`, content: new Blob([new Uint8Array(zip)]) }], commitTitle: `copy: ${file}` }));
      chain = up.then(() => {}, () => {});
      await up;
      report = { id: job.id, ok: true, file, bytes: zip.length, title: pack.title };
      console.log(`copy #${job.id}: ${file}, ${(zip.length / 1048576).toFixed(1)} MB in ${Math.round((Date.now() - t) / 1000)}s`);
    } catch (e) {
      report = { id: job.id, ok: false, error: String((e as Error).message ?? e).split(String.fromCharCode(10))[0].slice(0, 300) };
      console.log(`copy #${job.id} failed: ${report.error}`);
    } finally {
      clearTimeout(timer);
    }
    await api("/api/worker/copies", { method: "POST", body: JSON.stringify(report) }).catch((e) => console.log(`copies report: ${(e as Error).message}`));
  }
}

while (Date.now() - started < BUDGET) {
  await copies();
  let queue: { mint: string; url: string }[] = [];
  try {
    queue = (await api(`/api/worker/sites?limit=${MAX}`)) as { mint: string; url: string }[];
  } catch (e) {
    console.log(`queue: ${(e as Error).message}`);
  }
  if (queue.length) {
    console.log(`${new Date().toISOString().slice(11, 19)} ${queue.length} sites queued`);
    await scanAll(queue);
  } else {
    await new Promise((r) => setTimeout(r, 20_000));
  }
}
await browser.close();
console.log(`done: ${ok} scanned, ${failed} failed in ${Math.round((Date.now() - started) / 60_000)} min`);
