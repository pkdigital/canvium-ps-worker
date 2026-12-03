// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ConvertError } from "./convert.ts";

const run = promisify(execFile);

/** Each Ghostscript or mutool pass of a /pdf/process request. Large documents take a while. */
const TIMEOUT_MS = Number(process.env.GS_TIMEOUT_MS ?? 120_000);
/** The mutool script that fits pages to paper and draws watermarks (run by mutool, not Node). */
const LAYOUT_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "layout.js");
/** The PostScript Ghostscript runs before the document to give a PDF/A its sRGB output intent. */
const PDFA_PREFIX = join(dirname(fileURLToPath(import.meta.url)), "pdfa.ps");
/** The mutool script that fixes what Ghostscript leaves in a PDF/A that PDF/A doesn't allow (CMYK blending spaces). */
const PDFA_FIX_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "pdfa-fix.js");
/** The sRGB ICC profile Ghostscript's package ships (Debian and Ubuntu: libgs-common). */
const PDFA_ICC = process.env.PDFA_ICC ?? "/usr/share/color/icc/ghostscript/srgb.icc";
/**
 * Ghostscript's PDF/A-2b: colours converted to sRGB, every font embedded, and what PDF/A doesn't allow left out
 * (PDFACompatibilityPolicy=1: e.g. overprint modes, JavaScript and non-printing annotations) rather than giving up.
 */
const PDFA_ARGS = ["-dPDFA=2", "-dPDFACompatibilityPolicy=1", "-sColorConversionStrategy=RGB", `--permit-file-read=${PDFA_ICC}`, `-sPDFAICC=${PDFA_ICC}`];

export const OPTIMISE = ["screen", "ebook", "print"] as const;
export type Optimise = (typeof OPTIMISE)[number];
/** Ghostscript's name for each: images at 72, 150 and 300 dpi. */
const PDFSETTINGS: Record<Optimise, string> = { screen: "screen", ebook: "ebook", print: "printer" };
export const POSITIONS = ["top-left", "top-right", "bottom-left", "bottom-right", "centre", "tiled"] as const;
export type Position = (typeof POSITIONS)[number];
/** Most pages one split returns. */
export const MAX_SPLIT_PAGES = 500;

export interface ProcessOptions {
  /** Only these pages, in document order (pages past the end are left out). Default: every page. */
  pages?: number[];
  /** One PDF per page. */
  split?: boolean;
  /** Turn sideways pages upright, from the direction of their text (Ghostscript). */
  autorotate?: boolean;
  /** Ghostscript's PDFSETTINGS: smaller files, images resampled for the screen (72 dpi), e-books (150) or print (300). */
  optimise?: Optimise;
  /** Fit each page onto this paper (points, either way round), centred, turned to the page's own orientation. */
  paper?: { width: number; height: number };
  /** Text, or the picture sent with the request, on every page. Opacity 0-1. */
  watermark?: { text?: string; image?: boolean; position: Position; opacity: number };
  /** PDF/A-2b (archival): Ghostscript's last pass over the result, or over each page of a split. */
  pdfa?: boolean;
}

export type Processed = { pdf: Buffer; pages: number } | { split: AsyncGenerator<{ page: number; pdf: Buffer }>; pages: number };

/** Reads the `options` JSON of a request; a message saying what's wrong when it's not valid. */
export function parseOptions(json: unknown): ProcessOptions | string {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return "options must be a JSON object";
  const o = json as Record<string, unknown>;
  const known = new Set(["pages", "split", "autorotate", "optimise", "paper", "watermark", "pdfa"]);
  const extra = Object.keys(o).find((k) => !known.has(k));
  if (extra) return `unknown option: ${extra}`;
  const out: ProcessOptions = {};
  if (o.pages !== undefined) {
    if (!Array.isArray(o.pages) || !o.pages.length || o.pages.length > MAX_SPLIT_PAGES || !o.pages.every((p) => Number.isInteger(p) && (p as number) >= 1)) {
      return `pages must be a list of 1 to ${MAX_SPLIT_PAGES} page numbers`;
    }
    out.pages = [...new Set(o.pages as number[])].sort((a, b) => a - b);
  }
  for (const k of ["split", "autorotate", "pdfa"] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== "boolean") return `${k} must be true or false`;
    out[k] = o[k] as boolean;
  }
  if (o.optimise !== undefined) {
    if (!OPTIMISE.includes(o.optimise as Optimise)) return `optimise must be one of ${OPTIMISE.join(", ")}`;
    out.optimise = o.optimise as Optimise;
  }
  if (o.paper !== undefined) {
    const p = o.paper as { width?: unknown; height?: unknown };
    const ok = (n: unknown) => typeof n === "number" && n >= 72 && n <= 14400;
    if (!p || typeof p !== "object" || !ok(p.width) || !ok(p.height)) return "paper must be { width, height } in points, each 72-14400";
    out.paper = { width: p.width as number, height: p.height as number };
  }
  if (o.watermark !== undefined) {
    const w = o.watermark as Record<string, unknown>;
    if (!w || typeof w !== "object") return "watermark must be an object";
    const hasText = typeof w.text === "string" && w.text.trim().length > 0;
    if (hasText === (w.image === true)) return "watermark needs text or image: true (and the picture as the mark part), not both";
    if (hasText && (w.text as string).length > 200) return "watermark text must be at most 200 characters";
    const position = w.position ?? "centre";
    if (!POSITIONS.includes(position as Position)) return `watermark position must be one of ${POSITIONS.join(", ")}`;
    const opacity = w.opacity ?? 0.3;
    if (typeof opacity !== "number" || !(opacity > 0 && opacity <= 1)) return "watermark opacity must be more than 0 and at most 1";
    out.watermark = { ...(hasText ? { text: w.text as string } : { image: true }), position: position as Position, opacity };
  }
  return out;
}

function failed(err: unknown, what: string): never {
  const e = err as { killed?: boolean; stderr?: string; stdout?: string; message?: string };
  if (e.killed) throw new ConvertError(`${what} took longer than ${TIMEOUT_MS / 1000}s`);
  const text = (e.stderr || e.stdout || e.message || "").trim();
  if (/password|authenticate/i.test(text)) throw new ConvertError("PDF is password protected");
  const detail = text.split("\n").find((l) => l.trim() && !/^warning:/i.test(l.trim())) ?? text.split("\n")[0] ?? "unknown error";
  throw new ConvertError(`${what} failed: ${detail.trim().slice(0, 200)}`);
}

const isPdf = (b: Uint8Array) => b.length >= 5 && Buffer.from(b.subarray(0, 1024)).includes("%PDF-");
/**
 * Whether a PDF declares PDF/A-2 in its XMP metadata (Ghostscript writes it uncompressed). Ghostscript falls back to
 * a plain PDF when it can't make a PDF/A, saying so only on stderr: this catches that.
 */
export const declaresPdfA2 = (b: Uint8Array) => /pdfaid:part(?:='2'|="2"|>2<)/.test(Buffer.from(b).toString("latin1"));

/**
 * Applies the options to a PDF, or to a picture (JPEG, PNG, TIFF, GIF, BMP: placed on a page of its own size first),
 * each step an unmodified `gs` or `mutool` run: the pages wanted (mutool merge), auto-rotate (Ghostscript's
 * AutoRotatePages, from the direction of the text), paper and watermark (mutool run layout.js), optimise (Ghostscript's
 * PDFSETTINGS; kept only when smaller), PDF/A (Ghostscript, PDFA=2; in the same pass as optimise and then always
 * kept; then pdfa-fix.js, mutool), then split (mutool merge, one page each; with PDF/A, each page made PDF/A after it is split off, as mutool's
 * new file has no output intent or metadata). ConvertError for files that can't be read, options that leave no
 * pages, or a PDF/A Ghostscript couldn't make.
 */
export async function processPdf(bytes: Uint8Array, opts: ProcessOptions, mark?: Uint8Array): Promise<Processed> {
  const dir = await mkdtemp(join(tmpdir(), "proc-"));
  let handedOver = false;
  try {
    // A large buffer: Ghostscript warns once per object it changes for PDF/A.
    const exec = (cmd: string, args: string[]) => run(cmd, args, { timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, cwd: dir });
    let step = 0;
    const next = () => join(dir, `s${++step}.pdf`);
    const image = !isPdf(bytes);
    let current = join(dir, image ? "in.img" : "in.pdf");
    await writeFile(current, bytes);
    if (opts.watermark?.image && !mark?.length) throw new ConvertError("watermark picture missing");

    const countPages = async (file: string) => {
      try {
        const out = await exec("mutool", ["show", "-b", file, "trailer/Root/Pages/Count"]);
        const n = Number.parseInt(out.stdout.trim(), 10);
        if (!(n >= 1)) throw new ConvertError("PDF has no pages");
        return n;
      } catch (err) {
        if (err instanceof ConvertError) throw err;
        failed(err, "Reading the PDF");
      }
    };

    // The pages wanted, first, so nothing else works on pages that aren't returned.
    let numbers: number[] | undefined;
    if (!image) {
      const total = await countPages(current);
      numbers = opts.pages?.filter((p) => p <= total) ?? Array.from({ length: total }, (_, i) => i + 1);
      if (!numbers.length) throw new ConvertError(`PDF has ${total} page${total === 1 ? "" : "s"}; none of the pages asked for`);
      if (opts.pages && numbers.length < total) {
        const out = next();
        try {
          await exec("mutool", ["merge", "-o", out, current, numbers.join(",")]);
        } catch (err) {
          failed(err, "Selecting pages");
        }
        current = out;
      }
    } else numbers = [1];

    /** One pdfwrite pass from `from` to `to`; with `pdfa`, a PDF/A-2b, checked. */
    const gsPass = async (from: string, to: string, args: string[], what: string, pdfa = false) => {
      try {
        await exec("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-dNOPROMPT", "-sDEVICE=pdfwrite", ...(pdfa ? PDFA_ARGS : []), ...args, `-sOutputFile=${to}`, ...(pdfa ? [PDFA_PREFIX] : []), "-f", from]);
      } catch (err) {
        failed(err, what);
      }
      if (pdfa) {
        const fixedFile = `${to}.fixed.pdf`;
        try {
          await exec("mutool", ["run", PDFA_FIX_SCRIPT, to, fixedFile]);
        } catch (err) {
          failed(err, what);
        }
        if (await stat(fixedFile).catch(() => null)) await rename(fixedFile, to);
      }
      if (pdfa && !declaresPdfA2(await readFile(to).catch(() => new Uint8Array()))) throw new ConvertError("PDF/A could not be made from this document");
    };
    const ghostscript = async (args: string[], what: string, pdfa = false) => {
      const out = next();
      await gsPass(current, out, args, what, pdfa);
      current = out;
    };
    const layout = opts.paper || opts.watermark || image;
    // PDF/A of the whole file is the last Ghostscript pass, with optimise's settings when asked for; a split's pages are
    // each made PDF/A as they are split off.
    const pdfaWhole = !!opts.pdfa && !opts.split;
    // Auto-rotate before the layout (which turns the paper to each page's orientation); with no layout, in the same
    // Ghostscript pass as optimise or PDF/A.
    const rotateLater = !layout && !image && (!!opts.optimise || pdfaWhole);
    if (opts.autorotate && !image && !rotateLater) await ghostscript(["-dAutoRotatePages=/PageByPage"], "Auto-rotate");
    if (layout) {
      const optionsFile = join(dir, "layout.json");
      const markFile = join(dir, "mark.img");
      await writeFile(optionsFile, JSON.stringify({ image, paper: opts.paper, watermark: opts.watermark }));
      if (opts.watermark?.image && mark) await writeFile(markFile, mark);
      const out = next();
      try {
        await exec("mutool", ["run", LAYOUT_SCRIPT, current, out, optionsFile, ...(opts.watermark?.image ? [markFile] : [])]);
      } catch (err) {
        failed(err, image ? "Reading the picture" : "Laying out the pages");
      }
      current = out;
    }
    const rotate = `-dAutoRotatePages=${opts.autorotate && rotateLater ? "/PageByPage" : "/None"}`;
    const optimise = opts.optimise ? [`-dPDFSETTINGS=/${PDFSETTINGS[opts.optimise]}`, "-dDetectDuplicateImages=true", "-dCompressFonts=true"] : [];
    if (opts.optimise && !pdfaWhole) {
      const before = current;
      const rotateToo = opts.autorotate && rotateLater;
      // PDFSETTINGS turns on auto-rotation for screen and ebook; it's off unless asked for (it comes after, so it wins).
      await ghostscript([...optimise, rotate], "Optimise");
      // A file that's already as small as it gets can come out larger: keep the smaller one, unless it was rotated too.
      if (!rotateToo && (await stat(current)).size >= (await stat(before)).size) current = before;
    }
    // pdfwrite auto-rotates by default: off unless asked for. The PDF/A is kept whatever its size (it is what was asked for).
    if (pdfaWhole) await ghostscript([...optimise, rotate], "Making the PDF/A", true);

    if (!opts.split) {
      const pdf = await readFile(current);
      if (!isPdf(pdf)) throw new ConvertError("No PDF was produced");
      return { pdf, pages: numbers.length };
    }
    const final = current;
    const pages = numbers;
    handedOver = true;
    return {
      pages: pages.length,
      split: (async function* () {
        try {
          for (let i = 0; i < pages.length; i++) {
            const out = join(dir, `page-${i + 1}.pdf`);
            try {
              await exec("mutool", ["merge", "-o", out, final, String(i + 1)]);
            } catch (err) {
              failed(err, `Page ${pages[i]}`);
            }
            if (opts.pdfa) {
              const one = join(dir, `page-${i + 1}-a.pdf`);
              await gsPass(out, one, ["-dAutoRotatePages=/None"], `Page ${pages[i]} as PDF/A`, true);
              await rm(out, { force: true });
              await rename(one, out);
            }
            const pdf = await readFile(out);
            await rm(out, { force: true });
            yield { page: pages[i]!, pdf };
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      })(),
    };
  } finally {
    if (!handedOver) await rm(dir, { recursive: true, force: true });
  }
}
