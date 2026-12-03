/**
 * Copy tek from the command line: node scanner/copy-cli.ts <url> [--name X] [--ticker X] [--colors "..."] [--notes "..."] [--image file]
 * Writes the zip into ./copies.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { chromium } from "playwright";
import { capture, zipPack } from "./copy.ts";

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:\/\//.test(a));
if (!url) throw new Error("usage: node scanner/copy-cli.ts <url> [--name X] [--ticker X] [--colors ...] [--notes ...] [--image file]");
const opt = (k: string) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const img = opt("image");
const browser = await chromium.launch({ args: ["--disable-dev-shm-usage", "--mute-audio"] });
const t = Date.now();
try {
  const pack = await capture(browser, url, { name: opt("name"), ticker: opt("ticker"), colors: opt("colors"), notes: opt("notes"), image: img ? { name: basename(img), data: readFileSync(img) } : null }, (s) => console.log(`  ${s}`));
  const zip = zipPack(pack);
  mkdirSync("copies", { recursive: true });
  const file = join("copies", `${pack.root}.zip`);
  writeFileSync(file, zip);
  console.log(`${file}: ${pack.files.size} files, ${(zip.length / 1048576).toFixed(1)} MB zipped, ${Math.round((Date.now() - t) / 1000)}s`);
} finally {
  await browser.close();
}
