// PDF engine: MuPDF reads, renders and removes content; pdf-lib writes new content.
import * as mupdf from './vendor/mupdf.js';
import * as PDFLib from './vendor/pdf-lib.esm.min.js';

const { PDFDocument, rgb, degrees, BlendMode, LineCapStyle,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix } = PDFLib;

export const FONT_FILES = { sans: 'LiberationSans', serif: 'LiberationSerif', mono: 'LiberationMono' };
// Baseline position from the top of a line box (line height 1.15), as a fraction of size.
export const ASCENT = { sans: 0.92, serif: 0.91, mono: 0.84 };
export const LINE_HEIGHT = 1.15;

const variant = (o) => (o.bold && o.italic ? 'BoldItalic' : o.bold ? 'Bold' : o.italic ? 'Italic' : 'Regular');
export const fontKey = (o) => `${FONT_FILES[o.font]}-${variant(o)}`;

// Open a mupdf document, run fn, always free it.
function withDoc(bytes, fn) {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  try { return fn(doc); } finally { doc.destroy(); }
}
// Copy the bytes out of wasm memory. garbage=4 drops unreferenced (removed) content.
const save = (doc) => doc.saveToBuffer('garbage=4,compress').asUint8Array().slice();

/** Validate, decrypt and repair an incoming PDF. */
export function normalize(bytes, password) {
  return withDoc(bytes, (doc) => {
    if (doc.needsPassword() && !doc.authenticatePassword(password || '')) {
      const e = new Error('password'); e.code = 'PASSWORD'; throw e;
    }
    const pdf = doc.asPDF();
    if (!pdf || !pdf.countPages()) throw new Error('Not a readable PDF');
    return pdf.saveToBuffer('garbage=1,compress,encrypt=none').asUint8Array().slice();
  });
}

export function pageSizes(bytes) {
  return withDoc(bytes, (doc) => Array.from({ length: doc.countPages() }, (_, i) => {
    const [x0, y0, x1, y1] = doc.loadPage(i).getBounds();
    return { w: x1 - x0, h: y1 - y0 };
  }));
}

/** Text lines of a page, in view coordinates (top-left origin, rotation applied). */
export function textLines(bytes, index) {
  return withDoc(bytes, (doc) => {
    const lines = [];
    let line = null;
    doc.loadPage(index).toStructuredText('preserve-whitespace').walk({
      beginLine(bbox, wmode, dir) { line = { bbox, wmode, dir, text: '' }; },
      onChar(c, origin, font, size, quad, color) {
        if (!line.text) {
          const name = font.getName();
          Object.assign(line, {
            x: origin[0], baseline: origin[1], size,
            font: font.isMono() || /courier|mono|consol/i.test(name) ? 'mono'
              : /sans|arial|helvetica|calibri|verdana/i.test(name) ? 'sans'
              : font.isSerif() || /times|georgia|cambria|garamond/i.test(name) ? 'serif' : 'sans',
            bold: font.isBold() || /bold|black|heavy/i.test(name),
            italic: font.isItalic() || /italic|oblique/i.test(name),
            color: toHex(color),
          });
        }
        line.text += c;
      },
      endLine() {
        const level = line.wmode === 0 && line.dir[0] > 0.99;
        if (level && line.text.trim()) lines.push(line);
      },
    });
    return lines;
  });
}

function toHex(color = [0]) {
  let c = color;
  if (c.length === 1) c = [c[0], c[0], c[0]];
  if (c.length === 4) c = [0, 1, 2].map((i) => (1 - c[i]) * (1 - c[3]));
  return '#' + c.slice(0, 3).map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
}

// Rectangle [x0,y0,x1,y1] covered by an object, taking its quarter-turn angle into account.
export function objectRect(o, r = { x: 0, y: 0, w: o.w, h: o.h }) {
  const a = ((o.angle || 0) * Math.PI) / 180, cos = Math.round(Math.cos(a)), sin = Math.round(Math.sin(a));
  const pts = [[r.x, r.y], [r.x + r.w, r.y + r.h]].map(([x, y]) => [o.x + x * cos - y * sin, o.y + x * sin + y * cos]);
  return [Math.min(pts[0][0], pts[1][0]), Math.min(pts[0][1], pts[1][1]),
    Math.max(pts[0][0], pts[1][0]), Math.max(pts[0][1], pts[1][1])];
}

const overlaps = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

/** Permanently remove replaced text and redacted areas from one mupdf page. */
function scrub(doc, index, objects) {
  const page = doc.loadPage(index);
  const edits = objects.filter((o) => o.type === 'text' && o.orig).map((o) => o.orig.rect);
  const redactions = objects.filter((o) => o.type === 'redact').map((o) => objectRect(o));
  if (!edits.length && !redactions.length) return;

  // Pre-existing, never-applied redaction marks must not be applied by us.
  for (const a of page.getAnnotations()) if (a.getType() === 'Redact') page.deleteAnnotation(a);

  const P = mupdf.PDFPage;
  const apply = (rects, image, lineArt) => {
    if (!rects.length) return;
    for (const r of rects) page.createAnnotation('Redact').setRect(r);
    page.applyRedactions(false, image, lineArt, P.REDACT_TEXT_REMOVE);
  };
  // Text edits remove only text; redaction also removes pixels and line art.
  apply(edits, P.REDACT_IMAGE_NONE, P.REDACT_LINE_ART_NONE);
  apply(redactions, P.REDACT_IMAGE_PIXELS, P.REDACT_LINE_ART_REMOVE_IF_TOUCHED);

  // Comments and form fields under a redaction can hold the same secret.
  if (redactions.length) {
    // A fresh handle: the old one still lists the applied redaction marks.
    const fresh = doc.loadPage(index);
    const hit = (a) => redactions.some((r) => overlaps(r, a.getBounds()));
    for (const a of fresh.getAnnotations()) if (hit(a)) fresh.deleteAnnotation(a);
    for (const w of fresh.getWidgets()) if (hit(w)) fresh.deleteAnnotation(w);
  }
}

/** Render one page to PNG, previewing any text removal and redaction. */
export function renderPage(bytes, index, scale, objects = []) {
  return withDoc(bytes, (doc) => {
    let target = doc, i = index, tmp = null;
    if (objects.some((o) => o.type === 'redact' || o.orig)) {
      tmp = new mupdf.PDFDocument();
      tmp.graftPage(0, doc, index);
      target = tmp; i = 0;
    }
    try {
      if (tmp) scrub(target, i, objects);
      const page = target.loadPage(i);
      const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
      const png = pix.asPNG().slice();
      pix.destroy();
      return new Blob([png], { type: 'image/png' });
    } finally { tmp?.destroy(); }
  });
}

/* ---------- Page operations: each returns new PDF bytes ---------- */
const edit = (bytes, fn) => withDoc(bytes, (doc) => { fn(doc); return save(doc); });

export const rotatePage = (bytes, i) => edit(bytes, (doc) => {
  const obj = doc.loadPage(i).getObject();
  const cur = obj.getInheritable('Rotate');
  obj.put('Rotate', ((cur.isNumber() ? cur.asNumber() : 0) + 90) % 360);
});
export const deletePage = (bytes, i) => edit(bytes, (doc) => doc.deletePage(i));
export const movePage = (bytes, from, to) => edit(bytes, (doc) => {
  const order = Array.from({ length: doc.countPages() }, (_, k) => k);
  order.splice(to, 0, ...order.splice(from, 1));
  doc.rearrangePages(order);
});
export const insertBlank = (bytes, after, w, h) => edit(bytes, (doc) => {
  doc.insertPage(after + 1, doc.addPage([0, 0, w, h], 0, doc.newDictionary(), ''));
});
export const appendPdf = (bytes, other) => edit(bytes, (doc) => {
  withDoc(other, (src) => {
    for (let k = 0; k < src.countPages(); k++) doc.graftPage(-1, src, k);
  });
});

/** One A4-width page per image. images: [{bytes, type}] */
export async function imagesToPdf(images) {
  const doc = await PDFDocument.create();
  for (const { bytes, type } of images) {
    const img = type === 'image/png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    const w = 595, h = (w * img.height) / img.width;
    doc.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save();
}

export async function blankPdf() {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  return doc.save();
}

/* ---------- Export ---------- */
const color = (hex) => rgb(...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));

/**
 * Produce the final PDF.
 * pages: [{objects}], loadFont(name) -> Uint8Array
 */
export async function exportPdf(bytes, pages, loadFont, only = null) {
  const matrices = [];
  const cleaned = withDoc(bytes, (doc) => {
    pages.forEach((p, i) => {
      matrices[i] = mupdf.Matrix.invert(doc.loadPage(i).getTransform()); // view -> PDF user space
      scrub(doc, i, p.objects);
    });
    return save(doc);
  });

  const out = await PDFDocument.load(cleaned, { updateMetadata: false });
  out.registerFontkit(window.fontkit);
  const fonts = new Map();
  const getFont = async (o) => {
    const key = fontKey(o);
    if (!fonts.has(key)) fonts.set(key, await out.embedFont(await loadFont(key), { subset: false }));
    return fonts.get(key);
  };

  for (let i = 0; i < pages.length; i++) {
    const page = out.getPage(i);
    for (const o of pages[i].objects) {
      // local (y up) -> flip -> rotate -> translate -> PDF space
      const a = ((o.angle || 0) * Math.PI) / 180;
      const M = mupdf.Matrix;
      const m = M.concat(M.concat(M.concat([1, 0, 0, -1, 0, 0],
        [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]),
      [1, 0, 0, 1, o.x, o.y]), matrices[i]);
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m));
      await drawObject(out, page, o, getFont);
      page.pushOperators(popGraphicsState());
    }
  }
  const result = await out.save();
  if (only === null) return result;
  return withDoc(result, (src) => {
    const one = new mupdf.PDFDocument();
    one.graftPage(0, src, only);
    const b = save(one);
    one.destroy();
    return b;
  });
}

async function drawObject(doc, page, o, getFont) {
  const box = { x: 0, y: -o.h, width: o.w, height: o.h };
  switch (o.type) {
    case 'text': {
      if (!o.text) return;
      const font = await getFont(o);
      const supported = new Set(font.getCharacterSet());
      o.text.replace(/\t/g, '    ').split('\n').forEach((line, n) => {
        // Characters the font lacks become "?" (the editor warns about them).
        const safe = [...line].map((c) => (supported.has(c.codePointAt(0)) ? c : '?')).join('');
        if (safe) page.drawText(safe, {
          x: 0, y: -(o.size * (ASCENT[o.font] + n * LINE_HEIGHT)),
          size: o.size, font, color: color(o.color),
        });
      });
      return;
    }
    case 'whiteout': page.drawRectangle({ ...box, color: color(o.color) }); return;
    case 'redact': page.drawRectangle({ ...box, color: rgb(0, 0, 0) }); return;
    case 'highlight':
      page.drawRectangle({ ...box, color: color(o.color), opacity: 0.4, blendMode: BlendMode.Multiply }); return;
    case 'rect': page.drawRectangle({ ...box, borderColor: color(o.color), borderWidth: o.width }); return;
    case 'ellipse':
      page.drawEllipse({ x: o.w / 2, y: -o.h / 2, xScale: o.w / 2, yScale: o.h / 2,
        borderColor: color(o.color), borderWidth: o.width }); return;
    case 'ink': {
      const d = o.strokes.map((s) => 'M ' + s.map((p) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' L ')).join(' ');
      page.drawSvgPath(d, { x: 0, y: 0, borderColor: color(o.color), borderWidth: o.width,
        borderLineCap: LineCapStyle.Round });
      return;
    }
    case 'image': {
      const img = o.src.startsWith('data:image/png') ? await doc.embedPng(o.src) : await doc.embedJpg(o.src);
      page.drawImage(img, box); return;
    }
  }
}
