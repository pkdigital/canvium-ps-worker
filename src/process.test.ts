// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { app } from "./app.ts";

const has = (cmd: string, arg: string) => {
  try {
    execFileSync(cmd, [arg], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
// Skipped without Ghostscript and MuPDF (the Docker image has both: see the README for running the tests in it).
const HAS_TOOLS = has("gs", "--version") && has("mutool", "-v");

const ps = (pages: string[], size = "612 792") =>
  `%!PS-Adobe-3.0\n%%Pages: ${pages.length}\n${pages.map((body, i) => `%%Page: ${i + 1} ${i + 1}\n<< /PageSize [${size}] >> setpagedevice /Helvetica findfont 24 scalefont setfont ${body} showpage\n`).join("")}%%EOF\n`;
const pageText = (n: number) => `72 700 moveto (Page ${n}) show`;
const sideways = "300 100 moveto 90 rotate (Sideways text that reads upwards on the page) show 0 -40 moveto (and a second line of sideways text) show";

async function pdfOf(source: string): Promise<Uint8Array> {
  const res = await app.request("/convert", { method: "POST", body: source });
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

/** A PNG of random noise (compresses badly, so a PDF holding it shrinks when resampled). */
function noisePng(w: number, h: number): Uint8Array {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let i = 0; i < raw.length; i++) raw[i] = i % (w * 3 + 1) === 0 ? 0 : (Math.random() * 256) | 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

function form(file: Uint8Array, options: object, mark?: Uint8Array) {
  const f = new FormData();
  f.append("file", new Blob([file]), "file");
  f.append("options", JSON.stringify(options));
  if (mark) f.append("mark", new Blob([mark]), "mark");
  return f;
}
const process = (file: Uint8Array, options: object, mark?: Uint8Array) => app.request("/pdf/process", { method: "POST", body: form(file, options, mark) });

/** Runs mutool on a PDF: its pages' boxes and rotation (`pages`) or its text (`text`). */
function inspect(pdf: Uint8Array, what: "pages" | "text", page = "1-N"): string {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  try {
    writeFileSync(join(dir, "f.pdf"), pdf);
    return what === "pages"
      ? execFileSync("mutool", ["pages", join(dir, "f.pdf"), page], { encoding: "utf8" })
      : execFileSync("mutool", ["draw", "-q", "-F", "txt", join(dir, "f.pdf"), page], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const mediaBoxes = (pdf: Uint8Array) => [...inspect(pdf, "pages").matchAll(/<MediaBox l="([-\d.]+)" b="([-\d.]+)" r="([-\d.]+)" t="([-\d.]+)"/g)].map((m) => m.slice(1).map((n) => Math.round(Number(n))));
const rotations = (pdf: Uint8Array) => inspect(pdf, "pages").split("<page ").slice(1).map((p) => Number(/<Rotate v="(-?\d+)"/.exec(p)?.[1] ?? 0));
const A4 = { width: 595.28, height: 841.89 };

describe.skipIf(!HAS_TOOLS)("pdf process", () => {
  it("returns the whole document by default, untouched in page count", async () => {
    const res = await process(await pdfOf(ps([1, 2, 3].map(pageText))), {});
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("x-pages")).toBe("3");
  }, 30_000);

  it("splits the pages asked for into one PDF each, streamed, leaving out pages past the end", async () => {
    const res = await process(await pdfOf(ps([1, 2, 3, 4].map(pageText))), { split: true, pages: [4, 2, 9] });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { page?: number; pdf?: string; done?: boolean; pages?: number });
    expect(lines.map((l) => l.page ?? "done")).toEqual([2, 4, "done"]);
    expect(lines.at(-1)).toEqual({ done: true, pages: 2 });
    for (const l of lines.slice(0, 2)) {
      const pdf = new Uint8Array(Buffer.from(l.pdf!, "base64"));
      expect(mediaBoxes(pdf)).toHaveLength(1);
      expect(inspect(pdf, "text").trim()).toBe(`Page ${l.page}`);
    }
  }, 30_000);

  it("refuses pages that are all past the end", async () => {
    const res = await process(await pdfOf(ps([pageText(1)])), { split: true, pages: [5] });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/none of the pages/) });
  }, 30_000);

  it("optimises: images resampled for the screen make a smaller file", async () => {
    // A picture (no paper) becomes a PDF page of its own size; 1200 px at 96 dpi resampled to 72 dpi for the screen.
    const picture = noisePng(1200, 900);
    const plain = Buffer.from(await (await process(picture, { watermark: { text: "x", position: "top-left", opacity: 0.1 } })).arrayBuffer());
    const small = Buffer.from(await (await process(picture, { optimise: "screen", watermark: { text: "x", position: "top-left", opacity: 0.1 } })).arrayBuffer());
    expect(small.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(small.length).toBeLessThan(plain.length * 0.75);
  }, 60_000);

  it("keeps the original when optimising doesn't make it smaller", async () => {
    const pdf = await pdfOf(ps([pageText(1)]));
    const res = await process(pdf, { optimise: "print" });
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeLessThanOrEqual(pdf.byteLength);
  }, 30_000);

  it("turns sideways pages upright when asked, and only then", async () => {
    const pdf = await pdfOf(ps([sideways, pageText(2)]));
    expect(rotations(new Uint8Array(await (await process(pdf, { autorotate: true })).arrayBuffer()))).toEqual([90, 0]);
    expect(rotations(new Uint8Array(await (await process(pdf, { autorotate: true, optimise: "ebook" })).arrayBuffer()))).toEqual([90, 0]);
    // optimise alone: Ghostscript's screen and ebook settings would rotate; they don't here.
    expect(rotations(new Uint8Array(await (await process(pdf, { optimise: "screen" })).arrayBuffer()))).toEqual([0, 0]);
  }, 60_000);

  it("fits each page onto the paper in its own orientation", async () => {
    const pdf = await pdfOf(ps([pageText(1)]) + "");
    const landscape = await pdfOf(ps([pageText(1)], "842 400"));
    expect(mediaBoxes(new Uint8Array(await (await process(pdf, { paper: A4 })).arrayBuffer()))).toEqual([[0, 0, 595, 842]]);
    expect(mediaBoxes(new Uint8Array(await (await process(landscape, { paper: A4 })).arrayBuffer()))).toEqual([[0, 0, 842, 595]]);
    // A page turned upright by auto-rotate is fitted as it now stands: landscape, kept as /Rotate 90 on portrait media.
    const turned = new Uint8Array(await (await process(await pdfOf(ps([sideways])), { autorotate: true, paper: A4 })).arrayBuffer());
    expect(rotations(turned)).toEqual([90]);
    expect(mediaBoxes(turned)).toEqual([[0, 0, 595, 842]]);
  }, 60_000);

  it("puts a picture on a sheet of paper", async () => {
    const res = await process(noisePng(400, 300), { paper: A4 });
    expect(res.status).toBe(200);
    expect(mediaBoxes(new Uint8Array(await res.arrayBuffer()))).toEqual([[0, 0, 842, 595]]);
  }, 30_000);

  it("draws a text watermark on every page, and a picture one", async () => {
    const pdf = await pdfOf(ps([1, 2].map(pageText)));
    for (const position of ["centre", "tiled", "bottom-right"]) {
      const out = new Uint8Array(await (await process(pdf, { watermark: { text: "DRAFT ©", position, opacity: 0.2 } })).arrayBuffer());
      expect(inspect(out, "text", "2")).toContain("DRAFT ©");
    }
    const withLogo = await process(pdf, { paper: A4, watermark: { image: true, position: "top-left", opacity: 0.5 } }, noisePng(40, 20));
    expect(withLogo.status).toBe(200);
    expect(Buffer.from(await withLogo.arrayBuffer()).toString("latin1")).toMatch(/\/CvmWmI/);
  }, 60_000);

  it("refuses bad options and files it can't read", async () => {
    const pdf = await pdfOf(ps([pageText(1)]));
    for (const options of [{ optimise: "tiny" }, { split: "yes" }, { paper: { width: 10, height: 10 } }, { watermark: { position: "centre" } }, { watermark: { text: "a", opacity: 2 } }, { pages: [0] }, { colour: "red" }]) {
      expect((await process(pdf, options)).status, JSON.stringify(options)).toBe(400);
    }
    expect((await process(pdf, { watermark: { image: true } })).status).toBe(400);
    const bad = await process(new TextEncoder().encode("neither a PDF nor a picture"), { paper: A4 });
    expect(bad.status).toBe(422);
    expect((await app.request("/pdf/process", { method: "POST", body: "x" })).status).toBe(400);
  }, 30_000);
});
