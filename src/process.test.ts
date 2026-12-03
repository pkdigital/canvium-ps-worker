// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { app } from "./app.ts";
import { declaresPdfA2 } from "./process.ts";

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
/** A value from a PDF's objects, as mutool shows it (e.g. "trailer/Root/OutputIntents", or an object's number). */
function show(pdf: Uint8Array, path: string): string {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  try {
    writeFileSync(join(dir, "f.pdf"), pdf);
    return execFileSync("mutool", ["show", "-e", join(dir, "f.pdf"), path], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Each font of the PDF and whether its program is embedded (a FontFile, FontFile2 or FontFile3 in its descriptor). */
function fonts(pdf: Uint8Array): Array<{ name: string; embedded: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  try {
    writeFileSync(join(dir, "f.pdf"), pdf);
    const all = execFileSync("mutool", ["show", join(dir, "f.pdf"), "grep"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const descriptors = all.split("\n").filter((l) => /\/Type\/FontDescriptor/.test(l));
    return descriptors.map((l) => ({ name: /\/FontName\/([^/\s<>]+)/.exec(l)?.[1] ?? "?", embedded: /\/FontFile[23]?\b/.test(l) }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const mediaBoxes = (pdf: Uint8Array) => [...inspect(pdf, "pages").matchAll(/<MediaBox l="([-\d.]+)" b="([-\d.]+)" r="([-\d.]+)" t="([-\d.]+)"/g)].map((m) => m.slice(1).map((n) => Math.round(Number(n))));
const rotations = (pdf: Uint8Array) => inspect(pdf, "pages").split("<page ").slice(1).map((p) => Number(/<Rotate v="(-?\d+)"/.exec(p)?.[1] ?? 0));
const A4 = { width: 595.28, height: 841.89 };

describe("declaresPdfA2", () => {
  it("reads the PDF/A part from XMP, in the ways it is written", () => {
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(declaresPdfA2(enc("<rdf:Description pdfaid:part='2' pdfaid:conformance='B'/>"))).toBe(true);
    expect(declaresPdfA2(enc('<rdf:Description pdfaid:part="2"/>'))).toBe(true);
    expect(declaresPdfA2(enc("<pdfaid:part>2</pdfaid:part>"))).toBe(true);
    expect(declaresPdfA2(enc("<pdfaid:part>1</pdfaid:part>"))).toBe(false);
    expect(declaresPdfA2(enc("%PDF-1.7 no metadata"))).toBe(false);
  });
});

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

  it("makes a PDF/A-2b: declared in its metadata, with an sRGB output intent and every font embedded", async () => {
    const res = await process(await pdfOf(ps([1, 2].map(pageText))), { pdfa: true });
    expect(res.status).toBe(200);
    const pdf = new Uint8Array(await res.arrayBuffer());
    expect(declaresPdfA2(pdf)).toBe(true);
    const intent = /(\d+) 0 R/.exec(show(pdf, "trailer/Root/OutputIntents"))?.[1];
    expect(show(pdf, intent ?? "0")).toMatch(/\/S\s*\/GTS_PDFA1[\s\S]*\/DestOutputProfile|\/DestOutputProfile[\s\S]*\/S\s*\/GTS_PDFA1/);
    expect(inspect(pdf, "text", "2").trim()).toBe("Page 2");
    expect(fonts(pdf).length).toBeGreaterThan(0);
    expect(fonts(pdf).every((f) => f.embedded)).toBe(true);
    // Not auto-rotated unless asked for (Ghostscript's pdfwrite would by default).
    const sidewaysPdf = await pdfOf(ps([sideways, pageText(2)]));
    expect(rotations(new Uint8Array(await (await process(sidewaysPdf, { pdfa: true })).arrayBuffer()))).toEqual([0, 0]);
    expect(rotations(new Uint8Array(await (await process(sidewaysPdf, { pdfa: true, autorotate: true })).arrayBuffer()))).toEqual([90, 0]);
  }, 60_000);

  it("makes a PDF/A with every other option: paper, watermark and optimise in one, and each page of a split", async () => {
    const pdf = await pdfOf(ps([1, 2, 3].map(pageText)));
    const res = await process(pdf, { pdfa: true, optimise: "ebook", paper: A4, watermark: { text: "DRAFT", position: "tiled", opacity: 0.2 } });
    expect(res.status).toBe(200);
    const out = new Uint8Array(await res.arrayBuffer());
    expect(declaresPdfA2(out)).toBe(true);
    expect(mediaBoxes(out)).toEqual([[0, 0, 595, 842], [0, 0, 595, 842], [0, 0, 595, 842]]);
    expect(inspect(out, "text", "3")).toContain("DRAFT");
    expect(fonts(out).every((f) => f.embedded)).toBe(true);

    const split = await process(pdf, { pdfa: true, split: true, pages: [1, 3], watermark: { image: true, position: "centre", opacity: 0.5 } }, noisePng(40, 20));
    const lines = (await split.text()).trim().split("\n").map((l) => JSON.parse(l) as { page?: number; pdf?: string });
    expect(lines.map((l) => l.page ?? "done")).toEqual([1, 3, "done"]);
    for (const l of lines.slice(0, 2)) {
      const one = new Uint8Array(Buffer.from(l.pdf!, "base64"));
      expect(declaresPdfA2(one)).toBe(true);
      expect(inspect(one, "text").trim()).toBe(`Page ${l.page}`);
    }
  }, 90_000);

  it("blends transparency in RGB in a PDF/A, where the source blended in CMYK (PDF/A allows no CMYK without a CMYK intent)", async () => {
    // A page whose transparency group blends in DeviceCMYK, as print PDFs often do (no xref: both tools repair it).
    const cmykGroup = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Group << /S /Transparency /CS /DeviceCMYK >> /Resources << /ExtGState << /G << /ca 0.5 >> >> >> /Contents 4 0 R >> endobj\n" +
        "4 0 obj << /Length 52 >> stream\n/G gs 0 1 1 0 k 20 20 120 120 re f 1 0 1 0 k 60 60 120 120 re f\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n",
    );
    expect(show(cmykGroup, "grep")).toMatch(/\/CS\s*\/DeviceCMYK/);
    const res = await process(cmykGroup, { pdfa: true });
    expect(res.status).toBe(200);
    const pdf = new Uint8Array(await res.arrayBuffer());
    expect(declaresPdfA2(pdf)).toBe(true);
    const objects = show(pdf, "grep");
    expect(objects).toMatch(/<<[^>]*\/CS\s*\/DeviceRGB[^>]*\/S\s*\/Transparency/);
    expect(objects).not.toMatch(/DeviceCMYK/);
  }, 30_000);

  it("gives every use of a Separation colour one tint transform in a PDF/A (the registration colour white to black)", async () => {
    // Two uses of the registration colour, /All, as print PDFs have for crop marks: Ghostscript's sRGB conversion gives
    // each a different colour at no ink, which PDF/A forbids.
    const content = "/CS0 cs 1 scn 10 10 50 50 re f /CS1 cs 0.5 scn 70 10 50 50 re f /CS2 cs 1 scn 10 70 50 50 re f";
    const all = "[/Separation /All /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [1 1 1 1] /N 1 >>]";
    const spot = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ColorSpace << /CS0 ${all} /CS1 ${all} ` +
        "/CS2 [/Separation /Gold /DeviceCMYK << /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.2 0.8 0.1] /N 1 >>] >> >> /Contents 4 0 R >> endobj\n" +
        `4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
    );
    const res = await process(spot, { pdfa: true });
    expect(res.status).toBe(200);
    const pdf = new Uint8Array(await res.arrayBuffer());
    expect(declaresPdfA2(pdf)).toBe(true);
    const objects = show(pdf, "grep").split("\n");
    const tints = objects.flatMap((l) => /\[\s*\/Separation\s*\/All\s*\/DeviceRGB\s*(\d+) 0 R/.exec(l)?.[1] ?? []);
    expect(tints.length).toBeGreaterThanOrEqual(1);
    expect(new Set(tints).size).toBe(1);
    expect(objects.find((l) => l.startsWith(`${tints[0]} 0 obj`))).toMatch(/\/C0\s*\[\s*1 1 1\s*\]\s*\/C1\s*\[\s*0 0 0\s*\]/);
    expect(objects.some((l) => /\/Separation\s*\/Gold/.test(l))).toBe(true);
  }, 30_000);

  it("writes font names that aren't UTF-8 in ASCII (pdfa-fix.js)", () => {
    const pdf =
      "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> >> endobj\n" +
      "4 0 obj << /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+#BC#D0#B7#A2 /FontDescriptor 5 0 R >> endobj\n" +
      "5 0 obj << /Type /FontDescriptor /FontName /ABCDEF+#BC#D0#B7#A2 /Flags 32 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";
    const dir = mkdtempSync(join(tmpdir(), "t-"));
    try {
      writeFileSync(join(dir, "in.pdf"), pdf, "latin1");
      const fixed = execFileSync("mutool", ["run", join(import.meta.dirname, "pdfa-fix.js"), join(dir, "in.pdf"), join(dir, "out.pdf")], { encoding: "utf8" });
      expect(Number(fixed.trim())).toBe(2);
      const names = execFileSync("mutool", ["show", join(dir, "out.pdf"), "grep"], { encoding: "latin1" }).match(/\/(?:BaseFont|FontName)\/(\S+?)(?=[/>\s])/g) ?? [];
      expect(names).toHaveLength(2);
      for (const n of names) expect(n).toMatch(/^\/(BaseFont|FontName)\/ABCDEF\+[\x21-\x7e]+$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes a picture on paper a PDF/A", async () => {
    const res = await process(noisePng(400, 300), { paper: A4, pdfa: true });
    expect(res.status).toBe(200);
    expect(declaresPdfA2(new Uint8Array(await res.arrayBuffer()))).toBe(true);
  }, 30_000);

  it("refuses bad options and files it can't read", async () => {
    const pdf = await pdfOf(ps([pageText(1)]));
    for (const options of [{ optimise: "tiny" }, { split: "yes" }, { paper: { width: 10, height: 10 } }, { watermark: { position: "centre" } }, { watermark: { text: "a", opacity: 2 } }, { pages: [0] }, { colour: "red" }, { pdfa: "2b" }]) {
      expect((await process(pdf, options)).status, JSON.stringify(options)).toBe(400);
    }
    expect((await process(pdf, { watermark: { image: true } })).status).toBe(400);
    const bad = await process(new TextEncoder().encode("neither a PDF nor a picture"), { paper: A4 });
    expect(bad.status).toBe(422);
    expect((await app.request("/pdf/process", { method: "POST", body: "x" })).status).toBe(400);
  }, 30_000);
});
