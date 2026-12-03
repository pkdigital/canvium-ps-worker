// Copyright (C) 2026 PK Digital
// SPDX-License-Identifier: AGPL-3.0-only
//
// Run by the unmodified mutool binary (`mutool run pdfa-fix.js in.pdf out.pdf`) on Ghostscript's PDF/A, before it is
// returned (process.ts). It fixes two things Ghostscript leaves that PDF/A doesn't allow, both common in print PDFs:
// - a transparency group blending in DeviceCMYK (PDF/A allows CMYK only with a CMYK output intent; ours is sRGB):
//   it blends in DeviceRGB instead, as the colours in it now are;
// - Separation colour spaces of one name with different alternates or tint transforms (PDF/A requires them to be the
//   same): each name gets the first one's. The registration colour, /All, gets white at no ink and black at full,
//   which is what it is; Ghostscript's sRGB conversion gives each use of it a different colour at no ink;
// - font names that aren't UTF-8 (PDF/A requires it; fonts from some Chinese and Japanese systems are named in their
//   own encodings): each character past ASCII is written as its hex code instead. The fonts are embedded, so the
//   name is only a label.
// Writes out.pdf only when something was changed, and prints how many objects were.

function nameOf(o) {
  return o && o.isName() ? o.asName() : null;
}

/** The name with every character outside printable ASCII as its hex code; null when there are none. */
function asciiName(name) {
  var out = name.replace(/[^\x21-\x7e]/g, function (c) {
    return c.charCodeAt(0).toString(16).toUpperCase();
  });
  return out == name ? null : out;
}

var doc = new PDFDocument(scriptArgs[0]);
var count = doc.countObjects();
var fixed = 0;
var separations = {};
var registration = null;

for (var i = 1; i < count; i++) {
  var obj = doc.newIndirect(i, 0);
  if (obj.isDictionary()) {
    var type = nameOf(obj.get("Type"));
    var key = type == "Font" ? "BaseFont" : type == "FontDescriptor" ? "FontName" : null;
    var renamed = key && nameOf(obj.get(key)) && asciiName(nameOf(obj.get(key)));
    if (renamed) {
      obj.put(key, doc.newName(renamed));
      fixed++;
    }
    var group = obj.get("Group");
    if (group && group.isDictionary() && nameOf(group.get("S")) == "Transparency" && nameOf(group.get("CS")) == "DeviceCMYK") {
      group.put("CS", doc.newName("DeviceRGB"));
      fixed++;
    }
  } else if (obj.isArray() && obj.length == 4 && nameOf(obj.get(0)) == "Separation" && nameOf(obj.get(1))) {
    var name = nameOf(obj.get(1));
    if (name == "All" && nameOf(obj.get(2)) == "DeviceRGB") {
      if (!registration) {
        registration = doc.addObject({ FunctionType: 2, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1], C0: [1, 1, 1], C1: [0, 0, 0], N: 1 });
      }
      obj.put(3, registration);
      fixed++;
    } else if (!separations[name]) {
      separations[name] = { alternate: obj.get(2), tint: obj.get(3) };
    } else {
      obj.put(2, separations[name].alternate);
      obj.put(3, separations[name].tint);
      fixed++;
    }
  }
}
print(fixed);
if (fixed) doc.save(scriptArgs[1], "compress,garbage=compact");
