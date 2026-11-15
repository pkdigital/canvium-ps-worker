// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ConvertError } from "./convert.ts";

const run = promisify(execFile);

const TIMEOUT_MS = Number(process.env.MUTOOL_TIMEOUT_MS ?? 60_000);
/** Longest page text returned; a page of dense text is a few thousand characters. */
const MAX_TEXT_CHARS = 20_000;

export interface PdfPage {
  /** PNG of the page, white background, longest side `longSide` pixels at most. */
  png: Buffer;
  /** The page's text layer (empty for scanned pages), when asked for. At most MAX_TEXT_CHARS. */
  text?: string;
  /** Number of pages in the document. */
  pages: number;
  /** Size of the rendered page in points (1/72 inch), after its /Rotate. */
  widthPt: number;
  heightPt: number;
}

function fail(err: unknown, what: string): never {
  const e = err as { killed?: boolean; stderr?: string; stdout?: string; message?: string };
  if (e.killed) throw new ConvertError(`${what} took longer than ${TIMEOUT_MS / 1000}s`);
  const text = (e.stderr || e.stdout || e.message || "").trim();
  if (/password|authenticate/i.test(text)) throw new ConvertError("PDF is password protected");
  const detail = text.split("\n").find((l) => l.trim()) ?? "unknown error";
  throw new ConvertError(`PDF could not be rendered: ${detail.slice(0, 200)}`);
}

/**
 * Render one page of a PDF to PNG with MuPDF's `mutool draw`.
 *
 * MuPDF runs as a separate, unmodified program (Debian's mupdf-tools package); nothing links
 * against libmupdf. It decodes large embedded images at the size it needs, so a page holding a
 * 50-megapixel photo renders in well under a second where other renderers take 10 s or more.
 * The container has no network access; mutool reads only the file it is given.
 */
export async function renderPdfPage(bytes: Uint8Array, page = 1, longSide = 2048, withText = false): Promise<PdfPage> {
  const dir = await mkdtemp(join(tmpdir(), "pdf-"));
  try {
    const input = join(dir, "in.pdf");
    const output = join(dir, "out.png");
    await writeFile(input, bytes);
    const opts = { timeout: TIMEOUT_MS, killSignal: "SIGKILL" as const, maxBuffer: 4 * 1024 * 1024, cwd: dir };

    // Page count and the page's box. `mutool info` is slow on big files (it walks every
    // object), so read the page tree count and the page's bounds directly.
    let pages: number;
    let widthPt: number;
    let heightPt: number;
    try {
      const count = await run("mutool", ["show", "-b", input, "trailer/Root/Pages/Count"], opts);
      pages = Number.parseInt(count.stdout.trim(), 10);
      const box = await run("mutool", ["pages", input, String(page)], opts);
      // <page pagenum="1"> <MediaBox l="0" b="0" r="612" t="792" /> ... <Rotate v="0" />
      const tag = (name: string) => new RegExp(`<${name} l="([-\\d.]+)" b="([-\\d.]+)" r="([-\\d.]+)" t="([-\\d.]+)"`).exec(box.stdout);
      const b = tag("CropBox") ?? tag("MediaBox");
      if (!b) throw new Error(`no page box for page ${page}`);
      const [l, bt, r, t] = b.slice(1).map(Number) as [number, number, number, number];
      const rotate = Number(/<Rotate v="(-?\d+)"/.exec(box.stdout)?.[1] ?? 0);
      [widthPt, heightPt] = [Math.abs(r - l), Math.abs(t - bt)];
      if (Math.abs(rotate) % 180 === 90) [widthPt, heightPt] = [heightPt, widthPt];
    } catch (err) {
      fail(err, "reading the PDF");
    }
    if (!(pages >= 1)) throw new ConvertError("PDF has no pages");
    if (page > pages) throw new ConvertError(`PDF has ${pages} pages; page ${page} requested`);
    if (!(widthPt > 0 && heightPt > 0)) throw new ConvertError(`PDF page ${page} has no size`);

    const textFile = join(dir, "out.txt");
    try {
      // -w/-h fit the page inside longSide x longSide, keeping its shape. -A 8: full antialiasing.
      // The text layer (if asked) is extracted at the same time, by a second mutool process.
      await Promise.all([
        run("mutool", ["draw", "-q", "-A", "8", "-c", "rgb", "-w", String(longSide), "-h", String(longSide), "-F", "png", "-o", output, input, String(page)], opts),
        withText ? run("mutool", ["draw", "-q", "-F", "txt", "-o", textFile, input, String(page)], opts) : null,
      ]);
    } catch (err) {
      fail(err, "rendering the PDF");
    }
    const png = await readFile(output).catch(() => null);
    if (!png || png.length < 8) throw new ConvertError(`PDF page ${page} produced no image`);
    let text: string | undefined;
    if (withText) {
      const raw = await readFile(textFile, "utf8").catch(() => "");
      // Collapse the layout whitespace mutool keeps, but keep paragraph breaks.
      text = tidyText(raw);
    }
    return { png, pages, widthPt, heightPt, text };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One page from renderPdfPages: its PNG, or why it couldn't be drawn; with its text layer when asked for. */
export type PageImage = ({ page: number; png: Buffer } | { page: number; error: string }) & { text?: string };

/** Collapse the layout whitespace mutool keeps, but keep paragraph breaks; at most MAX_TEXT_CHARS. */
const tidyText = (raw: string) => raw.replace(/\f/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, MAX_TEXT_CHARS);

/**
 * Several pages of a PDF, drawn by one `mutool draw` over the page list, so the file is written
 * and opened once however many pages are asked for (as ImageMagick's frame range did, with
 * Ghostscript underneath). Pages past the end are left out. Resolves once the PDF has been
 * opened (ConvertError if it can't be: damaged, password protected); `images` then yields each
 * page, in order, as soon as mutool has finished it, so callers can stream them on while later
 * pages are still being drawn. A page that can't be drawn yields an error and the rest carry on.
 * With `withText`, each page also carries its text layer (empty for scans), extracted by a second
 * mutool alongside the drawing. Stopping early (return() on the iterator) kills mutool and deletes
 * the files.
 */
export async function renderPdfPages(bytes: Uint8Array, pages: number[], longSide = 2048, withText = false): Promise<{ total: number; images: AsyncGenerator<PageImage> }> {
  const dir = await mkdtemp(join(tmpdir(), "pdf-"));
  const input = join(dir, "in.pdf");
  let total: number;
  try {
    await writeFile(input, bytes);
    try {
      const count = await run("mutool", ["show", "-b", input, "trailer/Root/Pages/Count"], { timeout: TIMEOUT_MS, killSignal: "SIGKILL", cwd: dir });
      total = Number.parseInt(count.stdout.trim(), 10);
    } catch (err) {
      fail(err, "reading the PDF");
    }
    if (!(total >= 1)) throw new ConvertError("PDF has no pages");
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  const list = [...new Set(pages)].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  return { total, images: drawPages(dir, input, list, longSide, withText) };
}

async function* drawPages(dir: string, input: string, list: number[], longSide: number, withText: boolean): AsyncGenerator<PageImage> {
  const file = (page: number) => join(dir, `p${page}.png`);
  // Text of every page, in parallel with the drawing (much quicker than drawing, so it is ready first).
  const texter = withText && list.length
    ? spawn("mutool", ["draw", "-q", "-F", "txt", "-o", join(dir, "p%d.txt"), input, list.join(",")], { cwd: dir, stdio: "ignore" })
    : null;
  const textDone = texter
    ? new Promise<void>((resolve) => {
        texter.on("close", () => resolve());
        texter.on("error", () => resolve());
      })
    : Promise.resolve();
  const textOf = async (page: number): Promise<{ text?: string }> => {
    if (!texter) return {};
    await textDone;
    const raw = await readFile(join(dir, `p${page}.txt`), "utf8").catch(() => null);
    return raw === null ? {} : { text: tidyText(raw) };
  };
  let exited = false;
  let stderr = "";
  const child = list.length
    ? spawn("mutool", ["draw", "-q", "-A", "8", "-c", "rgb", "-w", String(longSide), "-h", String(longSide), "-F", "png", "-o", join(dir, "p%d.png"), input, list.join(",")], {
        cwd: dir,
        stdio: ["ignore", "ignore", "pipe"],
      })
    : null;
  child?.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
  child?.on("close", () => (exited = true));
  child?.on("error", (err) => ((stderr += String(err)), (exited = true)));
  try {
    let lastProgress = Date.now();
    for (let i = 0; i < list.length; ) {
      const page = list[i]!;
      // mutool writes the pages in order: a page is complete once the next one has been started, or mutool has exited.
      if (exited || (i + 1 < list.length && existsSync(file(list[i + 1]!)))) {
        const png = await readFile(file(page)).catch(() => null);
        await rm(file(page), { force: true });
        if (png && png.length >= 8 && png.subarray(1, 4).toString("latin1") === "PNG") yield { page, png, ...(await textOf(page)) };
        else {
          const why = stderr.split("\n").find((l) => /error/i.test(l))?.trim();
          yield { page, error: `PDF page ${page} produced no image${why ? `: ${why.slice(0, 200)}` : ""}`, ...(await textOf(page)) };
        }
        i++;
        lastProgress = Date.now();
        continue;
      }
      if (Date.now() - lastProgress > TIMEOUT_MS) {
        child?.kill("SIGKILL");
        texter?.kill("SIGKILL");
        for (const p of list.slice(i)) yield { page: p, error: `PDF page ${p} took longer than ${TIMEOUT_MS / 1000}s` };
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    if (child && !exited) child.kill("SIGKILL");
    if (texter && texter.exitCode === null) texter.kill("SIGKILL");
    await textDone;
    await rm(dir, { recursive: true, force: true });
  }
}

/** MuPDF version, reported by /health so a deployment can be checked against its source. */
export async function mupdfVersion(): Promise<string | null> {
  try {
    const { stdout, stderr } = await run("mutool", ["-v"], { timeout: 5000 }).catch((e) => e as { stdout: string; stderr: string });
    return /(\d+\.\d+(\.\d+)?)/.exec(`${stdout}${stderr}`)?.[1] ?? null;
  } catch {
    return null;
  }
}
