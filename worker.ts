/**
 * Website scans for the hosted Radar, run by GitHub Actions back to back (each run works ~40 min, then starts the
 * next; Chromium needs more memory than the Railway box has). Takes the queue from Radar, scans each site, stores the screenshots in the private Hugging Face
 * dataset, then sends the results back to Radar.
 * Env: RADAR_URL, WORKER_TOKEN, HF_TOKEN, HF_REPO (e.g. user/meta-radar-data), MAX_SITES, BUDGET_MIN.
 */
import { uploadFiles } from "@huggingface/hub";
import { chromium } from "playwright";
import { scanPage } from "./core.ts";
import { captureAny, waybackSave } from "./copy.ts";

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
        // One folder per day: a Hugging Face folder holds at most 10,000 files, and the flat shots/ hit that on 2026-12-06.
        const dir = `shots/${new Date(now).toISOString().slice(0, 10)}`;
        files.push({ path: `${dir}/${mint}-d.webp`, content: new Blob([new Uint8Array(s.desktop)]) });
        if (s.mobile) files.push({ path: `${dir}/${mint}-m.webp`, content: new Blob([new Uint8Array(s.mobile)]) });
        results.push({
          mint, url, checked_at: now, status: s.status, final_url: s.finalUrl, title: s.info.title, description: s.info.description,
          headings: JSON.stringify(s.info.headings), text: s.info.text, links: JSON.stringify(s.info.links), stack: JSON.stringify(s.info.stack),
          signals: JSON.stringify(s.info.signals), shot_desktop: `media/${dir}/${mint}-d.webp`, shot_mobile: s.mobile ? `media/${dir}/${mint}-m.webp` : null,
          error: null, color: s.color, theme: s.theme,
        });
        ok++;
        if (toSave.length < 300) toSave.push(s.finalUrl || url);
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
 * Copy tek: whole-site captures asked for in the dashboard, plus the automatic archive of tech sites (a lighter copy
 * of each, taken when there's nothing else to do). The zip goes to the dataset (copies/), then Radar is told where it
 * is. A request on a site that is down falls back to Radar's saved copy of it, then to the Wayback Machine.
 */
type CopyJob = {
  id: number; url: string; name: string | null; ticker: string | null; colors: string | null; notes: string | null;
  image: string | null; image_name: string | null; auto: number; archive: { file: string; at: number } | null;
};
const COPY_MS = 10 * 60_000;

/** A saved pack from the dataset. */
async function savedPack(a: { file: string; at: number }) {
  const r = await fetch(`https://huggingface.co/datasets/${HF_REPO}/resolve/main/copies/${a.file}`, { headers: { authorization: `Bearer ${HF_TOKEN}` }, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) return null;
  return { zip: Buffer.from(await r.arrayBuffer()), when: `${new Date(a.at).toISOString().slice(0, 16).replace("T", " ")} UTC` };
}

/** Runs one job from the queue; false when there was none. auto: also take the archive. */
async function copyOne(auto: boolean) {
  let job: CopyJob | null = null;
  try {
    job = (await api(`/api/worker/copies?auto=${auto ? 1 : 0}`)) as CopyJob | null;
  } catch (e) {
    console.log(`copies: ${(e as Error).message}`);
  }
  if (!job) return false;
  const t = Date.now();
  const kind = job.auto ? "archive" : "copy";
  console.log(`${kind} #${job.id}: ${job.url}`);
  let report: Record<string, unknown>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const brief = {
      name: job.name, ticker: job.ticker, colors: job.colors, notes: job.notes,
      image: job.image ? { name: job.image_name ?? "image.png", data: Buffer.from(job.image, "base64") } : null,
    };
    const saved = job.archive;
    const got = await Promise.race([
      captureAny(browser, job.url, brief, (s) => console.log(`  ${s}`), { lite: !!job.auto, archive: saved ? () => savedPack(saved) : undefined }),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error("the capture took too long")), COPY_MS); }),
    ]);
    clearTimeout(timer);
    const file = `${job.id}-${got.root}.zip`;
    // Same queue as the screenshot uploads: two commits at once would conflict.
    const up = chain.then(() => uploadFiles({ repo: { type: "dataset", name: HF_REPO }, accessToken: HF_TOKEN, files: [{ path: `copies/${file}`, content: new Blob([new Uint8Array(got.zip)]) }], commitTitle: `${kind}: ${file}` }));
    chain = up.then(() => {}, () => {});
    await up;
    report = { id: job.id, ok: true, file, bytes: got.zip.length, title: got.title, note: got.note };
    console.log(`${kind} #${job.id}: ${file}, ${(got.zip.length / 1048576).toFixed(1)} MB in ${Math.round((Date.now() - t) / 1000)}s${got.note ? ` (${got.note})` : ""}`);
  } catch (e) {
    report = { id: job.id, ok: false, error: String((e as Error).message ?? e).split(String.fromCharCode(10))[0].slice(0, 300) };
    console.log(`${kind} #${job.id} failed: ${report.error}`);
  } finally {
    clearTimeout(timer);
  }
  await api("/api/worker/copies", { method: "POST", body: JSON.stringify(report) }).catch((e) => console.log(`copies report: ${(e as Error).message}`));
  return true;
}

/**
 * Every scanned site is also sent to the Wayback Machine (free, permanent), one every 10 s in the background, so
 * even sites outside the tech archive can be copied after they're taken down.
 */
const toSave: string[] = [];
let saved = 0;
let saving = false;
const saver = setInterval(async () => {
  if (saving || !toSave.length) return;
  saving = true;
  try {
    if ((await waybackSave(toSave.shift()!)) > 0) saved++;
  } finally {
    saving = false;
  }
}, 10_000);

while (Date.now() - started < BUDGET) {
  // Requests from the dashboard first (a few in a row at most, so site scans keep going).
  for (let n = 0; n < 3 && (await copyOne(false)); n++);
  let queue: { mint: string; url: string }[] = [];
  try {
    queue = (await api(`/api/worker/sites?limit=${MAX}`)) as { mint: string; url: string }[];
  } catch (e) {
    console.log(`queue: ${(e as Error).message}`);
  }
  if (queue.length) {
    console.log(`${new Date().toISOString().slice(11, 19)} ${queue.length} sites queued`);
    await scanAll(queue);
  } else if (!(await copyOne(true))) {
    // Nothing to scan and nothing to archive.
    await new Promise((r) => setTimeout(r, 20_000));
  }
}
clearInterval(saver);
await browser.close();
console.log(`done: ${ok} scanned, ${failed} failed, ${saved} sent to the Wayback Machine in ${Math.round((Date.now() - started) / 60_000)} min`);
