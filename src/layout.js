// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only
//
// Run by the unmodified `mutool` binary (`mutool run layout.js <in> <out> <options.json> [<watermark image>]`), not
// by Node: MuPDF's own scripting, so nothing links against libmupdf. ES5, as mutool's interpreter reads it.
//
// Options (JSON): { image: bool, paper: { width, height } (points, portrait), watermark: { text | image: true,
// position, opacity } }. `image`: the input is a picture (JPEG, PNG, TIFF...), placed on a page of its own size first.
// `paper`: each page is scaled to fit the paper without cropping and centred, the paper turned to the page's own
// orientation. `watermark`: text or the given picture on every page, upright as the page is shown.

var input = scriptArgs[0];
var output = scriptArgs[1];
var opts = JSON.parse(read(scriptArgs[2]));
var markFile = scriptArgs[3];

function num(o) {
  return o.asNumber();
}

/** A page's own value of an inheritable key (MediaBox, CropBox, Rotate, Resources), looking up its parents. */
function inherited(page, key) {
  var node = page;
  for (var depth = 0; depth < 32 && node && !node.isNull(); depth++) {
    var v = node.get(key);
    if (v && !v.isNull()) return v;
    node = node.get("Parent");
  }
  return null;
}

function rect(o) {
  var r = [num(o.get(0)), num(o.get(1)), num(o.get(2)), num(o.get(3))];
  return [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
}

/** The part of a page that shows: its crop box within its media box, in the page's own (unrotated) space. */
function visibleBox(page) {
  var media = rect(inherited(page, "MediaBox"));
  var cropObj = inherited(page, "CropBox");
  if (!cropObj) return media;
  var crop = rect(cropObj);
  var box = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
  return box[2] > box[0] && box[3] > box[1] ? box : media;
}

function rotation(page) {
  var r = inherited(page, "Rotate");
  var v = r ? num(r) % 360 : 0;
  if (v < 0) v += 360;
  return v - (v % 90);
}

function f(n) {
  return (Math.round(n * 1000) / 1000).toString();
}

function pdfRect(doc, r) {
  var a = doc.newArray();
  for (var i = 0; i < 4; i++) a.push(doc.newReal(r[i]));
  return a;
}

/** Wraps a page's content: `before` drawn first, `after` last (each a content stream string). */
function wrapContents(doc, page, before, after) {
  var contents = page.get("Contents");
  var list = doc.newArray();
  if (before !== null) list.push(doc.addStream(before, doc.newDictionary()));
  if (contents && contents.isArray()) for (var i = 0; i < contents.length; i++) list.push(contents.get(i));
  else if (contents && !contents.isNull()) list.push(contents);
  if (after !== null) list.push(doc.addStream(after, doc.newDictionary()));
  page.put("Contents", list);
}

/** The page's own resources dictionary (copied down from a parent when inherited, so adding to it is safe). */
function ownResources(doc, page) {
  var res = page.get("Resources");
  if (res && !res.isNull()) return res;
  var from = inherited(page, "Resources");
  var copy = doc.newDictionary();
  if (from) from.forEach(function (v, k) { copy.put(k, v); });
  page.put("Resources", copy);
  return copy;
}

function subDict(doc, res, key) {
  var d = res.get(key);
  if (!d || d.isNull()) {
    d = doc.newDictionary();
    res.put(key, d);
  }
  return d;
}

var doc;
if (opts.image) {
  // A picture: one page at the picture's own size (its resolution, 96 dpi when it has none).
  doc = new PDFDocument();
  var img = new Image(input);
  var xres = img.getXResolution() || 96;
  var yres = img.getYResolution() || 96;
  var w = (img.getWidth() * 72) / xres;
  var h = (img.getHeight() * 72) / yres;
  var res = doc.newDictionary();
  var xobj = doc.newDictionary();
  xobj.put("Im0", doc.addImage(img));
  res.put("XObject", xobj);
  doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, res, "q " + f(w) + " 0 0 " + f(h) + " 0 0 cm /Im0 Do Q"));
} else {
  doc = new PDFDocument(input);
}

var count = doc.countPages();

if (opts.paper) {
  // Each page scaled (up or down) to fit the paper and centred, the paper turned to the page's own orientation. The
  // page keeps its /Rotate, so the paper is set in the page's unrotated space. Content outside the visible box stays
  // hidden (clipped), as it was.
  var short = Math.min(opts.paper.width, opts.paper.height);
  var long = Math.max(opts.paper.width, opts.paper.height);
  for (var p = 0; p < count; p++) {
    var page = doc.findPage(p);
    var box = visibleBox(page);
    var rot = rotation(page);
    var uw = box[2] - box[0];
    var uh = box[3] - box[1];
    var sideways = rot === 90 || rot === 270;
    var shownW = sideways ? uh : uw;
    var shownH = sideways ? uw : uh;
    var paperW = shownW > shownH ? long : short;
    var paperH = shownW > shownH ? short : long;
    // In the unrotated space the paper's sides swap for a sideways page.
    var pw = sideways ? paperH : paperW;
    var ph = sideways ? paperW : paperH;
    var s = Math.min(pw / uw, ph / uh);
    var tx = (pw - uw * s) / 2 - box[0] * s;
    var ty = (ph - uh * s) / 2 - box[1] * s;
    var resources = inherited(page, "Resources");
    if (resources) page.put("Resources", resources);
    page.put("Rotate", doc.newInteger(rot));
    page.put("MediaBox", pdfRect(doc, [0, 0, pw, ph]));
    var boxes = ["CropBox", "TrimBox", "BleedBox", "ArtBox"];
    for (var b = 0; b < boxes.length; b++) page.delete(boxes[b]);
    wrapContents(
      doc,
      page,
      "q " + f(s) + " 0 0 " + f(s) + " " + f(tx) + " " + f(ty) + " cm " + f(box[0]) + " " + f(box[1]) + " " + f(uw) + " " + f(uh) + " re W n\n",
      "\nQ"
    );
    // Links and other annotations move with the page.
    var annots = page.get("Annots");
    if (annots && annots.isArray()) {
      for (var a = 0; a < annots.length; a++) {
        var an = annots.get(a);
        var r = an.get("Rect");
        if (!r || !r.isArray()) continue;
        var ar = rect(r);
        an.put("Rect", pdfRect(doc, [ar[0] * s + tx, ar[1] * s + ty, ar[2] * s + tx, ar[3] * s + ty]));
      }
    }
  }
}

if (opts.watermark) {
  var wm = opts.watermark;
  var opacity = Math.max(0, Math.min(1, wm.opacity));
  var gs = doc.newDictionary();
  gs.put("Type", doc.newName("ExtGState"));
  gs.put("ca", doc.newReal(opacity));
  gs.put("CA", doc.newReal(opacity));
  var gsRef = doc.addObject(gs);
  var font, fontRef, markImage, markRef, markRatio;
  // Text: Helvetica Bold, one of the PDF's standard fonts, with Latin (Windows-1252) characters.
  var text = "";
  var textUnits = 0;
  if (wm.text) {
    font = new Font("Helvetica-Bold");
    fontRef = doc.addSimpleFont(font, "Latin");
    for (var c = 0; c < wm.text.length; c++) textUnits += font.advanceGlyph(font.encodeCharacter(wm.text.charCodeAt(c)), 0);
    text = wm.text;
  } else {
    markImage = new Image(markFile);
    markRef = doc.addImage(markImage);
    markRatio = markImage.getHeight() / markImage.getWidth();
  }
  var WIN = { 0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88, 0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b, 0x152: 0x8c, 0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99, 0x161: 0x9a, 0x203a: 0x9b, 0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f };
  /** The text as a PDF string in the font's encoding (octal escapes, so any byte is safe). */
  var pdfString = function (t) {
    var out = "(";
    for (var i = 0; i < t.length; i++) {
      var u = t.charCodeAt(i);
      var code = u < 0x80 || (u >= 0xa0 && u < 0x100) ? u : WIN[u] || 0x3f;
      var o = code.toString(8);
      out += "\\" + ("000" + o).slice(-3);
    }
    return out + ")";
  };
  var str = pdfString(text);

  /** One mark of width `w` (points) with its bottom-left corner at (x, y), turned `angle` degrees about its centre. */
  var mark = function (x, y, w, angle) {
    var h = w * (wm.text ? 0.72 / textUnits : markRatio);
    var rad = (angle * Math.PI) / 180;
    var cos = Math.cos(rad), sin = Math.sin(rad);
    var cx = x + w / 2, cy = y + h / 2;
    var place = f(cos) + " " + f(sin) + " " + f(-sin) + " " + f(cos) + " " + f(cx) + " " + f(cy) + " cm ";
    if (wm.text) {
      // Font size such that the text is `w` wide; the box is the cap height, roughly 0.72 of the size.
      var size = w / textUnits;
      return "q " + place + "BT /CvmWmF " + f(size) + " Tf " + f(-w / 2) + " " + f((-size * 0.72) / 2) + " Td " + str + " Tj ET Q\n";
    }
    return "q " + place + f(w) + " 0 0 " + f(h) + " " + f(-w / 2) + " " + f(-h / 2) + " cm /CvmWmI Do Q\n";
  };

  for (var p = 0; p < count; p++) {
    var page = doc.findPage(p);
    var box = visibleBox(page);
    var rot = rotation(page);
    var uw = box[2] - box[0];
    var uh = box[3] - box[1];
    var sideways = rot === 90 || rot === 270;
    var W = sideways ? uh : uw;
    var H = sideways ? uw : uh;
    // From the page as shown (origin bottom left, W x H) to its own space.
    var toPage = rot === 90 ? [0, 1, -1, 0, box[2], box[1]] : rot === 180 ? [-1, 0, 0, -1, box[2], box[3]] : rot === 270 ? [0, -1, 1, 0, box[0], box[3]] : [1, 0, 0, 1, box[0], box[1]];
    var shortSide = Math.min(W, H);
    var margin = shortSide * 0.04;
    var ratio = wm.text ? 0.72 / textUnits : markRatio; // height / width of one mark
    var ops = "";
    if (wm.position === "centre") {
      // Across the middle: 60% of the page's width, no taller than 30% of its height.
      var cw = Math.min(W * 0.6, (H * 0.3) / ratio);
      ops += mark((W - cw) / 2, (H - cw * ratio) / 2, cw, 0);
    } else if (wm.position === "tiled") {
      // A grid of small marks turned 30 degrees, a mark's width apart.
      var tw = Math.min(shortSide * 0.25, (shortSide * 0.12) / ratio);
      var th = tw * ratio;
      var stepX = tw * 1.8, stepY = Math.max(th * 3, tw * 0.6);
      var row = 0;
      for (var y = -stepY; y < H + stepY; y += stepY, row++) {
        for (var x = -stepX + (row % 2 ? stepX / 2 : 0); x < W + stepX; x += stepX) ops += mark(x, y, tw, 30);
      }
    } else {
      // A corner: 25% of the page's short side wide, no taller than 8% of it, inside a 4% margin.
      var kw = Math.min(shortSide * 0.25, (shortSide * 0.08) / ratio);
      var kh = kw * ratio;
      var left = wm.position === "top-left" || wm.position === "bottom-left";
      var top = wm.position === "top-left" || wm.position === "top-right";
      ops += mark(left ? margin : W - margin - kw, top ? H - margin - kh : margin, kw, 0);
    }
    var res = ownResources(doc, page);
    subDict(doc, res, "ExtGState").put("CvmWmG", gsRef);
    if (wm.text) subDict(doc, res, "Font").put("CvmWmF", fontRef);
    else subDict(doc, res, "XObject").put("CvmWmI", markRef);
    // The page's own content is wrapped in q/Q, so whatever state it leaves doesn't move the mark.
    wrapContents(doc, page, "q\n", "\nQ q /CvmWmG gs 0.5 g " + toPage.map(f).join(" ") + " cm\n" + ops + "Q");
  }
}

doc.save(output, "compress,garbage=compact");
