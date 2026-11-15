// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { app } from "./app.ts";

let HAS_GS = false;
try {
  execFileSync("gs", ["--version"], { stdio: "ignore" });
  HAS_GS = true;
} catch {
  // tests skip without Ghostscript (CI and the Docker image install it)
}

const EPS = `%!PS-Adobe-3.0 EPSF-3.0
%%BoundingBox: 0 0 200 100
%%EndComments
1 0 0 setrgbcolor
10 10 180 80 rectfill
0 setgray
/Helvetica findfont 18 scalefont setfont
20 45 moveto (Canvium EPS) show
showpage
%%EOF
`;

const TWO_PAGE_PS = `%!PS-Adobe-3.0
%%Pages: 2
%%Page: 1 1
/Helvetica findfont 36 scalefont setfont 72 700 moveto (Page one) show showpage
%%Page: 2 2
/Helvetica findfont 36 scalefont setfont 72 700 moveto (Page two) show showpage
%%EOF
`;

async function convert(body: string | Uint8Array) {
  return app.request("/convert", { method: "POST", body: typeof body === "string" ? body : new Uint8Array(body) });
}

describe.skipIf(!HAS_GS)("ps worker", () => {
  it("reports its Ghostscript version and source", async () => {
    const res = await app.request("/health");
    expect(await res.json()).toMatchObject({ ok: true, ghostscript: expect.stringMatching(/^\d+\.\d+/), source: expect.stringContaining("github.com") });
  });

  it("converts EPS to a PDF cropped to its bounding box", async () => {
    const res = await convert(EPS);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(pdf.startsWith("%PDF-")).toBe(true);
    expect(pdf).toMatch(/\/MediaBox\s*\[\s*0 0 200 100\s*\]/);
  }, 30_000);

  it("keeps every page of multi-page PostScript", async () => {
    const pdf = Buffer.from(await (await convert(TWO_PAGE_PS)).arrayBuffer()).toString("latin1");
    expect(pdf.match(/\/Type\s*\/Page\b/g)?.length).toBe(2);
  }, 30_000);

  it("refuses to read files from the container (SAFER)", async () => {
    const res = await convert("%!PS\n(/etc/passwd) (r) file 100 string readstring pop print\nshowpage\n");
    expect(res.status).toBe(422);
    expect(JSON.stringify(await res.json())).not.toMatch(/root:/);
  }, 30_000);

  it("explains input it can't convert", async () => {
    const res = await convert("this is not postscript at all");
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/could not be converted|no pages/) });
  }, 30_000);

  it("rejects an empty body", async () => {
    expect((await convert("")).status).toBe(400);
  });
});

let HAS_MUTOOL = false;
try {
  execFileSync("mutool", ["-v"], { stdio: "ignore" });
  HAS_MUTOOL = true;
} catch {
  // tests skip without MuPDF (CI and the Docker image install it)
}

describe.skipIf(!HAS_GS || !HAS_MUTOOL)("pdf render", () => {
  const pdfOf = async (ps: string) => new Uint8Array(await (await convert(ps)).arrayBuffer());
  const render = (pdf: Uint8Array, query = "") => app.request(`/pdf/render${query}`, { method: "POST", body: pdf });

  it("reports its MuPDF version", async () => {
    expect(await (await app.request("/health")).json()).toMatchObject({ mupdf: expect.stringMatching(/^\d+\.\d+/) });
  });

  it("renders page one as a PNG fitted to the requested size, with page count and size", async () => {
    const res = await render(await pdfOf(EPS), "?size=400");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-pages")).toBe("1");
    expect(res.headers.get("x-page-width-pt")).toBe("200");
    expect(res.headers.get("x-page-height-pt")).toBe("100");
    const png = Buffer.from(await res.arrayBuffer());
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    // IHDR: width and height at bytes 16-23. 200x100 pt fitted into 400x400 px.
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([400, 200]);
  }, 30_000);

  it("counts pages and renders a later page on request", async () => {
    const pdf = await pdfOf(TWO_PAGE_PS);
    const res = await render(pdf, "?page=2&size=256");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-pages")).toBe("2");
    expect((await render(pdf, "?page=3")).status).toBe(422);
  }, 30_000);

  it("streams several pages from one pass, leaving out pages past the end", async () => {
    const ps = `%!PS-Adobe-3.0\n%%Pages: 4\n${[1, 2, 3, 4].map((n) => `%%Page: ${n} ${n}\n/Helvetica findfont 36 scalefont setfont 72 700 moveto (Page ${n}) show showpage\n`).join("")}%%EOF\n`;
    const res = await app.request("/pdf/pages?pages=4,2,2,9&size=128", { method: "POST", body: await pdfOf(ps) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as { page?: number; png?: string; error?: string; done?: boolean; pages?: number });
    expect(lines.map((l) => l.page ?? "done")).toEqual([2, 4, "done"]);
    expect(lines.at(-1)).toEqual({ done: true, pages: 4 });
    for (const l of lines.slice(0, 2)) {
      const png = Buffer.from(l.png!, "base64");
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect(Math.max(png.readUInt32BE(16), png.readUInt32BE(20))).toBe(128);
    }
  }, 30_000);

  it("returns each page's text layer with its image when asked", async () => {
    const ps = `%!PS-Adobe-3.0\n%%Pages: 3\n${[1, 2, 3].map((n) => `%%Page: ${n} ${n}\n/Helvetica findfont 36 scalefont setfont 72 700 moveto (Page ${n}) show showpage\n`).join("")}%%EOF\n`;
    const pdf = await pdfOf(ps);
    const read = async (query: string) =>
      (await (await app.request(`/pdf/pages?${query}`, { method: "POST", body: pdf })).text()).trim().split("\n").map((l) => JSON.parse(l) as { page?: number; text?: string });
    const withText = await read("pages=2,3&size=64&text=1");
    expect(withText.slice(0, 2).map((l) => [l.page, l.text])).toEqual([
      [2, "Page 2"],
      [3, "Page 3"],
    ]);
    expect((await read("pages=2&size=64"))[0]).not.toHaveProperty("text");
  }, 30_000);

  it("refuses bad page lists and PDFs it can't open", async () => {
    const pdf = await pdfOf(TWO_PAGE_PS);
    for (const q of ["", "?pages=0", "?pages=a", "?pages=1,", "?pages=1&size=5"]) {
      expect((await app.request(`/pdf/pages${q}`, { method: "POST", body: pdf })).status, q).toBe(400);
    }
    const bad = await app.request("/pdf/pages?pages=1", { method: "POST", body: new TextEncoder().encode("not a pdf") });
    expect(bad.status).toBe(422);
  }, 30_000);

  it("ends with only the done line when every page is past the end", async () => {
    const res = await app.request("/pdf/pages?pages=7,8", { method: "POST", body: await pdfOf(TWO_PAGE_PS) });
    expect((await res.text()).trim()).toBe(JSON.stringify({ done: true, pages: 2 }));
  }, 30_000);

  it("returns the page image and its text layer together", async () => {
    const res = await app.request("/pdf/preview?size=300", { method: "POST", body: await pdfOf(EPS) });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { png: string; text: string; pages: number; widthPt: number; heightPt: number };
    expect(json).toMatchObject({ pages: 1, widthPt: 200, heightPt: 100 });
    expect(json.text).toContain("Canvium EPS");
    expect(Buffer.from(json.png, "base64").subarray(1, 4).toString("latin1")).toBe("PNG");
  }, 30_000);

  it("explains a PDF it can't open", async () => {
    const res = await render(new TextEncoder().encode("not a pdf at all"));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/could not be rendered/) });
  });

  it("validates its query", async () => {
    expect((await render(new Uint8Array([1]), "?size=5")).status).toBe(400);
    expect((await render(new Uint8Array([1]), "?page=0")).status).toBe(400);
  });
});
