import * as engine from './engine.js';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, props = {}) => Object.assign(Object.assign(document.createElement(tag), { className: cls || '' }), props);
const clone = (v) => structuredClone(v);
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', 'i');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
};
const uid = () => Math.random().toString(36).slice(2, 10);

// doc is immutable per step: {bytes, pages: [{objects}]}
let doc = null, sizes = [], name = 'document.pdf';
let undoStack = [], redoStack = [];
let tool = 'select', selected = null, zoom = 1, dirty = false;
const style = { font: 'sans', size: 14, bold: false, italic: false, color: '#000000', width: 2, highlight: '#ffe600' };
const views = []; // per page: {root, img, layer, visible, key, lines}

/* ---------- Helpers ---------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
}
const fontCache = new Map();
async function loadFont(key) {
  if (!fontCache.has(key)) {
    const res = await fetch(`fonts/${key}.ttf`);
    if (!res.ok) throw new Error('Font missing: ' + key);
    fontCache.set(key, new Uint8Array(await res.arrayBuffer()));
  }
  return fontCache.get(key);
}
const find = (id) => {
  for (let p = 0; p < doc.pages.length; p++) {
    const o = doc.pages[p].objects.find((x) => x.id === id);
    if (o) return { o, p };
  }
  return null;
};

/* ---------- History and autosave ---------- */
function snapshot() {
  return { bytes: doc.bytes, pages: clone(doc.pages) };
}
/** Call before a change. */
function checkpoint(snap = snapshot()) {
  undoStack.push(snap);
  if (undoStack.length > 40) undoStack.shift();
  redoStack = [];
  changed();
}
function changed() {
  dirty = true;
  updateButtons();
  autosave();
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => doc && !$('#sidebar').hidden && drawThumbs(), 250);
}
let thumbTimer;
function step(from, to) {
  finishEditing();
  if (!from.length) return;
  to.push(snapshot());
  const structural = from.at(-1).bytes !== doc.bytes;
  doc = from.pop();
  selected = null;
  structural ? rebuild() : drawAll();
  changed();
}

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('paperkit', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function store(value) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('kv', value === undefined ? 'readonly' : 'readwrite');
    const s = tx.objectStore('kv');
    const r = value === undefined ? s.get('current') : s.put(value, 'current');
    tx.oncomplete = () => { res(r.result); d.close(); };
    tx.onerror = () => rej(tx.error);
  });
}
let saveTimer;
function autosave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store({ name, bytes: doc.bytes, pages: doc.pages }).catch(() => {}), 600);
}

/* ---------- Opening ---------- */
async function imageToBytes(file) {
  // Re-encode so that orientation is applied and any format works.
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
  const c = el('canvas', '', { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  const url = c.toDataURL(type, 0.9);
  return { type, url, w: c.width, h: c.height, bytes: new Uint8Array(await (await fetch(url)).arrayBuffer()) };
}
async function fileToPdf(file) {
  if (file.type.startsWith('image/')) return engine.imagesToPdf([await imageToBytes(file)]);
  const raw = new Uint8Array(await file.arrayBuffer());
  let password;
  for (;;) {
    try { return engine.normalize(raw, password); }
    catch (e) {
      if (e.code !== 'PASSWORD') throw e;
      password = prompt(`"${file.name}" is password protected. Enter the password:`);
      if (password === null) throw new Error('Cancelled');
    }
  }
}
async function combine(files) {
  let bytes = null;
  for (const f of files) {
    const next = await fileToPdf(f);
    bytes = bytes ? engine.appendPdf(bytes, next) : next;
  }
  return bytes;
}
async function openFiles(files) {
  files = [...files];
  if (!files.length) return;
  if (doc && dirty && !confirm('Open a new document? Changes you have not downloaded will be lost.')) return;
  try {
    toast('Opening…');
    const bytes = await combine(files);
    load(bytes, files[0].name.replace(/\.[^.]+$/, '') + '.pdf');
    toast('Tap "Edit text" to change existing words.');
  } catch (e) {
    console.error(e);
    toast('Could not open: ' + e.message);
  }
}
function load(bytes, fileName, pages) {
  finishEditing();
  name = fileName;
  sizes = engine.pageSizes(bytes);
  doc = { bytes, pages: pages || sizes.map(() => ({ objects: [] })) };
  undoStack = []; redoStack = []; selected = null; dirty = false;
  document.body.classList.add('has-doc');
  $('#title').textContent = name;
  const avail = $('#viewer').clientWidth - 40;
  zoom = Math.min(1.5, Math.max(0.3, avail / sizes[0].w));
  setTool('select');
  rebuild();
  autosave();
}

/* ---------- Page views ---------- */
const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const v = views[e.target.dataset.i];
    if (!v) continue;
    v.visible = e.isIntersecting;
    if (v.visible) renderImage(+e.target.dataset.i);
  }
}, { root: $('#viewer'), rootMargin: '600px' });

function rebuild() {
  sizes = engine.pageSizes(doc.bytes);
  const scroll = $('#viewer').scrollTop;
  observer.disconnect();
  views.forEach((v) => v.url && URL.revokeObjectURL(v.url));
  views.length = 0;
  $('#pages').replaceChildren();
  sizes.forEach((_, i) => {
    const root = el('div', 'page'), img = el('img', '', { alt: `Page ${i + 1}` }), layer = el('div', 'layer');
    root.dataset.i = i; layer.dataset.i = i;
    root.append(img, layer);
    $('#pages').append(root);
    views.push({ root, img, layer });
    layer.addEventListener('pointerdown', (e) => onPointerDown(e, i));
    observer.observe(root);
  });
  layout();
  drawAll();
  $('#viewer').scrollTop = scroll;
  if (!$('#sidebar').hidden) drawThumbs();
  updateButtons();
}
function layout() {
  $('#btn-fit').textContent = Math.round(zoom * 100) + '%';
  views.forEach((v, i) => {
    const { w, h } = sizes[i];
    Object.assign(v.root.style, { width: w * zoom + 'px', height: h * zoom + 'px' });
    Object.assign(v.layer.style, { width: w + 'px', height: h + 'px', transform: `scale(${zoom})` });
  });
}
/** Re-render a page bitmap only when what it shows has changed. */
function renderImage(i) {
  const v = views[i];
  const removals = doc.pages[i].objects.filter((o) => o.type === 'redact' || o.orig);
  const scale = Math.min(zoom * (devicePixelRatio || 1), 2400 / Math.max(sizes[i].w, sizes[i].h) * 1.5);
  const key = scale.toFixed(2) + JSON.stringify(removals.map((o) => o.orig?.rect || engine.objectRect(o)));
  if (v.key === key) return;
  v.key = key;
  try {
    const url = URL.createObjectURL(engine.renderPage(doc.bytes, i, scale, removals));
    if (v.url) URL.revokeObjectURL(v.url);
    v.url = v.img.src = url;
  } catch (e) {
    console.error(e);
    toast(`Page ${i + 1} could not be drawn`);
  }
}

/* ---------- Object layer ---------- */
function drawAll() { views.forEach((_, i) => drawPage(i)); updateProps(); }
function drawPage(i) {
  const v = views[i];
  v.layer.replaceChildren();
  v.layer.classList.toggle('drawing', !['select', 'edit'].includes(tool));
  if (tool === 'edit') drawLineHits(i);
  for (const o of doc.pages[i].objects) v.layer.append(objectElement(o));
  if (v.visible) renderImage(i);
}
function place(node, o) {
  Object.assign(node.style, { left: o.x + 'px', top: o.y + 'px', transform: `rotate(${o.angle || 0}deg)` });
  if (o.type !== 'text') Object.assign(node.style, { width: o.w + 'px', height: o.h + 'px' });
}
function textStyle(node, o) {
  Object.assign(node.style, {
    fontFamily: engine.FONT_FILES[o.font], fontSize: o.size + 'px', color: o.color,
    fontWeight: o.bold ? 'bold' : 'normal', fontStyle: o.italic ? 'italic' : 'normal',
  });
}
const svg = (tag, attrs) => {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};
function objectElement(o) {
  const n = el('div', `obj ${o.type}`);
  n.dataset.id = o.id;
  place(n, o);
  if (o.type === 'text') { textStyle(n, o); n.textContent = o.text; }
  else if (o.type === 'image') n.append(el('img', '', { src: o.src, alt: '' }));
  else if (o.type === 'whiteout') { n.style.background = o.color; if (tool === 'select') n.style.outline = '1px dashed #aab'; }
  else if (o.type === 'highlight') { n.style.background = o.color; n.style.opacity = 0.4; }
  else if (o.type === 'rect') Object.assign(n.style, { boxShadow: `0 0 0 ${o.width / 2}px ${o.color}, inset 0 0 0 ${o.width / 2}px ${o.color}` });
  else if (o.type === 'ellipse' || o.type === 'ink') {
    const s = svg('svg', { viewBox: `0 0 ${o.w || 1} ${o.h || 1}`, preserveAspectRatio: 'none' });
    const common = { fill: 'none', stroke: o.color, 'stroke-width': o.width, 'stroke-linecap': 'round' };
    if (o.type === 'ellipse') s.append(svg('ellipse', { cx: o.w / 2, cy: o.h / 2, rx: o.w / 2, ry: o.h / 2, ...common }));
    else for (const st of o.strokes) s.append(svg('polyline', { points: st.map((p) => p.join(',')).join(' '), ...common }));
    n.append(s);
  }
  if (o.id === selected) {
    n.classList.add('selected');
    if (o.type !== 'text') n.append(el('div', 'handle'));
  }
  return n;
}
function drawLineHits(i) {
  const v = views[i];
  if (!v.lines) v.lines = engine.textLines(doc.bytes, i);
  for (const line of v.lines) {
    // Skip lines that were already turned into editable objects.
    const cx = (line.bbox[0] + line.bbox[2]) / 2, cy = line.baseline - line.size * 0.3;
    if (doc.pages[i].objects.some((o) => o.orig && cx >= o.orig.rect[0] && cx <= o.orig.rect[2]
      && cy >= o.orig.rect[1] && cy <= o.orig.rect[3])) continue;
    const [x0, y0, x1, y1] = line.bbox;
    const hit = el('div', 'line-hit');
    Object.assign(hit.style, { left: x0 + 'px', top: y0 + 'px', width: x1 - x0 + 'px', height: y1 - y0 + 'px' });
    hit.addEventListener('click', () => editLine(i, line));
    v.layer.append(hit);
  }
}
function editLine(i, line) {
  finishEditing();
  const before = snapshot();
  const size = Math.round(line.size * 10) / 10;
  const o = {
    id: uid(), type: 'text', angle: 0, x: line.x, y: line.baseline - engine.ASCENT[line.font] * size,
    text: line.text.replace(/\s+$/, ''), size, font: line.font, bold: line.bold, italic: line.italic, color: line.color,
    w: line.bbox[2] - line.bbox[0], h: size * engine.LINE_HEIGHT,
    // A thin band through the middle of the line, so neighbouring lines survive.
    orig: { rect: [line.bbox[0] + 0.2, line.baseline - line.size * 0.4, line.bbox[2] - 0.2, line.baseline - line.size * 0.2] },
  };
  doc.pages[i].objects.push(o);
  selected = o.id;
  drawPage(i); updateProps();
  startEditing(o.id, before, { revertIfSame: o.text });
}

/* ---------- Text editing ---------- */
let editing = null;
function startEditing(id, before, { revertIfSame } = {}) {
  const node = document.querySelector(`.obj[data-id="${id}"]`);
  const { o } = find(id);
  node.classList.add('editing');
  try { node.contentEditable = 'plaintext-only'; } catch { node.contentEditable = 'true'; }
  editing = { id, node, before, revertIfSame, start: o.text };
  node.focus();
  const range = document.createRange();
  range.selectNodeContents(node);
  if (!revertIfSame) range.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  node.addEventListener('input', () => { o.text = readText(node); measure(o, node); });
  node.addEventListener('paste', (e) => {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  });
  node.addEventListener('blur', (e) => {
    // Keep editing while the user adjusts font, size or colour.
    if (!e.relatedTarget?.closest?.('#props')) finishEditing();
  });
}
const readText = (node) => node.innerText.replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\n$/, '');
function measure(o, node) {
  o.w = Math.max(node.offsetWidth, 4);
  o.h = Math.max(node.offsetHeight, o.size * engine.LINE_HEIGHT);
}
async function warnMissing(o) {
  const font = window.fontkit.create(await loadFont(engine.fontKey(o)));
  const missing = [...new Set(o.text.replace(/\s/g, ''))].filter((c) => !font.hasGlyphForCodePoint(c.codePointAt(0)));
  if (missing.length) toast(`This font can't show: ${missing.join(' ')} (saved as "?")`);
}
function finishEditing() {
  if (!editing) return;
  const { id, node, before, revertIfSame, start } = editing;
  editing = null;
  const hit = find(id);
  if (!hit) return;
  const { o, p } = hit;
  o.text = readText(node);
  measure(o, node);
  const objs = doc.pages[p].objects;
  const untouched = revertIfSame !== undefined && o.text === revertIfSame && !o.restyled;
  if (untouched || (!o.orig && !o.text.trim())) {
    objs.splice(objs.indexOf(o), 1);
    if (selected === id) selected = null;
  }
  // Record history only if something really changed.
  if (JSON.stringify(before.pages) !== JSON.stringify(doc.pages)) checkpoint(before);
  if (find(id)) warnMissing(o);
  drawPage(p); updateProps();
}

/* ---------- Pointer interaction ---------- */
function onPointerDown(e, i) {
  if (e.button > 0) return;
  const v = views[i];
  const at = (ev) => {
    const r = v.layer.getBoundingClientRect();
    return [(ev.clientX - r.left) / zoom, (ev.clientY - r.top) / zoom];
  };
  const [sx, sy] = at(e);
  const node = e.target.closest('.obj');
  if (editing) {
    if (node?.dataset.id === editing.id) return;
    finishEditing();
    if (tool === 'text') { e.preventDefault(); setTool('select'); return; }
  }

  if (tool === 'select' || tool === 'edit') {
    if (!node || !node.isConnected) {
      if (!e.target.closest('.line-hit') && selected) { selected = null; drawAll(); }
      return;
    }
    e.preventDefault();
    return moveOrResize(e, i, node.dataset.id, at, e.target.classList.contains('handle'));
  }

  e.preventDefault();
  if (tool === 'text') {
    const before = snapshot();
    const o = { id: uid(), type: 'text', angle: 0, x: sx, y: sy - style.size * 0.7, text: '', font: style.font,
      size: style.size, bold: style.bold, italic: style.italic, color: style.color, w: 4, h: style.size * engine.LINE_HEIGHT };
    doc.pages[i].objects.push(o);
    selected = o.id;
    drawPage(i); updateProps();
    startEditing(o.id, before);
    return;
  }
  if (tool === 'check' || tool === 'cross') {
    const s = 14;
    const strokes = tool === 'check' ? [[[1, 8], [5, 12], [13, 2]]] : [[[2, 2], [12, 12]], [[12, 2], [2, 12]]];
    add(i, { type: 'ink', x: sx - s / 2, y: sy - s / 2, w: s, h: s, strokes, color: style.color, width: 2 });
    return;
  }

  // Drag to create a shape or stroke.
  const points = [[sx, sy]];
  const temp = el('div', `obj ${tool}`);
  v.layer.append(temp);
  let line;
  if (tool === 'draw') {
    const s = svg('svg', { viewBox: `0 0 ${sizes[i].w} ${sizes[i].h}` });
    line = svg('polyline', { fill: 'none', stroke: style.color, 'stroke-width': style.width, 'stroke-linecap': 'round' });
    s.append(line); temp.append(s);
    Object.assign(temp.style, { left: 0, top: 0, width: sizes[i].w + 'px', height: sizes[i].h + 'px' });
  } else temp.style.border = '1px dashed #2f6fed';
  const rectOf = ([x, y]) => ({ x: Math.min(x, sx), y: Math.min(y, sy), w: Math.abs(x - sx), h: Math.abs(y - sy) });
  drag(e, (ev) => {
    const p = at(ev);
    points.push(p);
    if (tool === 'draw') line.setAttribute('points', points.map((q) => q.join(',')).join(' '));
    else {
      const r = rectOf(p);
      Object.assign(temp.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    }
  }, (ev, cancelled) => {
    temp.remove();
    if (cancelled) return;
    if (tool === 'draw') {
      if (points.length < 2) return;
      const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
      const x = Math.min(...xs), y = Math.min(...ys);
      add(i, { type: 'ink', x, y, w: Math.max(Math.max(...xs) - x, 1), h: Math.max(Math.max(...ys) - y, 1),
        strokes: [points.map((p) => [+(p[0] - x).toFixed(2), +(p[1] - y).toFixed(2)])], color: style.color, width: style.width }, false);
      return;
    }
    const r = rectOf(at(ev));
    if (r.w < 3 || r.h < 3) return;
    const colors = { highlight: style.highlight, whiteout: '#ffffff', redact: '#000000' };
    add(i, { type: tool, ...r, color: colors[tool] || style.color, width: style.width }, false);
    if (tool === 'redact') toast('Content under this box is permanently removed from the downloaded file.');
  });
}
function add(i, o, select = true) {
  checkpoint();
  Object.assign(o, { id: uid(), angle: o.angle || 0 });
  doc.pages[i].objects.push(o);
  if (select) { selected = o.id; setTool('select', true); } else drawPage(i);
  updateProps();
}
function drag(e, move, end) {
  const target = e.target, id = e.pointerId;
  const onMove = (ev) => ev.pointerId === id && move(ev);
  const onEnd = (ev) => {
    if (ev.pointerId !== id) return;
    removeEventListener('pointermove', onMove);
    removeEventListener('pointerup', onEnd);
    removeEventListener('pointercancel', onEnd);
    end(ev, ev.type === 'pointercancel');
  };
  target.setPointerCapture?.(id);
  addEventListener('pointermove', onMove);
  addEventListener('pointerup', onEnd);
  addEventListener('pointercancel', onEnd);
}
let lastTap = { id: null, t: 0 };
function moveOrResize(e, i, id, at, resizing) {
  const hit = find(id);
  if (!hit) return;
  const { o } = hit;
  const before = snapshot();
  const start = at(e), orig = clone(o);
  if (selected !== id) { selected = id; drawAll(); }
  const node = document.querySelector(`.obj[data-id="${id}"]`);
  let moved = false;
  drag(e, (ev) => {
    const p = at(ev), dx = p[0] - start[0], dy = p[1] - start[1];
    if (!moved && Math.hypot(dx, dy) * zoom < 4) return;
    moved = true;
    if (resizing) {
      // Express the drag in the object's own (rotated) axes.
      const a = (-(o.angle || 0) * Math.PI) / 180;
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
      o.w = Math.max(6, orig.w + lx);
      o.h = o.type === 'image' ? (o.w * orig.h) / orig.w : Math.max(6, orig.h + ly);
      if (o.strokes) o.strokes = orig.strokes.map((s) => s.map(([x, y]) => [(x * o.w) / orig.w, (y * o.h) / orig.h]));
      const fresh = objectElement(o);
      node.replaceChildren(...fresh.childNodes);
    } else { o.x = orig.x + dx; o.y = orig.y + dy; }
    place(node, o);
  }, () => {
    if (moved) { checkpoint(before); return; }
    if (o.type !== 'text') return;
    // Second tap on a text box edits it.
    if (lastTap.id === id && Date.now() - lastTap.t < 600) startEditing(id, snapshot());
    lastTap = { id, t: Date.now() };
  });
}

/* ---------- Toolbar and properties ---------- */
const hints = {
  select: 'Drag to move. Tap a text box twice to type.', edit: 'Tap any highlighted line to change it.',
  text: 'Tap the page where the text should go.', draw: 'Draw with mouse, finger or pen.',
  redact: 'Drag over content to remove it permanently.', whiteout: 'Covers only. Use Redact for secrets.',
  highlight: 'Drag across text.', rect: 'Drag to draw a box.', ellipse: 'Drag to draw a circle.',
  check: 'Tap to stamp a check mark.', cross: 'Tap to stamp a cross.',
};
function setTool(next, keepSelection) {
  if (next === 'sign') return openSignature();
  if (next === 'image') return $('#f-image').click();
  finishEditing();
  tool = next;
  if (!keepSelection) selected = null;
  document.querySelectorAll('#tools button').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  if (doc && views.length) drawAll();
  if (tool === 'edit' && doc && !views.some((v, i) => (v.lines ||= engine.textLines(doc.bytes, i)).length))
    toast('No editable text found. This may be a scanned document.');
}
function updateButtons() {
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
}
function updateProps() {
  const o = selected && doc ? find(selected)?.o : null;
  const kind = o ? o.type : tool;
  const isText = kind === 'text';
  $('.p-text').hidden = !isText;
  $('.p-line').hidden = !['ink', 'rect', 'ellipse', 'draw'].includes(kind);
  $('#p-color').hidden = ['image', 'redact', 'edit', 'sign', 'select'].includes(kind);
  document.querySelectorAll('.p-sel').forEach((b) => (b.hidden = !o));
  $('#hint').textContent = o ? '' : hints[tool] || '';
  const s = o || style;
  if (isText) {
    $('#p-font').value = s.font;
    $('#p-size').value = s.size;
    $('#p-bold').classList.toggle('on', s.bold);
    $('#p-italic').classList.toggle('on', s.italic);
  }
  $('#p-color').value = o ? o.color || '#000000' : tool === 'highlight' ? style.highlight : tool === 'whiteout' ? '#ffffff' : style.color;
  if (s.width) $('#p-width').value = s.width;
}
function setProp(key, value) {
  const hit = selected && find(selected);
  if (!hit) {
    if (key === 'color' && tool === 'highlight') style.highlight = value;
    else if (key !== 'color' || tool !== 'whiteout') style[key] = value;
    return updateProps();
  }
  const { o, p } = hit;
  if (!editing) checkpoint();
  o[key] = value;
  if (o.orig) o.restyled = true;
  if (o.type === 'text') {
    const node = editing?.id === o.id ? editing.node : document.querySelector(`.obj[data-id="${o.id}"]`);
    textStyle(node, o);
    document.fonts.load(`${node.style.fontStyle} ${node.style.fontWeight} 12px ${node.style.fontFamily}`)
      .then(() => node.isConnected && measure(o, node));
    measure(o, node);
    changed();
  } else drawPage(p);
  updateProps();
}
function removeSelected() {
  const hit = selected && find(selected);
  if (!hit) return;
  finishEditing();
  if (!find(selected)) return;
  checkpoint();
  const { o, p } = hit;
  // Deleting edited original text keeps it removed: empty the object instead.
  if (o.orig && o.text) o.text = '';
  else doc.pages[p].objects.splice(doc.pages[p].objects.findIndex((x) => x.id === o.id), 1);
  selected = null;
  drawAll();
}
function duplicateSelected() {
  const hit = selected && find(selected);
  if (!hit) return;
  finishEditing();
  const copy = clone(hit.o);
  delete copy.orig;
  copy.x += 12; copy.y += 12;
  add(hit.p, copy);
}

/* ---------- Images and signatures ---------- */
function currentPage() {
  const mid = $('#viewer').getBoundingClientRect().top + $('#viewer').clientHeight / 2;
  const i = views.findIndex((v) => v.root.getBoundingClientRect().bottom >= mid);
  return i < 0 ? views.length - 1 : i;
}
function placeImage(src, w, h, maxW) {
  const i = currentPage();
  const k = Math.min(1, maxW / w, (sizes[i].h * 0.6) / h);
  // Centre it in the visible part of the page.
  const page = views[i].root.getBoundingClientRect(), view = $('#viewer').getBoundingClientRect();
  const cy = ((Math.max(page.top, view.top) + Math.min(page.bottom, view.bottom)) / 2 - page.top) / zoom;
  add(i, { type: 'image', src, x: (sizes[i].w - w * k) / 2, y: Math.max(0, cy - (h * k) / 2), w: w * k, h: h * k });
  toast('Drag to position. Use the blue dot to resize.');
}

const pad = $('#sign-pad'), pen = pad.getContext('2d');
let inked = false;
function clearPad() { pen.clearRect(0, 0, pad.width, pad.height); inked = false; }
function openSignature() {
  clearPad();
  $('#sign-type').value = '';
  let saved = null;
  try { saved = localStorage.getItem('signature'); } catch {}
  $('#sign-remember').checked = !!saved;
  if (saved) drawOnPad(saved);
  $('#sign-dialog').showModal();
}
function drawOnPad(src, removeWhite) {
  const img = new Image();
  img.onload = () => {
    clearPad();
    const k = Math.min(pad.width / img.width, pad.height / img.height);
    pen.drawImage(img, (pad.width - img.width * k) / 2, (pad.height - img.height * k) / 2, img.width * k, img.height * k);
    if (removeWhite) {
      const d = pen.getImageData(0, 0, pad.width, pad.height);
      for (let p = 0; p < d.data.length; p += 4) {
        const light = (d.data[p] + d.data[p + 1] + d.data[p + 2]) / 3;
        if (light > 150) d.data[p + 3] = light > 190 ? 0 : d.data[p + 3] * ((190 - light) / 40);
      }
      pen.putImageData(d, 0, 0);
    }
    inked = true;
  };
  img.src = src;
}
function trimmedSignature() {
  const { data } = pen.getImageData(0, 0, pad.width, pad.height);
  let x0 = pad.width, y0 = pad.height, x1 = 0, y1 = 0;
  for (let y = 0; y < pad.height; y++) for (let x = 0; x < pad.width; x++) {
    if (data[(y * pad.width + x) * 4 + 3] > 10) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
  }
  if (x1 <= x0 || y1 <= y0) return null;
  const c = el('canvas', '', { width: x1 - x0 + 1, height: y1 - y0 + 1 });
  c.getContext('2d').drawImage(pad, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
  return { src: c.toDataURL('image/png'), w: c.width, h: c.height };
}
pad.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const at = (ev) => {
    const r = pad.getBoundingClientRect();
    return [((ev.clientX - r.left) * pad.width) / r.width, ((ev.clientY - r.top) * pad.height) / r.height];
  };
  Object.assign(pen, { strokeStyle: '#10236b', lineWidth: 5, lineCap: 'round', lineJoin: 'round' });
  let last = at(e);
  drag(e, (ev) => {
    const p = at(ev);
    pen.beginPath(); pen.moveTo(...last); pen.lineTo(...p); pen.stroke();
    last = p; inked = true;
  }, () => {});
});
$('#sign-type').addEventListener('input', async (e) => {
  await document.fonts.load('italic 110px LiberationSerif');
  clearPad();
  Object.assign(pen, { fillStyle: '#10236b', font: 'italic 110px LiberationSerif', textAlign: 'center', textBaseline: 'middle' });
  pen.fillText(e.target.value, pad.width / 2, pad.height / 2, pad.width - 20);
  inked = !!e.target.value;
});
$('#sign-clear').onclick = () => { clearPad(); $('#sign-type').value = ''; };
$('#sign-cancel').onclick = () => $('#sign-dialog').close();
$('#sign-upload').onclick = () => $('#f-sign').click();
$('#sign-ok').onclick = () => {
  const sig = inked && trimmedSignature();
  if (!sig) return toast('Draw, type or upload a signature first.');
  try {
    if ($('#sign-remember').checked) localStorage.setItem('signature', sig.src);
    else localStorage.removeItem('signature');
  } catch {}
  $('#sign-dialog').close();
  placeImage(sig.src, sig.w, sig.h, 180);
};

/* ---------- Pages panel ---------- */
function drawThumbs() {
  const box = $('#thumbs');
  box.replaceChildren();
  sizes.forEach((s, i) => {
    const t = el('div', 'thumb');
    const img = el('img', '', { alt: `Page ${i + 1}` });
    const url = URL.createObjectURL(engine.renderPage(doc.bytes, i, 160 / Math.max(s.w, s.h), doc.pages[i].objects.filter((o) => o.orig || o.type === 'redact')));
    img.onload = () => URL.revokeObjectURL(url);
    img.src = url;
    // Show added text and markup on the thumbnail by scaling a copy of the page layer.
    const frame = el('div', 'frame');
    const k = 160 / Math.max(s.w, s.h);
    Object.assign(frame.style, { width: s.w * k + 'px', height: s.h * k + 'px' });
    const overlay = views[i].layer.cloneNode(true);
    overlay.querySelectorAll('.line-hit, .handle').forEach((n) => n.remove());
    overlay.querySelectorAll('.obj').forEach((n) => n.classList.remove('selected', 'editing'));
    overlay.className = 'layer';
    overlay.style.transform = `scale(${k})`;
    frame.append(img, overlay);
    frame.onclick = () => views[i].root.scrollIntoView({ behavior: 'smooth' });
    const row = el('div', 'row');
    const b = (label, title, fn, off) => {
      const button = el('button', 'icon', { title, ariaLabel: title, onclick: fn, disabled: !!off });
      button.append(icon(label));
      row.append(button);
    };
    b('up', 'Move up', () => pageOp(() => engine.movePage(doc.bytes, i, i - 1), (p) => p.splice(i - 1, 0, ...p.splice(i, 1))), i === 0);
    b('down', 'Move down', () => pageOp(() => engine.movePage(doc.bytes, i, i + 1), (p) => p.splice(i + 1, 0, ...p.splice(i, 1))), i === sizes.length - 1);
    b('rotate', 'Rotate', () => rotate(i));
    b('extract', 'Save this page only', () => download(i));
    b('trash', 'Delete page', () => pageOp(() => engine.deletePage(doc.bytes, i), (p) => p.splice(i, 1)), sizes.length === 1);
    t.append(frame, el('div', '', { textContent: i + 1 }), row);
    box.append(t);
  });
}
function pageOp(makeBytes, updatePages) {
  finishEditing();
  try {
    const before = snapshot();
    const bytes = makeBytes();
    updatePages(doc.pages);
    doc.bytes = bytes;
    selected = null;
    checkpoint(before);
    rebuild();
  } catch (e) { console.error(e); toast('That page change failed: ' + e.message); }
}
function rotate(i) {
  const H = sizes[i].h;
  pageOp(() => engine.rotatePage(doc.bytes, i), (pages) => {
    // Objects turn with the page.
    for (const o of pages[i].objects) {
      [o.x, o.y] = [H - o.y, o.x];
      o.angle = ((o.angle || 0) + 90) % 360;
      if (o.orig) {
        const [x0, y0, x1, y1] = o.orig.rect;
        o.orig.rect = [H - y1, x0, H - y0, x1];
      }
    }
  });
}
$('#btn-blank').onclick = () => {
  const i = currentPage();
  pageOp(() => engine.insertBlank(doc.bytes, i, sizes[i].w, sizes[i].h), (p) => p.splice(i + 1, 0, { objects: [] }));
};
async function mergeFiles(files) {
  if (!files.length) return;
  try {
    const extra = await combine(files);
    const n = engine.pageSizes(extra).length;
    pageOp(() => engine.appendPdf(doc.bytes, extra), (p) => { for (let k = 0; k < n; k++) p.push({ objects: [] }); });
    toast(`Added ${n} page${n > 1 ? 's' : ''} at the end.`);
  } catch (e) { toast('Could not add: ' + e.message); }
}

/* ---------- Saving ---------- */
async function build(only = null) {
  finishEditing();
  return engine.exportPdf(doc.bytes, doc.pages, loadFont, only);
}
async function download(only = null) {
  try {
    toast('Preparing PDF…');
    const out = await build(only);
    const file = name.replace(/\.pdf$/i, '') + (only === null ? '-edited' : `-page${only + 1}`) + '.pdf';
    const url = URL.createObjectURL(new Blob([out], { type: 'application/pdf' }));
    el('a', '', { href: url, download: file }).click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (only === null) dirty = false;
    toast('Saved ' + file);
  } catch (e) { console.error(e); toast('Could not save: ' + e.message); }
}
async function share() {
  try {
    const file = new File([await build()], name.replace(/\.pdf$/i, '') + '-edited.pdf', { type: 'application/pdf' });
    await navigator.share({ files: [file] });
  } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed. Use Download instead.'); }
}

/* ---------- Wiring ---------- */
$('#btn-open').onclick = $('#w-open').onclick = () => $('#f-open').click();
$('#w-new').onclick = async () => load(engine.normalize(await engine.blankPdf()), 'untitled.pdf');
for (const [id, fn] of [['#f-open', openFiles], ['#f-merge', mergeFiles]]) {
  $(id).onchange = async (e) => { await fn([...e.target.files]); e.target.value = ''; };
}
$('#f-image').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const img = await imageToBytes(f);
    placeImage(img.url, img.w, img.h, 300);
  } catch { toast('Could not read that image.'); }
};
$('#f-sign').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const r = new FileReader();
  r.onload = () => drawOnPad(r.result, $('#sign-nobg').checked);
  r.readAsDataURL(f);
};
$('#btn-merge').onclick = () => $('#f-merge').click();
$('#btn-pages').onclick = () => { $('#sidebar').hidden = !$('#sidebar').hidden; if (!$('#sidebar').hidden) drawThumbs(); };
$('#btn-undo').onclick = () => step(undoStack, redoStack);
$('#btn-redo').onclick = () => step(redoStack, undoStack);
const setZoom = (z) => { zoom = Math.min(4, Math.max(0.25, z)); layout(); views.forEach((v, i) => v.visible && renderImage(i)); };
$('#btn-zoom-in').onclick = () => setZoom(zoom * 1.25);
$('#btn-zoom-out').onclick = () => setZoom(zoom / 1.25);
$('#btn-fit').onclick = () => setZoom(($('#viewer').clientWidth - 40) / sizes[currentPage()].w);
$('#btn-save').onclick = () => download();
$('#btn-share').onclick = share;
$('#btn-share').hidden = !navigator.canShare?.({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] });
document.querySelectorAll('#tools button').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
// Toolbar buttons must not steal focus from a text box being typed in.
$('#props').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
$('#p-font').onchange = (e) => setProp('font', e.target.value);
$('#p-size').onchange = (e) => setProp('size', Math.min(200, Math.max(4, +e.target.value || 14)));
$('#p-color').onchange = (e) => setProp('color', e.target.value);
$('#p-width').onchange = (e) => setProp('width', +e.target.value);
$('#p-bold').onclick = () => setProp('bold', !(find(selected)?.o ?? style).bold);
$('#p-italic').onclick = () => setProp('italic', !(find(selected)?.o ?? style).italic);
for (const id of ['#p-font', '#p-size', '#p-color']) {
  $(id).addEventListener('blur', (e) => { if (editing && !e.relatedTarget?.closest?.('#props')) editing.node.focus(); });
}
$('#p-del').onclick = removeSelected;
$('#p-dup').onclick = duplicateSelected;

addEventListener('keydown', (e) => {
  if ($('#sign-dialog').open) return;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 'o') { e.preventDefault(); $('#f-open').click(); return; }
  if (!doc) return;
  if (mod && k === 's') { e.preventDefault(); download(); return; }
  if (e.key === 'Escape') { if (editing) finishEditing(); else setTool('select'); return; }
  if (editing || e.target.matches('input, select')) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? step(redoStack, undoStack) : step(undoStack, redoStack); }
  else if (mod && k === 'y') { e.preventDefault(); step(redoStack, undoStack); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); }
  else if (selected && e.key.startsWith('Arrow')) {
    e.preventDefault();
    const { o, p } = find(selected), d = e.shiftKey ? 10 : 1;
    checkpoint();
    o.x += e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
    o.y += e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
    drawPage(p);
  }
});
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); openFiles(e.dataTransfer.files); });
addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });

/* ---------- PWA ---------- */
let installEvent;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('#btn-install').hidden = false; });
$('#btn-install').onclick = async () => { await installEvent.prompt(); $('#btn-install').hidden = true; };
addEventListener('appinstalled', () => ($('#btn-install').hidden = true));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.warn);
// "Open with" from the operating system (installed desktop app).
window.launchQueue?.setConsumer(async ({ files }) => {
  if (files?.length) openFiles(await Promise.all(files.map((h) => h.getFile())));
});

(async function start() {
  // A file shared to the app (Android) is parked in a cache by the service worker.
  if (new URLSearchParams(location.search).has('shared') && window.caches) {
    const cache = await caches.open('paperkit-share');
    const res = await cache.match('shared-file');
    history.replaceState(null, '', location.pathname);
    if (res) {
      await cache.delete('shared-file');
      const fileName = decodeURIComponent(res.headers.get('x-name') || 'shared.pdf');
      return openFiles([new File([await res.blob()], fileName, { type: res.headers.get('content-type') })]);
    }
  }
  const last = await store().catch(() => null);
  if (last) {
    $('#w-resume').hidden = false;
    $('#w-resume').onclick = () => load(last.bytes, last.name, last.pages);
  }
})();
