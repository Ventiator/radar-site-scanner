/**
 * The website scan, shared by the local enricher (enricher/site.ts) and the GitHub Actions worker (scanner/worker.ts):
 * visits a coin's site in headless Chromium and returns desktop + mobile screenshots (webp), headline text, outgoing
 * links, the stack it was built with, and signals of real tech (wallet connect, app inputs, canvas/3D, routes).
 * No wallet exists in this browser; downloads, popups and permissions are refused.
 */
import type { Browser } from "playwright";
import sharp from "sharp";

export const KEYWORDS = [
  "launchpad", "launch", "terminal", "scanner", "bot", "agent", "ai", "game", "play", "stake", "staking", "airdrop",
  "rewards", "burn", "buyback", "dashboard", "app", "docs", "whitepaper", "roadmap", "tokenomics", "dex", "swap",
  "bridge", "nft", "mint", "presale", "lottery", "jackpot", "casino", "prediction", "bet", "vault", "yield", "creator fees",
];

/** Runs inside the page: everything we want to know about the site, in one pass. */
export function inspect() {
  const text = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim();
  const html = document.documentElement.outerHTML;
  const headings = [...document.querySelectorAll("h1, h2")].map((h) => (h as HTMLElement).innerText.trim()).filter(Boolean).slice(0, 10);
  const links = [...new Set([...document.querySelectorAll("a[href]")].map((a) => (a as HTMLAnchorElement).href).filter((h) => h.startsWith("http")))].slice(0, 80);
  const meta = (n: string) => document.querySelector(`meta[name="${n}"], meta[property="${n}"]`)?.getAttribute("content") ?? null;
  const stack: string[] = [];
  const has = (re: RegExp) => re.test(html);
  if (has(/__NEXT_DATA__|\/_next\//)) stack.push("next");
  if (has(/__NUXT__|\/_nuxt\//)) stack.push("nuxt");
  if (has(/\/assets\/index-[\w-]+\.js|type="module" crossorigin/)) stack.push("vite");
  if (has(/framerusercontent|framer\.com\/m\//)) stack.push("framer");
  if (has(/data-wf-page|webflow\.com/)) stack.push("webflow");
  if (has(/wixstatic|wix\.com/)) stack.push("wix");
  if (has(/carrd\.co|_carrd/)) stack.push("carrd");
  if (has(/lovable|gpt-engineer/)) stack.push("lovable");
  if (has(/bolt\.new|stackblitz/)) stack.push("bolt");
  if (has(/v0\.dev|v0\.app/)) stack.push("v0");
  if (has(/wp-content|wp-includes/)) stack.push("wordpress");
  if (has(/squarespace/)) stack.push("squarespace");
  if (has(/gitbook/)) stack.push("gitbook");
  if (has(/three\.module|three\.min\.js|THREE\.|@react-three/)) stack.push("three.js");
  const gen = meta("generator");
  if (gen) stack.push(`generator:${gen.slice(0, 40)}`);
  return {
    title: document.title.slice(0, 200),
    description: (meta("description") ?? meta("og:description") ?? "").slice(0, 400),
    headings,
    text: text.slice(0, 3000),
    links,
    stack,
    signals: {
      wallet: /connect wallet|phantom|solflare|backpack|wallet-adapter/i.test(text + html.slice(0, 400000)),
      canvas: document.querySelectorAll("canvas").length,
      video: document.querySelectorAll("video").length,
      inputs: document.querySelectorAll("input, textarea, select").length,
      buttons: document.querySelectorAll("button").length,
      internalRoutes: [...new Set([...document.querySelectorAll("a[href]")].map((a) => (a as HTMLAnchorElement).href)
        .filter((h) => { try { const u = new URL(h); return u.host === location.host && u.pathname !== "/" && !u.hash; } catch { return false; } }))].length,
      words: text.split(" ").length,
      keywords: [] as string[],
    },
  };
}

export type SiteInfo = ReturnType<typeof inspect>;
export type Scan = {
  status: number | null; finalUrl: string; info: SiteInfo;
  desktop: Buffer; mobile: Buffer | null; color: string; theme: "dark" | "light";
};

/** Dominant colour and light/dark theme of the first screen. */
async function look(png: Buffer) {
  const st = await sharp(png).stats();
  const d = st.dominant;
  const lum = 0.2126 * st.channels[0].mean + 0.7152 * st.channels[1].mean + 0.0722 * st.channels[2].mean;
  return { color: "#" + [d.r, d.g, d.b].map((v) => v.toString(16).padStart(2, "0")).join(""), theme: (lum < 110 ? "dark" : "light") as "dark" | "light" };
}

/** light: ~4x smaller files, still sharp at the sizes the dashboard shows. */
const webp = (png: Buffer, width: number, light: boolean) =>
  sharp(png).resize({ width: light ? Math.round(width * 0.66) : width, withoutEnlargement: true }).webp({ quality: light ? 55 : 72 }).toBuffer();

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** Scans one site. Throws when the site doesn't load. */
export async function scanPage(b: Browser, url: string, opts: { light?: boolean; noMedia?: boolean } = {}): Promise<Scan> {
  const light = !!opts.light;
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true, acceptDownloads: false, permissions: [], userAgent: UA });
  const page = await ctx.newPage();
  ctx.on("page", (p) => {
    // close popups opened by the site
    if (p !== page) p.close().catch(() => {});
  });
  page.on("dialog", (d) => d.dismiss().catch(() => {}));
  // No video or audio when memory is tight (hero videos are the usual hog); the screenshot shows the poster frame.
  if (opts.noMedia) await ctx.route("**/*", (r) => (r.request().resourceType() === "media" ? r.abort() : r.continue()));
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForLoadState("networkidle", { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const info = await page.evaluate(inspect);
    const lower = `${info.title} ${info.description} ${info.headings.join(" ")} ${info.text}`.toLowerCase();
    info.signals.keywords = KEYWORDS.filter((k) => new RegExp(`\\b${k}\\b`).test(lower));
    const png = await page.screenshot({ type: "png" });
    const desktop = await webp(png, 1440, light);
    const { color, theme } = await look(png);

    let mobile: Buffer | null = null;
    const mob = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true, acceptDownloads: false });
    try {
      const mp = await mob.newPage();
      mp.on("dialog", (d) => d.dismiss().catch(() => {}));
      await mp.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await mp.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      await mp.waitForTimeout(1200);
      mobile = await webp(await mp.screenshot({ type: "png" }), 390, light);
    } catch {
      mobile = null;
    } finally {
      await mob.close().catch(() => {});
    }
    return { status: res?.status() ?? null, finalUrl: page.url(), info, desktop, mobile, color, theme };
  } finally {
    await ctx.close().catch(() => {});
  }
}
