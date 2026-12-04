# canvium-ps-worker

A small HTTP service that converts PostScript (`.ps`) and Encapsulated PostScript (`.eps`) to PDF
by running [Ghostscript](https://ghostscript.com/), and renders PDF pages to PNG by running
[MuPDF](https://mupdf.com/)'s `mutool`.

It is the PostScript converter and PDF renderer for [Canvium](https://canvium.com), which makes
previews and thumbnails from the result, and its PDF options: one PDF per page, smaller PDFs, sideways
pages turned upright, pages fitted to a paper size, watermarks, and PDF/A for archiving. It is published on its own, under the GNU Affero General
Public License v3, because it ships Ghostscript and MuPDF (both AGPL-3.0).

## How it uses Ghostscript and MuPDF

- Ghostscript is the unmodified `ghostscript` package from Debian bookworm, installed in the image.
- It is run as a separate program (`gs`) for each request. Nothing links against `libgs`.
- It runs with `-dSAFER`, so a document can't read or write files or run commands. In production
  the container also has no network access.
- MuPDF is the unmodified `mupdf-tools` package from Debian bookworm, run as a separate program
  (`mutool`) for each request. Nothing links against `libmupdf`.
- Fitting pages to paper and drawing watermarks is a script, [`src/layout.js`](src/layout.js), run by the
  same unmodified binary (`mutool run`), MuPDF's own scripting; it is part of this repository and its licence.
  So is [`src/pdfa-fix.js`](src/pdfa-fix.js), which fixes what Ghostscript leaves in a PDF/A that PDF/A doesn't
  allow, and [`src/pdfa.ps`](src/pdfa.ps), the PostScript Ghostscript runs to give a PDF/A its sRGB output intent.
- Source for both: `apt-get source ghostscript mupdf` on Debian bookworm, or the matching releases
  at <https://ghostscript.com/releases/> and <https://mupdf.com/releases/>. `GET /health` reports
  both versions.

## API

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| `POST` | `/convert` | PostScript or EPS bytes | `200 application/pdf`; `422` JSON `{ error }` if the file can't be converted; `413` if over the size limit |
| `POST` | `/pdf/render?page=1&size=2048` | PDF bytes | `200 image/png` of the page, longest side `size` px (16-4096), with headers `x-pages`, `x-page-width-pt`, `x-page-height-pt`; `422` JSON `{ error }` if the PDF can't be rendered (damaged, password protected, no such page) |
| `POST` | `/pdf/preview?page=1&size=2048` | PDF bytes | `200` JSON `{ png (base64), text, pages, widthPt, heightPt }`: the page image and its text layer (empty for scanned pages, at most 20,000 characters) in one call; errors as `/pdf/render` |
| `POST` | `/pdf/pages?pages=2,3,5&size=2048` | PDF bytes | `200 application/x-ndjson`: several pages drawn in one pass and streamed back as each is finished, one line per page `{ page, png (base64) }` (or `{ page, error }` for a page that couldn't be drawn), then `{ done: true, pages }`; pages past the end are left out; a stream without the `done` line was cut short. With `&text=1` each page line also carries `text`, the page's text layer (empty for scanned pages, at most 20,000 characters). `422` JSON `{ error }` if the PDF can't be opened |
| `POST` | `/pdf/process` | `multipart/form-data`: `file` (a PDF, or a picture: JPEG, PNG, TIFF, GIF, BMP), `options` (JSON, below), `mark` (PNG or JPEG, for a picture watermark) | Without `split`: `200 application/pdf` (header `x-pages`). With `split`: `200 application/x-ndjson`, one line per page `{ page, pdf (base64) }` as each is made, then `{ done: true, pages }`; a line `{ error }` and no done line when one fails. `400` JSON `{ error }` for bad options; `422` if the file can't be read or none of the pages asked for exist |
| `GET` | `/health` | | `{ ok, ghostscript, mupdf, source }` |

EPS pages are cropped to the file's `%%BoundingBox`. Multi-page PostScript keeps every page.

### `/pdf/process` options

They combine; each is optional. They run in this order: pages, auto-rotate, paper and watermark, optimise, PDF/A, split.

| Option | Value | What it does |
| --- | --- | --- |
| `pages` | `[2, 3, 5]` | Only these pages (pages past the end are left out). Default: every page. |
| `autorotate` | `true` | Sideways pages turned upright, from the direction of their text (Ghostscript's `AutoRotatePages=/PageByPage`). Pages without text stay as they are. |
| `paper` | `{ "width": 595.28, "height": 841.89 }` | Points, either way round. Each page is scaled to fit the paper without cropping and centred, the paper turned to the page's own orientation. A picture is placed on a page of its own size first, so it is fitted the same way. |
| `watermark` | `{ "text": "DRAFT", "position": "centre", "opacity": 0.15 }` or `{ "image": true, ... }` | Text (Helvetica Bold, mid grey, Latin characters) or the `mark` picture on every page, upright as the page is shown. `position`: `top-left`, `top-right`, `bottom-left`, `bottom-right` (a quarter of the page's short side wide, inside a 4% margin), `centre` (60% of the page's width) or `tiled` (a grid turned 30°); default `centre`. `opacity`: more than 0, at most 1; default 0.3. |
| `optimise` | `"screen"`, `"ebook"` or `"print"` | Ghostscript's `PDFSETTINGS` (`/screen`, `/ebook`, `/printer`: images at 72, 150 and 300 dpi, duplicate images and fonts shared). The result is kept only when it is smaller. |
| `pdfa` | `true` | A PDF/A-2b (archival PDF), made by Ghostscript (`-dPDFA=2 -dPDFACompatibilityPolicy=1 -sColorConversionStrategy=RGB`, with an sRGB output intent from `src/pdfa.ps`): every colour converted to sRGB, every font embedded, and what PDF/A doesn't allow left out (overprint modes, JavaScript, non-printing annotations, interpolated images' interpolation). Then `src/pdfa-fix.js` (mutool) fixes what Ghostscript leaves: transparency groups blending in CMYK blend in RGB, every use of a Separation colour gets one tint transform (the registration colour, `/All`, white to black), and font names that aren't UTF-8 are written in ASCII. The result must declare PDF/A-2 in its metadata, or the request fails with `422`. With `optimise`, in the same Ghostscript pass, and kept whatever its size; with `split`, each page is made PDF/A as it is split off. Needs Ghostscript's sRGB profile (`PDFA_ICC`, default `/usr/share/color/icc/ghostscript/srgb.icc`, from Debian's and Ubuntu's Ghostscript packages). |
| `split` | `true` | One PDF per page, streamed back as NDJSON. |

Settings (environment): `PORT` (default 8080), `GS_TIMEOUT_MS` (default 120000), `PDFA_ICC` (above),
`MUTOOL_TIMEOUT_MS` (default 60000), `MAX_BYTES` (default 200 MB).

## Run it

```sh
docker build -t canvium-ps-worker .
docker run --rm -p 8080:8080 canvium-ps-worker
curl -X POST --data-binary @drawing.eps localhost:8080/convert -o drawing.pdf
```

Or with Node 22+, Ghostscript and mupdf-tools installed: `npm install && npm run dev`. Tests: `npm test`
(tests that need a tool that isn't installed are skipped). To run them all with the image's Ghostscript and MuPDF:

```sh
npm install
docker build -t canvium-ps-worker .
docker run --rm -v "$PWD":/app -w /app --entrypoint npx canvium-ps-worker vitest run
```

Images are published to `ghcr.io/pkdigital/canvium-ps-worker` from `main` (tag `main`) and from
version tags (`v0.1.0` → `0.1.0`), for linux/amd64 and linux/arm64 (Apple silicon).

## Licence

Copyright (C) 2026 PK Digital.

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, version 3.
See [LICENSE](LICENSE). Ghostscript and MuPDF are © Artifex Software, Inc., also under the AGPL-3.0.
