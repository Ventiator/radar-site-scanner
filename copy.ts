/**
 * "Copy tek": captures a whole website into one zip, so it can be rebuilt later with a new name, colours and images.
 * Used by the GitHub Actions worker (hosted Radar) and the local enricher (Radar on a PC).
 *
 * The pack holds: every file the site loaded (unmodified), a frozen offline copy of each page (scripts removed),
 * screenshots of every screen on desktop and mobile, a scroll video for the animations, the design tokens (colours,
 * fonts, type scale), all visible text in order, every server/API the site talks to, and the brief typed into Radar.
 * No wallet exists in this browser; downloads, popups and permissions are refused.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync, zipSync, type Zippable } from "fflate";
import type { Browser, BrowserContext, Page, Response } from "playwright";
import sharp from "sharp";
import { inspect, type SiteInfo } from "./core.ts";

export type Brief = {
  name?: string | null;
  ticker?: string | null;
  colors?: string | null;
  notes?: string | null;
  image?: { name: string; data: Buffer } | null;
};
export type Pack = { root: string; files: Map<string, Buffer | string>; title: string; finalUrl: string; bytes: number };

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_FILE = 40 * 1024 * 1024;
const MAX_TOTAL = 300 * 1024 * 1024;
const MAX_PAGES = 6;
const MAX_SCREENS = 30;
const MAX_CANVAS = 6;

const EXT: Record<string, string> = {
  "text/html": ".html", "text/css": ".css", "text/javascript": ".js", "application/javascript": ".js", "application/x-javascript": ".js",
  "application/json": ".json", "text/plain": ".txt", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/avif": ".avif",
  "image/gif": ".gif", "image/svg+xml": ".svg", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico", "font/woff2": ".woff2",
  "font/woff": ".woff", "font/ttf": ".ttf", "font/otf": ".otf", "application/font-woff2": ".woff2", "application/font-woff": ".woff",
  "video/mp4": ".mp4", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/ogg": ".ogg", "application/wasm": ".wasm",
  "model/gltf-binary": ".glb", "model/gltf+json": ".gltf", "application/manifest+json": ".webmanifest",
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const noHash = (u: string) => u.split("#")[0];

type Entry = {
  url: string; method: string; type: string; status: number; mime: string; bytes: number;
  file: string | null; note: string | null; post: string | null; reply: string | null;
};

/** Every response the browser gets, kept once per URL. */
class Store {
  files = new Map<string, Buffer>(); // pack-relative name -> bytes (under files/)
  byUrl = new Map<string, { name: string; mime: string }>();
  log: Entry[] = [];
  sockets: string[] = [];
  total = 0;
  private pending = new Set<Promise<void>>();

  watch(ctx: BrowserContext) {
    ctx.on("response", (r) => {
      const p = this.take(r).catch(() => {});
      this.pending.add(p);
      p.finally(() => this.pending.delete(p));
    });
    ctx.on("page", (p) => p.on("websocket", (ws) => { if (!this.sockets.includes(ws.url())) this.sockets.push(ws.url()); }));
  }

  async settle() {
    for (let i = 0; i < 3 && this.pending.size; i++) await Promise.race([Promise.all([...this.pending]), new Promise((r) => setTimeout(r, 8000))]);
  }

  private name(url: string, mime: string) {
    const u = new URL(url);
    let base = "";
    try {
      base = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "");
    } catch {
      base = u.pathname.split("/").filter(Boolean).pop() ?? "";
    }
    base = base.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(-70) || "index";
    if (!/\.[a-z0-9]{1,6}$/i.test(base)) base += EXT[mime] ?? "";
    let n = base;
    if (u.search || this.files.has(n)) n = base.replace(/(\.[a-z0-9]{1,6})?$/i, (m) => `-${sha(url).slice(0, 8)}${m}`);
    for (let i = 2; this.files.has(n); i++) n = base.replace(/(\.[a-z0-9]{1,6})?$/i, (m) => `-${sha(url).slice(0, 8)}-${i}${m}`);
    return n;
  }

  private async take(res: Response) {
    const req = res.request();
    const url = res.url();
    if (!/^https?:/.test(url)) return;
    const type = req.resourceType();
    const status = res.status();
    const headers = res.headers();
    const mime = (headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const e: Entry = { url, method: req.method(), type, status, mime, bytes: 0, file: null, note: null, post: req.postData()?.slice(0, 3000) ?? null, reply: null };
    this.log.push(e);
    if (status < 200 || status >= 300) return;
    if (req.method() !== "GET") {
      // API calls that change something: keep what was sent and the first part of the answer, for the rebuild.
      if (/json|text/.test(mime)) e.reply = (await res.text().catch(() => "")).slice(0, 4000);
      return;
    }
    const key = noHash(url);
    if (this.byUrl.has(key)) {
      e.file = `files/${this.byUrl.get(key)!.name}`;
      return;
    }
    const len = Number(headers["content-length"] ?? 0);
    if (len > MAX_FILE) {
      e.note = `skipped: ${Math.round(len / 1048576)} MB file`;
      return;
    }
    const buf = await res.body().catch(() => null);
    if (!buf) {
      e.note = type === "media" ? "streamed media, not saved (open the URL)" : "body not available";
      return;
    }
    if (buf.length > MAX_FILE || this.total + buf.length > MAX_TOTAL) {
      e.note = `skipped: pack size limit (${Math.round(buf.length / 1048576)} MB)`;
      return;
    }
    const name = this.name(url, mime);
    this.files.set(name, buf);
    this.byUrl.set(key, { name, mime });
    this.total += buf.length;
    e.bytes = buf.length;
    e.file = `files/${name}`;
  }
}

/* ----------------------------------------------------------------------------------------------------------------
 * In-page helpers (run inside the browser, so they stay self-contained)
 * -------------------------------------------------------------------------------------------------------------- */

/** Colours, fonts and the type scale, measured from what is actually on screen. */
function design() {
  const hex = (c: string) => {
    let m = c.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/);
    const srgb = c.match(/color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/);
    if (srgb) m = [c, String(Number(srgb[1]) * 255), String(Number(srgb[2]) * 255), String(Number(srgb[3]) * 255), srgb[4]] as unknown as RegExpMatchArray;
    if (!m) return c;
    const a = m[4] == null ? 1 : Number(m[4]);
    if (a === 0) return null;
    const h = "#" + [m[1], m[2], m[3]].map((v) => Math.round(Number(v)).toString(16).padStart(2, "0")).join("");
    return a < 1 ? `${h} @ ${Math.round(a * 100)}%` : h;
  };
  const add = (o: Record<string, number>, k: string | null, n: number) => { if (k) o[k] = (o[k] ?? 0) + n; };
  const bg: Record<string, number> = {}, text: Record<string, number> = {}, border: Record<string, number> = {}, fonts: Record<string, number> = {};
  const gradients = new Set<string>();
  const shadows = new Set<string>();
  const radii: Record<string, number> = {};
  const els = [...document.body.querySelectorAll("*")].slice(0, 8000) as HTMLElement[];
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
    add(bg, hex(cs.backgroundColor), Math.min(r.width * r.height, 1440 * 2700));
    if (cs.backgroundImage.includes("gradient") && gradients.size < 12) gradients.add(cs.backgroundImage.slice(0, 300));
    if (cs.boxShadow !== "none" && shadows.size < 8) shadows.add(cs.boxShadow.slice(0, 200));
    if (cs.borderTopWidth !== "0px" && cs.borderTopStyle !== "none") add(border, hex(cs.borderTopColor), 1);
    if (cs.borderRadius !== "0px") add(radii, cs.borderRadius, 1);
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent ?? "").join("").trim().length;
    if (own) {
      add(text, hex(cs.color), own);
      add(fonts, cs.fontFamily, own);
    }
  }
  const top = (o: Record<string, number>, n: number) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  const sample = (sel: string) => {
    const el = [...document.querySelectorAll(sel)].find((e) => (e as HTMLElement).offsetHeight > 0) as HTMLElement | undefined;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      text: el.innerText?.trim().slice(0, 60), fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing, textTransform: cs.textTransform, color: hex(cs.color), background: hex(cs.backgroundColor),
      backgroundImage: cs.backgroundImage === "none" ? undefined : cs.backgroundImage.slice(0, 200), borderRadius: cs.borderRadius,
      padding: cs.padding, border: cs.borderTopWidth === "0px" ? undefined : `${cs.borderTopWidth} ${cs.borderTopStyle} ${hex(cs.borderTopColor)}`,
      boxShadow: cs.boxShadow === "none" ? undefined : cs.boxShadow,
    };
  };
  const w = window as unknown as Record<string, unknown>;
  const has = (s: string) => !!document.querySelector(s);
  return {
    background: top(bg, 10),
    text: top(text, 10),
    borders: top(border, 6),
    gradients: [...gradients],
    shadows: [...shadows],
    radii: top(radii, 6),
    fonts: top(fonts, 6),
    loadedFonts: [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family.replace(/"/g, "")} ${f.weight} ${f.style}`))].slice(0, 20),
    type: { h1: sample("h1"), h2: sample("h2"), h3: sample("h3"), p: sample("p"), link: sample("a"), button: sample("button, a[class*=btn], a[class*=button]"), input: sample("input") },
    pageBackground: hex(getComputedStyle(document.body).backgroundColor) ?? hex(getComputedStyle(document.documentElement).backgroundColor),
    animation: {
      gsap: !!w.gsap, scrollTrigger: !!w.ScrollTrigger, lenis: !!w.Lenis || has("html.lenis, .lenis"), locomotive: has("[data-scroll-container]"),
      three: !!w.__THREE__ || !!w.THREE, threeVersion: (w.__THREE__ as string) ?? null, spline: has("spline-viewer") || /spline/.test(document.documentElement.innerHTML.slice(0, 300000)),
      lottie: !!w.lottie || has("lottie-player, dotlottie-player"), aos: has("[data-aos]"), framerMotion: has("[data-framer-appear-id], [data-projection-id], [data-framer-name]"),
      swiper: has(".swiper"), cssAnimations: document.getAnimations().length,
    },
    meta: {
      lang: document.documentElement.lang || null,
      themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content") ?? null,
      ogImage: (document.querySelector('meta[property="og:image"], meta[name="twitter:image"]') as HTMLMetaElement | null)?.content ?? null,
      icon: (document.querySelector('link[rel~="icon"]') as HTMLLinkElement | null)?.href ?? null,
    },
  };
}

/** All visible text in reading order, as Markdown: headings, paragraphs, buttons, links, images. */
function outline() {
  const SEL = "h1,h2,h3,h4,h5,h6,p,li,button,a,img,blockquote,label,figcaption,th,td,input,textarea";
  const out: string[] = [];
  const seen = new Set<string>();
  for (const el of document.querySelectorAll(SEL) as NodeListOf<HTMLElement>) {
    if (el.parentElement?.closest(SEL)) continue;
    if (!el.offsetHeight && el.tagName !== "IMG") continue;
    const t = (el.innerText ?? "").replace(/\s+/g, " ").trim();
    const tag = el.tagName;
    let line = "";
    if (/^H\d$/.test(tag)) line = t && `${"#".repeat(Number(tag[1]))} ${t}`;
    else if (tag === "IMG") {
      const img = el as HTMLImageElement;
      line = `![${img.alt || ""}](${img.currentSrc || img.src})`;
    } else if (tag === "A") line = t && `[${t}](${(el as HTMLAnchorElement).href})`;
    else if (tag === "BUTTON") line = t && `[button] ${t}`;
    else if (tag === "INPUT" || tag === "TEXTAREA") line = `[${tag.toLowerCase()}] ${(el as HTMLInputElement).placeholder || (el as HTMLInputElement).type || ""}`;
    else if (tag === "LI") line = t && `- ${t}`;
    else line = t;
    if (line && !seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
  return out.join("\n\n");
}

/** Same-site pages linked from this one (docs, app, about...), shortest first. */
function routes(max: number) {
  const here = new URL(location.href);
  const host = here.host.replace(/^www\./, "");
  const found = new Map<string, string>();
  for (const a of document.querySelectorAll("a[href]") as NodeListOf<HTMLAnchorElement>) {
    try {
      const u = new URL(a.href);
      if (u.host.replace(/^www\./, "") !== host || !/^https?:$/.test(u.protocol)) continue;
      if (/\.(pdf|png|jpe?g|webp|gif|svg|zip|mp4|mp3|json|xml|txt)$/i.test(u.pathname)) continue;
      const path = u.pathname.replace(/\/$/, "") || "/";
      if (path === (here.pathname.replace(/\/$/, "") || "/")) continue;
      if (!found.has(path)) found.set(path, `${u.origin}${u.pathname}${u.search}`);
    } catch {
      // not a URL
    }
  }
  return [...found.entries()].sort((a, b) => a[0].length - b[0].length).slice(0, max).map(([, u]) => u);
}

/**
 * Turns the live page into a frozen copy: scripts out, every file pointed at the local copy, styles injected at runtime
 * (CSS-in-JS) written out, canvases replaced by their screenshot, links to captured pages pointed at the local page.
 */
function freeze(arg: { map: Record<string, string>; pages: Record<string, string>; canvases: Record<string, string>; source: string }) {
  const { map, pages, canvases } = arg;
  const look = (u: string | null) => {
    if (!u || /^(data|blob|javascript|mailto|tel):/i.test(u) || u.startsWith("#")) return u;
    try {
      const a = new URL(u, document.baseURI);
      const hash = a.hash;
      a.hash = "";
      return (map[a.href] ?? a.href) + hash;
    } catch {
      return u;
    }
  };
  const css = (t: string) => t.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (_m, _q, u) => `url("${look(u.trim())}")`);

  document.querySelectorAll("canvas").forEach((c, i) => {
    const file = canvases[String(i)];
    if (!file) return;
    const img = document.createElement("img");
    const r = c.getBoundingClientRect();
    img.src = file;
    img.className = c.className;
    img.setAttribute("style", `${c.getAttribute("style") ?? ""};width:${r.width}px;height:${r.height}px;object-fit:cover`);
    img.alt = "";
    img.dataset.copiedCanvas = "1";
    c.replaceWith(img);
  });

  for (const s of document.querySelectorAll("style")) {
    try {
      const rules = s.sheet ? [...s.sheet.cssRules].map((r) => r.cssText).join("\n") : "";
      s.textContent = css((s.textContent ?? "").trim().length > 20 || !rules ? (s.textContent ?? "") : rules);
    } catch {
      // unreadable sheet
    }
  }
  for (const sh of document.adoptedStyleSheets ?? []) {
    const st = document.createElement("style");
    st.textContent = css([...sh.cssRules].map((r) => r.cssText).join("\n"));
    document.head.append(st);
  }
  document.querySelectorAll("[style]").forEach((el) => el.setAttribute("style", css(el.getAttribute("style") ?? "")));

  document.querySelectorAll("iframe").forEach((f) => { const r = f.getBoundingClientRect(); if (r.width < 10 || r.height < 10) f.remove(); });
  document.querySelectorAll("img").forEach((img) => {
    if (img.dataset.copiedCanvas) return;
    const src = img.currentSrc || img.getAttribute("src") || img.dataset.src || "";
    if (src) img.setAttribute("src", look(src)!);
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.removeAttribute("loading");
  });
  document.querySelectorAll("picture source").forEach((s) => s.remove());
  for (const [sel, attr] of [["video", "src"], ["video", "poster"], ["audio", "src"], ["source", "src"], ["track", "src"], ["embed", "src"], ["object", "data"], ["input[type=image]", "src"], ["link", "href"]] as const) {
    document.querySelectorAll(sel).forEach((el) => { const v = el.getAttribute(attr); if (v) el.setAttribute(attr, look(v)!); });
  }
  document.querySelectorAll("image, use").forEach((el) => {
    for (const a of ["href", "xlink:href"]) { const v = el.getAttribute(a); if (v && !v.startsWith("#")) el.setAttribute(a, look(v)!); }
  });
  document.querySelectorAll("a[href]").forEach((a) => {
    try {
      const u = new URL(a.getAttribute("href")!, document.baseURI);
      const key = `${u.origin}${u.pathname.replace(/\/$/, "") || "/"}`;
      a.setAttribute("href", pages[key] ? pages[key] + u.hash : u.href);
    } catch {
      // keep
    }
  });
  document.querySelectorAll("script, noscript, link[rel=preload], link[rel=modulepreload], link[rel=prefetch], link[rel=dns-prefetch], link[rel=preconnect], meta[http-equiv], base").forEach((e) => e.remove());
  const note = document.createComment(` Frozen copy of ${arg.source}, captured ${new Date().toISOString()} by Meta Radar. Scripts removed; files point at ../files. `);
  document.documentElement.prepend(note);
  if (!document.querySelector("meta[charset]")) {
    const m = document.createElement("meta");
    m.setAttribute("charset", "utf-8");
    document.head.prepend(m);
  }
  return "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
}

/* ----------------------------------------------------------------------------------------------------------------
 * Browser steps
 * -------------------------------------------------------------------------------------------------------------- */

async function open(page: Page, url: string) {
  page.on("dialog", (d) => d.dismiss().catch(() => {}));
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(2000);
  return res;
}

/** Where the page is scrolled to, counting sites that scroll an inner container instead of the window. */
const scrollPos = (page: Page) =>
  page.evaluate(() => {
    let best: Element | null = null;
    let area = 0;
    for (const el of document.querySelectorAll("body *")) {
      if (el.scrollHeight - el.clientHeight < 80) continue;
      const o = getComputedStyle(el).overflowY;
      if (o !== "auto" && o !== "scroll") continue;
      const a = el.clientWidth * el.clientHeight;
      if (a > area) { area = a; best = el; }
    }
    return Math.round(window.scrollY + (best?.scrollTop ?? 0));
  });

/**
 * Scrolls through the page with the mouse wheel (smooth-scroll libraries only follow real wheel events), so lazy
 * images load and scroll animations play. `each` runs once per screen.
 */
async function scrollThrough(page: Page, opts: { slow: boolean; each?: (i: number) => Promise<unknown> }) {
  const vp = page.viewportSize()!;
  await page.mouse.move(vp.width / 2, vp.height / 2);
  let last = -1;
  let still = 0;
  for (let i = 0; i < MAX_SCREENS; i++) {
    if (opts.each) await opts.each(i);
    for (let k = 0; k < 6; k++) {
      await page.mouse.wheel(0, vp.height / 6);
      await page.waitForTimeout(opts.slow ? 110 : 40);
    }
    await page.waitForTimeout(opts.slow ? 550 : 250);
    const pos = await scrollPos(page);
    if (pos === last && ++still >= 2) break;
    if (pos !== last) still = 0;
    last = pos;
  }
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelectorAll("body *").forEach((el) => { if (el.scrollTop) el.scrollTop = 0; });
  });
  await page.mouse.wheel(0, -100000);
  await page.waitForTimeout(800);
}

const jpg = (png: Buffer, q = 84) => sharp(png, { limitInputPixels: false }).jpeg({ quality: q, mozjpeg: true }).toBuffer();

async function fullShot(page: Page) {
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  if (h > 20_000) return null;
  return jpg(await page.screenshot({ fullPage: true, type: "png", timeout: 30_000 }), 82).catch(() => null);
}

async function canvasShots(page: Page, prefix: string, out: Map<string, Buffer | string>) {
  const found: Record<string, string> = {};
  const list = page.locator("canvas");
  const n = Math.min(await list.count(), 20);
  let kept = 0;
  for (let i = 0; i < n && kept < MAX_CANVAS; i++) {
    const c = list.nth(i);
    const box = await c.boundingBox().catch(() => null);
    if (!box || box.width < 80 || box.height < 80) continue;
    // Just the canvas, on a transparent background: everything else is hidden for the shot, so text drawn over a
    // background canvas isn't baked into it. The page is scrolled to the top here, so the box is page-absolute.
    const buf = await (async () => {
      await c.evaluate((el) => {
        el.setAttribute("data-copy-shot", "");
        const st = document.createElement("style");
        st.id = "copy-shot-style";
        st.textContent = "*{visibility:hidden!important}[data-copy-shot]{visibility:visible!important}";
        document.head.append(st);
      });
      try {
        return await page.screenshot({ type: "png", fullPage: true, omitBackground: true, timeout: 15_000, clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: box.width, height: box.height } });
      } finally {
        await c.evaluate((el) => {
          el.removeAttribute("data-copy-shot");
          document.getElementById("copy-shot-style")?.remove();
        });
      }
    })().catch(() => null);
    if (!buf) continue;
    const name = `snapshot/img/${prefix}canvas-${i}.png`;
    out.set(name, buf);
    found[String(i)] = `img/${prefix}canvas-${i}.png`;
    kept++;
  }
  return found;
}

const slugOf = (u: URL) => (u.pathname.replace(/^\/|\/$/g, "").replace(/[^\w-]+/g, "-").slice(0, 60) || "index");
const pageKey = (u: URL) => `${u.origin}${u.pathname.replace(/\/$/, "") || "/"}`;

/* ----------------------------------------------------------------------------------------------------------------
 * The capture
 * -------------------------------------------------------------------------------------------------------------- */

/**
 * lite: for the automatic archive of tech sites (no video, fewer screens, up to 3 linked pages).
 * original + source: capturing an archived copy (the Wayback Machine) of a site that is down.
 */
export type CaptureOpts = { lite?: boolean; original?: string; source?: string };

export async function capture(browser: Browser, url: string, brief: Brief = {}, log: (s: string) => void = () => {}, o: CaptureOpts = {}): Promise<Pack> {
  const start = new URL(url);
  const host = new URL(o.original ?? url).host.replace(/^www\./, "");
  const day = new Date().toISOString().slice(0, 10);
  const root = `copy-${host.replace(/[^\w.-]+/g, "-")}-${day}`;
  const out = new Map<string, Buffer | string>();
  const store = new Store();
  const opts = { ignoreHTTPSErrors: true, acceptDownloads: false, permissions: [] as string[], userAgent: UA };
  const ctxs: BrowserContext[] = [];
  const videoDir = mkdtempSync(join(tmpdir(), "copy-video-"));

  try {
    /* 1. Desktop pass with a video: scroll down slowly, one screenshot per screen (skipped in lite mode). */
    let res: Awaited<ReturnType<typeof open>> = null;
    if (!o.lite) {
    log("desktop video + screens");
    const vctx = await browser.newContext({ ...opts, viewport: { width: 1440, height: 900 }, recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } } });
    ctxs.push(vctx);
    store.watch(vctx);
    vctx.on("page", (p) => p.on("popup", (x) => x.close().catch(() => {})));
    const vp = await vctx.newPage();
    res = await open(vp, url);
    if (!res) throw new Error("the site did not answer");
    if (res.status() >= 400) throw new Error(`the site answered ${res.status()}`);
    await scrollThrough(vp, {
      slow: true,
      each: async (i) => out.set(`screens/desktop-${String(i + 1).padStart(2, "0")}.jpg`, await jpg(await vp.screenshot({ type: "png" }))),
    });
    await vp.waitForTimeout(1200);
    const video = vp.video();
    await vctx.close();
    ctxs.pop();
    const vpath = await video?.path().catch(() => null);
    if (vpath) {
      try {
        out.set("video/scroll-desktop.webm", readFileSync(vpath));
      } catch {
        // no video
      }
    }
    }

    /* 2. Desktop pass for the copy: first screen, full page, canvases, design, text, then the linked pages. */
    log("desktop capture");
    const ctx = await browser.newContext({ ...opts, viewport: { width: 1440, height: 900 } });
    ctxs.push(ctx);
    store.watch(ctx);
    ctx.on("page", (p) => p.on("popup", (x) => x.close().catch(() => {})));
    const page = await ctx.newPage();
    const res2 = await open(page, url);
    res ??= res2;
    if (!res) throw new Error("the site did not answer");
    if (res.status() >= 400) throw new Error(`the site answered ${res.status()}`);
    if (o.lite) {
      log("desktop screens");
      await scrollThrough(page, {
        slow: true,
        each: async (i) => out.set(`screens/desktop-${String(i + 1).padStart(2, "0")}.jpg`, await jpg(await page.screenshot({ type: "png" }), 78)),
      });
    } else {
      await scrollThrough(page, { slow: false });
    }
    const finalUrl = page.url();
    out.set("screens/desktop-first-screen.png", await page.screenshot({ type: "png" }));
    const full = await fullShot(page);
    if (full) out.set("screens/desktop-full-page.jpg", full);
    const info = (await page.evaluate(inspect)) as SiteInfo;
    const look = await page.evaluate(design);
    const text = await page.evaluate(outline);
    out.set("text.md", `# ${info.title}\n\n${text}\n`);
    const linked = o.original ? [] : await page.evaluate(routes, o.lite ? 3 : MAX_PAGES);
    const pages: Record<string, string> = { [pageKey(new URL(finalUrl))]: "index.html", [pageKey(start)]: "index.html" };
    for (const l of linked) pages[pageKey(new URL(l))] = `${slugOf(new URL(l))}.html`;
    const mainCanvas = await canvasShots(page, "", out);

    const extra: { url: string; file: string; title: string; ok: boolean }[] = [];
    for (const l of linked) {
      const u = new URL(l);
      const file = pages[pageKey(u)];
      log(`page ${u.pathname}`);
      const p = await ctx.newPage();
      try {
        await open(p, l);
        await scrollThrough(p, { slow: false });
        const slug = file.replace(/\.html$/, "");
        out.set(`screens/page-${slug}.png`, await p.screenshot({ type: "png" }));
        const f = await fullShot(p);
        if (f) out.set(`screens/page-${slug}-full.jpg`, f);
        const canvases = await canvasShots(p, `${slug}-`, out);
        const t = await p.evaluate(outline);
        out.set(`text-${slug}.md`, `# ${await p.title()}\n\n${t}\n`);
        await store.settle();
        out.set(`snapshot/${file}`, await p.evaluate(freeze, { map: mapFor(store), pages, canvases, source: l }));
        extra.push({ url: l, file, title: await p.title(), ok: true });
      } catch (e) {
        extra.push({ url: l, file, title: (e as Error).message.slice(0, 120), ok: false });
      } finally {
        await p.close().catch(() => {});
      }
    }

    /* 3. Mobile pass. */
    log("mobile");
    const mctx = await browser.newContext({ ...opts, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    ctxs.push(mctx);
    store.watch(mctx);
    try {
      const mp = await mctx.newPage();
      await open(mp, url);
      let i = 0;
      await scrollThrough(mp, {
        slow: false,
        each: async () => { if (i < (o.lite ? 4 : 12)) out.set(`screens/mobile-${String(++i).padStart(2, "0")}.jpg`, await jpg(await mp.screenshot({ type: "png" }))); },
      });
      out.set("screens/mobile-first-screen.png", await mp.screenshot({ type: "png" }));
      const mf = await fullShot(mp);
      if (mf) out.set("screens/mobile-full-page.jpg", mf);
    } catch (e) {
      log(`mobile failed: ${(e as Error).message}`);
    }

    /* 4. Freeze the main page last, once every file from every pass is in. */
    await store.settle();
    out.set("snapshot/index.html", await page.evaluate(freeze, { map: mapFor(store), pages, canvases: mainCanvas, source: finalUrl }));

    /* 5. Files, rewritten stylesheets, notes. */
    for (const [name, buf] of store.files) out.set(`files/${name}`, buf);
    for (const [u, f] of store.byUrl) {
      if (f.mime !== "text/css" && !f.name.endsWith(".css")) continue;
      out.set(`snapshot/css/${f.name}`, rewriteCss(store.files.get(f.name)!.toString("utf8"), u, store));
    }
    const cssVars = varsFrom(store);
    const designOut = { ...look, cssVariables: cssVars };
    out.set("design.json", JSON.stringify(designOut, null, 2));
    out.set("network.json", JSON.stringify({ websockets: store.sockets, requests: store.log }, null, 2));
    out.set("page.json", JSON.stringify({ url, finalUrl, status: res.status(), captured: new Date().toISOString(), info, pages: extra }, null, 2));
    if (brief.image) out.set(imageName(brief)!, brief.image.data);
    out.set("brief.json", briefJson(brief));
    out.set("serve.mjs", SERVE);
    out.set("Preview.bat", "@echo off\r\ncd /d \"%~dp0\"\r\nstart \"\" http://localhost:4321/snapshot/index.html\r\nnode serve.mjs\r\n");
    out.set("START HERE.md", readme({ url: o.original ?? url, finalUrl, info, look: designOut, store, brief, extra, out, source: o.source }));

    let bytes = 0;
    for (const v of out.values()) bytes += typeof v === "string" ? Buffer.byteLength(v) : v.length;
    return { root, files: out, title: info.title, finalUrl, bytes };
  } finally {
    for (const c of ctxs) await c.close().catch(() => {});
    rmSync(videoDir, { recursive: true, force: true });
  }
}

/** URL -> path as seen from snapshot/*.html. */
function mapFor(store: Store) {
  const m: Record<string, string> = {};
  for (const [u, f] of store.byUrl) m[u] = f.mime === "text/css" || f.name.endsWith(".css") ? `css/${f.name}` : `../files/${f.name}`;
  return m;
}

/** Stylesheets point at the local files too (seen from snapshot/css/). */
function rewriteCss(text: string, base: string, store: Store) {
  const local = (u: string) => {
    if (/^(data|blob):/i.test(u) || u.startsWith("#")) return u;
    try {
      const a = new URL(u, base);
      const hash = a.hash;
      a.hash = "";
      const f = store.byUrl.get(a.href);
      if (!f) return a.href + hash;
      return (f.mime === "text/css" || f.name.endsWith(".css") ? f.name : `../../files/${f.name}`) + hash;
    } catch {
      return u;
    }
  };
  return text
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (_m, _q, u) => `url("${local(u.trim())}")`)
    .replace(/@import\s+(['"])([^'"]+)\1/g, (_m, q, u) => `@import ${q}${local(u)}${q}`);
}

/** The CSS custom properties set on :root / html / body (where a site keeps its palette). */
function varsFrom(store: Store) {
  const vars: Record<string, string> = {};
  for (const [, f] of store.byUrl) {
    if (!(f.mime === "text/css" || f.name.endsWith(".css") || f.mime === "text/html")) continue;
    const t = store.files.get(f.name)!.toString("utf8");
    for (const block of t.matchAll(/(?:^|[}\s,])(?::root|html|body)[^{]*\{([^}]*)\}/g)) {
      for (const m of block[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) if (!(m[1] in vars) && Object.keys(vars).length < 120) vars[m[1]] = m[2].trim().slice(0, 120);
    }
  }
  return vars;
}

/** The brief section of START HERE.md (also rewritten into archived packs, see rebrief). */
function briefLines(brief: Brief) {
  const val = (v: string | null | undefined, empty: string) => (v && v.trim() ? v.trim() : `_${empty}_`);
  return [
    "## The brief",
    `- **New name:** ${val(brief.name, "not set, pick one")}`,
    `- **Ticker:** ${val(brief.ticker ? `$${brief.ticker}` : null, "not set")}`,
    `- **Colours:** ${val(brief.colors, "not set, propose a new palette")}`,
    `- **Image:** ${imageName(brief) ?? "_none, make new images_"}`,
    `- **Notes:** ${val(brief.notes, "none")}`,
    "",
  ];
}
const imageName = (brief: Brief) => (brief.image ? `your-image${(brief.image.name.match(/\.[a-z0-9]{2,5}$/i)?.[0] ?? ".png").toLowerCase()}` : null);
const briefJson = (brief: Brief) => JSON.stringify({ name: brief.name ?? null, ticker: brief.ticker ?? null, colors: brief.colors ?? null, notes: brief.notes ?? null, image: brief.image?.name ?? null }, null, 2);

function readme(x: { url: string; finalUrl: string; info: SiteInfo; look: ReturnType<typeof design> & { cssVariables: Record<string, string> }; store: Store; brief: Brief; extra: { url: string; file: string; title: string; ok: boolean }[]; out: Map<string, Buffer | string>; source?: string }) {
  const { info, look, store, brief } = x;
  const site = new URL(x.finalUrl).host;
  const hosts = new Map<string, { n: number; api: Set<string> }>();
  for (const e of store.log) {
    const h = new URL(e.url).host;
    const v = hosts.get(h) ?? { n: 0, api: new Set<string>() };
    v.n++;
    const path = new URL(e.url).pathname;
    const isApi = (e.type === "fetch" || e.type === "xhr") && !/\.(js|css|png|jpe?g|webp|svg|ico|woff2?|webmanifest)$/i.test(path) && !path.startsWith("/cdn-cgi/");
    if (isApi && v.api.size < 12) v.api.add(`${e.method} ${path.length > 70 ? path.slice(0, 70) + "…" : path}`);
    hosts.set(h, v);
  }
  const anim = Object.entries(look.animation).filter(([k, v]) => v && k !== "cssAnimations" && k !== "threeVersion").map(([k]) => k);
  const screens = [...x.out.keys()].filter((k) => k.startsWith("screens/")).length;
  const L = [
    `# Copy tek: ${site}`,
    "",
    `Captured ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC from ${x.url}${x.finalUrl !== x.url && !x.source ? ` (ended up at ${x.finalUrl})` : ""} by Meta Radar.`,
    ...(x.source ? [`**${x.source}**`, ""] : []),
    "Give this whole zip to Claude to rebuild it as a new site.",
    "",
    ...briefLines(brief),
    "## The original",
    `- **Title:** ${info.title || "–"}`,
    `- **Description:** ${info.description || "–"}`,
    `- **Built with:** ${info.stack.join(", ") || "unknown"}`,
    `- **Animation:** ${anim.join(", ") || "none detected"}${look.animation.threeVersion ? ` (three.js r${look.animation.threeVersion})` : ""}, ${look.animation.cssAnimations} CSS animations running`,
    `- **Wallet connect:** ${info.signals.wallet ? "yes" : "no"} · canvases: ${info.signals.canvas} · videos: ${info.signals.video} · inputs: ${info.signals.inputs} · buttons: ${info.signals.buttons}`,
    `- **Pages captured:** index${x.extra.map((p) => `, ${p.file.replace(".html", "")}${p.ok ? "" : " (failed)"}`).join("")}`,
    "",
    "## Design",
    `- **Page background:** ${look.pageBackground ?? "–"}`,
    `- **Backgrounds (by area):** ${look.background.join(", ")}`,
    `- **Text colours:** ${look.text.join(", ")}`,
    `- **Fonts:** ${look.fonts.join(" | ")}`,
    `- **Loaded font files:** ${look.loadedFonts.join(", ") || "–"}`,
    `- **Gradients:** ${look.gradients.length}, **shadows:** ${look.shadows.length}, **radii:** ${look.radii.join(", ") || "–"}`,
    `- CSS variables, type scale and button styles are in design.json.`,
    "",
    "## Servers it talks to (what a working copy has to replace)",
    ...[...hosts.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 25).map(([h, v]) => `- ${h}${h === site ? " (the site itself)" : ""}: ${v.n} requests${v.api.size ? `. API: ${[...v.api].join(", ")}` : ""}`),
    ...(store.sockets.length ? ["", `**Websockets:** ${store.sockets.slice(0, 10).join(", ")}`] : []),
    "",
    "## In this pack",
    `- **screens/**: ${screens} screenshots: every screen while scrolling (desktop and mobile), first screens in full quality, full-page shots, linked pages.`,
    ...(x.out.has("video/scroll-desktop.webm") ? ["- **video/scroll-desktop.webm**: a slow scroll through the page, to see the animations."] : []),
    "- **snapshot/index.html**: frozen offline copy (scripts removed, files point at files/). Double-click **Preview.bat** to view it with fonts (needs Node), or open the HTML directly.",
    `- **files/**: all ${store.files.size} files the site loaded, unmodified (HTML, JS, CSS, images, fonts, video, ${Math.round(store.total / 1048576)} MB).`,
    "- **text.md**: every visible text in reading order. **design.json**: colours, fonts, type scale, CSS variables, animation libraries.",
    "- **network.json**: every request with its type, status and saved file; API calls include what was sent. **page.json**: page info.",
    "- **brief.json**: the brief above, machine-readable.",
    "",
  ];
  return L.join("\n");
}

const SERVE = `// Serves this folder on http://localhost:4321 so the frozen copy loads its fonts (browsers block fonts from file://).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".gif": "image/gif", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf", ".mp4": "video/mp4", ".webm": "video/webm" };
createServer(async (req, res) => {
  const p = normalize(join(root, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!p.startsWith(normalize(root))) return res.writeHead(403).end();
  try { const b = await readFile(p); res.writeHead(200, { "content-type": types[extname(p).toLowerCase()] ?? "application/octet-stream" }).end(b); }
  catch { res.writeHead(404).end("not found"); }
}).listen(4321, () => console.log("open http://localhost:4321/snapshot/index.html  (Ctrl+C to stop)"));
`;

const STORED = /\.(png|jpe?g|webp|avif|gif|woff2?|mp4|webm|mp3|ogg|zip|gz|br|glb|wasm)$/i;

/** One zip, everything inside a folder named after the site. Already-compressed files are stored as they are. */
export function zipPack(p: Pack) {
  const z: Zippable = {};
  for (const [path, v] of p.files) {
    const data = typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v.buffer, v.byteOffset, v.length);
    z[`${p.root}/${path}`] = [data, { level: STORED.test(path) ? 0 : 6 }];
  }
  return Buffer.from(zipSync(z));
}

/* ----------------------------------------------------------------------------------------------------------------
 * Sites that are already down: Radar's own archive first, then the Wayback Machine
 * -------------------------------------------------------------------------------------------------------------- */

/** An archived pack with a new brief: brief.json, the image and the brief section of START HERE.md are replaced. */
export function rebrief(zip: Buffer, brief: Brief, note: string) {
  const files = unzipSync(new Uint8Array(zip));
  const names = Object.keys(files).filter((k) => !k.endsWith("/"));
  const root = names[0].split("/")[0];
  const map = new Map<string, Buffer | string>();
  for (const k of names) map.set(k.slice(root.length + 1), Buffer.from(files[k]));
  for (const k of [...map.keys()]) if (k.startsWith("your-image.")) map.delete(k);
  if (brief.image) map.set(imageName(brief)!, brief.image.data);
  map.set("brief.json", briefJson(brief));
  let md = map.get("START HERE.md")?.toString() ?? "";
  const a = md.indexOf("## The brief");
  const b = md.indexOf("## The original");
  if (a >= 0 && b > a) md = md.slice(0, a) + briefLines(brief).join("\n") + "\n" + md.slice(b);
  md = md.replace("Give this whole zip", `**${note}**\n\nGive this whole zip`);
  map.set("START HERE.md", md);
  return { zip: zipPack({ root, files: map, title: "", finalUrl: "", bytes: 0 }), root };
}

/** The newest Wayback Machine copy of a URL, as a capture address without the Wayback toolbar. */
export async function waybackUrl(url: string) {
  const j = (await fetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => r.json())
    .catch(() => null)) as { archived_snapshots?: { closest?: { available?: boolean; status?: string; url?: string; timestamp?: string } } } | null;
  const c = j?.archived_snapshots?.closest;
  if (!c?.available || !c.url || !c.timestamp || !/^2/.test(c.status ?? "")) return null;
  const at = c.url.replace(/^http:/, "https:").replace(`/web/${c.timestamp}/`, `/web/${c.timestamp}if_/`);
  const t = c.timestamp;
  return { url: at, when: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)} UTC` };
}

/** Asks the Wayback Machine to save a page (free, permanent). Best effort: errors and rate limits are ignored. */
export async function waybackSave(url: string) {
  const r = await fetch(`https://web.archive.org/save/${url}`, { signal: AbortSignal.timeout(90_000), redirect: "manual" }).catch(() => null);
  return r?.status ?? 0;
}

/**
 * Copy tek with fallbacks: the live site; if it's down, Radar's own archived pack (`archive`); then the newest
 * Wayback Machine copy. `note` says where the copy came from when it isn't the live site.
 */
export async function captureAny(
  browser: Browser, url: string, brief: Brief, log: (s: string) => void,
  x: { lite?: boolean; archive?: () => Promise<{ zip: Buffer; when: string } | null> } = {},
) {
  try {
    const p = await capture(browser, url, brief, log, { lite: x.lite });
    return { zip: zipPack(p), root: p.root, title: p.title as string | null, note: null as string | null };
  } catch (e) {
    if (x.lite) throw e;
    const why = (e as Error).message.split("\n")[0].replace(/^page\.goto: /, "").slice(0, 120);
    log(`live site failed (${why}), trying the archives`);
    const own = await x.archive?.().catch(() => null);
    if (own) {
      const note = `The site was down (${why}), so this is Radar's own copy saved ${own.when}.`;
      const r = rebrief(own.zip, brief, note);
      return { zip: r.zip, root: r.root, title: null, note };
    }
    const wb = await waybackUrl(url);
    if (wb) {
      const note = `The site was down (${why}), so this was captured from the Wayback Machine copy of ${wb.when}.`;
      const p = await capture(browser, wb.url, brief, log, { original: url, source: note });
      return { zip: zipPack(p), root: p.root, title: p.title, note };
    }
    throw new Error(`${why}; no archived copy of it exists`);
  }
}
