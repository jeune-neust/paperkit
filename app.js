import * as engine from './engine.js';
import * as library from './library.js';
import { $, el, svg, icon, button, toast, popover, closePopover, popoverOpen, menu, confirmBox, promptBox } from './ui.js';

const clone = (v) => structuredClone(v);
const uid = () => Math.random().toString(36).slice(2, 10);
const phone = () => matchMedia('(max-width: 700px)').matches;

// doc is immutable per step: {bytes, pages: [{objects, fields}]}
let doc = null, sizes = [], name = 'document.pdf', docId = null;
let undoStack = [], redoStack = [];
let tool = 'select', selected = null, zoom = 1;
const style = { font: 'sans', size: 14, bold: false, italic: false, color: '#111318', width: 2, highlight: '#ffe14d', align: 'left' };
const views = []; // per page: {root, img, layer, visible, key, lines, info}
const blankPage = () => ({ objects: [], fields: {} });
const info = (i) => (views[i].info ||= engine.analyzePage(doc.bytes, i));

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
  for (let p = 0; p < (doc?.pages.length || 0); p++) {
    const o = doc.pages[p].objects.find((x) => x.id === id);
    if (o) return { o, p };
  }
  return null;
};
const nodeOf = (id) => document.querySelector(`#pages .obj[data-id="${id}"]`);

/* ---------- History ---------- */
const snapshot = () => ({ bytes: doc.bytes, pages: clone(doc.pages) });
/** Call before a change. */
function checkpoint(snap = snapshot()) {
  undoStack.push(snap);
  if (undoStack.length > 40) undoStack.shift();
  redoStack = [];
  changed();
}
function changed() {
  updateButtons();
  autosave();
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => doc && !$('#drawer').hidden && drawThumbs(), 250);
}
let thumbTimer;
function step(from, to) {
  finishEditing();
  document.activeElement?.blur();
  if (!from.length) return;
  to.push(snapshot());
  const structural = from.at(-1).bytes !== doc.bytes;
  doc = from.pop();
  selected = null;
  structural ? rebuild() : drawAll();
  changed();
}

/* ---------- Saved documents ---------- */
let saveTimer = null;
const saveState = (text) => ($('#save-state').textContent = text);
function autosave() {
  saveState('Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 700);
}
async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!doc) return;
  const current = { bytes: doc.bytes, pages: doc.pages };
  const id = docId, fileName = name;
  try {
    const s = sizes[0];
    const thumb = engine.renderPage(current.bytes, 0, 420 / Math.max(s.w, s.h),
      current.pages[0].objects.filter((o) => o.orig || o.type === 'redact'), current.pages[0].fields);
    await library.save({ id, name: fileName, updated: Date.now(), size: current.bytes.length, pageCount: current.pages.length, thumb }, current);
    saveState('Saved in this browser');
  } catch (e) {
    console.error(e);
    saveState('Not saved: storage is full or blocked');
  }
}
addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveNow(); });

const formatSize = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);
function formatDate(t) {
  const d = new Date(t), today = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return `Today, ${time}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}
let thumbUrls = [];
async function drawLibrary() {
  const docs = await library.list().catch(() => []);
  const query = $('#search').value.trim().toLowerCase();
  const shown = docs.filter((d) => d.name.toLowerCase().includes(query));
  thumbUrls.forEach(URL.revokeObjectURL);
  thumbUrls = [];
  $('#library').hidden = !docs.length;
  $('#no-docs').hidden = !!docs.length;
  $('#no-match').hidden = !docs.length || !!shown.length;
  $('#count').textContent = `${docs.length} saved, ${formatSize(docs.reduce((n, d) => n + d.size, 0))}`;
  $('#grid').replaceChildren(...shown.map((d) => {
    const url = URL.createObjectURL(d.thumb);
    thumbUrls.push(url);
    return el('article', 'card', {},
      el('button', 'preview', { type: 'button', ariaLabel: `Open ${d.name}`, onclick: () => openSaved(d) }, el('img', '', { src: url, alt: '' })),
      el('div', 'meta', {},
        el('div', 'names', {},
          el('strong', '', { textContent: d.name, title: d.name }),
          el('small', '', { textContent: `${d.pageCount} ${d.pageCount > 1 ? 'pages' : 'page'}, ${formatSize(d.size)}` }),
          el('small', '', { textContent: formatDate(d.updated) })),
        el('div', 'card-actions', {},
          button({ iconName: 'rename', title: `Rename ${d.name}`, cls: 'icon', onClick: () => renameSaved(d) }),
          button({ iconName: 'trash', title: `Delete ${d.name}`, cls: 'icon danger', onClick: () => deleteSaved(d) }))));
  }));
}
async function openSaved(meta) {
  const data = await library.load(meta.id);
  if (!data) return toast('That document is no longer saved.');
  data.pages.forEach((p) => (p.fields ||= {}));
  docId = meta.id;
  show(data.bytes, meta.name, data.pages);
}
async function renameSaved(d) {
  const next = (await promptBox({ title: 'Rename document', input: d.name, confirmLabel: 'Rename' }))?.trim();
  if (!next) return;
  await library.rename(d.id, next);
  drawLibrary();
}
async function deleteSaved(d) {
  if (!await confirmBox({ title: 'Delete this document?', message: `"${d.name}" will be removed from this browser. Downloaded copies are not affected.`, confirmLabel: 'Delete', danger: true })) return;
  await library.remove(d.id);
  drawLibrary();
  toast('Deleted');
}
async function goHome() {
  finishEditing();
  closePopover();
  if (saveTimer) await saveNow();
  doc = null; selected = null;
  observer.disconnect();
  $('#pages').replaceChildren();
  views.forEach((v) => v.url && URL.revokeObjectURL(v.url));
  views.length = 0;
  $('#drawer').hidden = true;
  $('#ctx').hidden = true;
  document.body.classList.remove('has-doc');
  drawLibrary();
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
      password = await promptBox({ title: 'Password needed', message: `"${file.name}" is protected.`, password: true, confirmLabel: 'Open' });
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
  if (saveTimer) await saveNow();
  try {
    toast('Opening…');
    const bytes = await combine(files);
    newDocument(bytes, files[0].name.replace(/\.[^.]+$/, '') + '.pdf');
    navigator.storage?.persist?.();
  } catch (e) {
    console.error(e);
    toast('Could not open: ' + e.message);
  }
}
function newDocument(bytes, fileName) {
  docId = uid() + uid();
  show(bytes, fileName);
  autosave();
}
function show(bytes, fileName, pages) {
  finishEditing();
  name = fileName;
  sizes = engine.pageSizes(bytes);
  doc = { bytes, pages: pages || sizes.map(blankPage) };
  undoStack = []; redoStack = []; selected = null; tool = 'select';
  document.body.classList.add('has-doc');
  $('#doc-name').textContent = name;
  saveState('Saved in this browser');
  const avail = $('#viewer').clientWidth - (phone() ? 16 : 120);
  zoom = Math.min(1.4, Math.max(0.3, avail / sizes[0].w));
  rebuild();
  $('#viewer').scrollTo(0, 0);
  let fields = 0, blanks = 0;
  for (let i = 0; i < Math.min(views.length, 10); i++) { fields += info(i).fields.length; blanks += info(i).blanks.length; }
  setTool(fields ? 'fill' : 'select');
  if (fields) toast(`${fields} form fields found. Tap one to type.`);
  else if (blanks) toast(`${blanks} blanks found. Choose Fill to type in them.`);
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
    const root = el('div', 'page'), img = el('img', '', { alt: `Page ${i + 1}`, draggable: false }), layer = el('div', 'layer');
    root.dataset.i = i; layer.dataset.i = i;
    root.append(img, layer);
    $('#pages').append(root);
    views.push({ root, img, layer });
    layer.addEventListener('pointerdown', (e) => onPointerDown(e, i));
    layer.addEventListener('dblclick', (e) => onDoubleClick(e, i));
    observer.observe(root);
  });
  layout();
  drawAll();
  $('#viewer').scrollTop = scroll;
  if (!$('#drawer').hidden) drawThumbs();
  updateButtons();
}
function layout() {
  $('#btn-fit').textContent = Math.round(zoom * 100) + '%';
  views.forEach((v, i) => {
    const { w, h } = sizes[i];
    Object.assign(v.root.style, { width: w * zoom + 'px', height: h * zoom + 'px' });
    Object.assign(v.layer.style, { width: w + 'px', height: h + 'px', transform: `scale(${zoom})` });
  });
  positionCtx();
}
/** Re-render a page bitmap only when what it shows has changed. */
function renderImage(i) {
  const v = views[i];
  const removals = doc.pages[i].objects.filter((o) => o.type === 'redact' || o.orig);
  const scale = Math.min(zoom * (devicePixelRatio || 1), 3600 / Math.max(sizes[i].w, sizes[i].h));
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
  v.layer.classList.toggle('drawing', !['select', 'edit', 'fill'].includes(tool));
  v.layer.classList.toggle('filling', tool === 'fill');
  if (tool === 'edit') drawLineHits(i);
  if (tool === 'fill') drawBlanks(i);
  drawFields(i);
  for (const o of doc.pages[i].objects) v.layer.append(objectElement(o));
  if (v.visible) renderImage(i);
}
const rectStyle = (node, [x0, y0, x1, y1]) =>
  Object.assign(node.style, { left: x0 + 'px', top: y0 + 'px', width: x1 - x0 + 'px', height: y1 - y0 + 'px' });

/* ---------- Form fields ---------- */
function drawFields(i) {
  const v = views[i];
  for (const f of info(i).fields) {
    if (f.readOnly) continue;
    const values = doc.pages[i].fields;
    const value = f.k in values ? values[f.k] : f.value;
    const h = f.rect[3] - f.rect[1];
    let n;
    if (f.type === 'checkbox' || f.type === 'radio') {
      n = el('button', `ff toggle ${f.type}`, { type: 'button', ariaLabel: f.label });
      n.setAttribute('role', f.type);
      n.setAttribute('aria-checked', String(!!value));
      if (value && f.type === 'checkbox') n.append(icon('check'));
      n.onclick = () => setField(i, f, f.type === 'radio' ? true : !value);
    } else if (f.type === 'choice') {
      n = el('button', 'ff choice', { type: 'button', ariaLabel: f.label }, el('span', '', { textContent: value }), icon('chevron'));
      n.style.fontSize = Math.min(13, h * 0.65) + 'px';
      n.onclick = () => menu(n, f.options.map((o) => ({ label: o, on: o === value, run: () => setField(i, f, o) })));
    } else {
      n = el(f.multiline ? 'textarea' : 'input', 'ff', { value, ariaLabel: f.label, spellcheck: false });
      n.setAttribute('autocomplete', 'off');
      if (f.maxLen) n.maxLength = f.maxLen;
      n.style.fontSize = (f.multiline ? 11 : Math.min(14, h * 0.65)) + 'px';
      let before;
      n.onfocus = () => { before = snapshot(); selected = null; updateProps(); };
      n.oninput = () => { values[f.k] = n.value; autosave(); };
      n.onchange = () => { if (before) checkpoint(before); before = snapshot(); };
    }
    n.dataset.field = f.name;
    rectStyle(n, f.rect);
    v.layer.append(n);
  }
}
function setField(i, f, value) {
  checkpoint();
  const values = doc.pages[i].fields;
  // Radio buttons that share a name are one choice.
  if (f.type === 'radio') info(i).fields.filter((o) => o.name === f.name).forEach((o) => (values[o.k] = false));
  values[f.k] = value;
  drawPage(i);
}
/** Blanks detected on flat forms. */
function drawBlanks(i) {
  for (const b of info(i).blanks) {
    const [x0, y0, x1, y1] = b.rect;
    const taken = doc.pages[i].objects.some((o) => {
      const r = engine.objectRect(o), cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
      return o.type !== 'redact' && cx >= x0 - 2 && cx <= x1 + 2 && cy >= y0 - 2 && cy <= y1 + 2;
    });
    if (taken) continue;
    const n = el('button', `blank ${b.type}`, { type: 'button', ariaLabel: b.type === 'check' ? 'Checkbox' : 'Blank' });
    rectStyle(n, b.rect);
    n.onclick = () => {
      if (b.type === 'check') {
        const s = Math.min(x1 - x0, y1 - y0, 16);
        add(i, { type: 'ink', x: (x0 + x1 - s) / 2, y: (y0 + y1 - s) / 2, w: s, h: s, color: style.color, width: Math.max(1.2, s / 8),
          strokes: [[[s * 0.12, s * 0.55], [s * 0.4, s * 0.82], [s * 0.9, s * 0.18]]] }, false);
        drawPage(i);
      } else {
        const line = b.type === 'line';
        createText(i, { x: x0 + 2, y: y0, w: x1 - x0 - 4, h: y1 - y0, fixed: true, valign: line ? 'bottom' : 'middle',
          align: line ? 'left' : 'center', size: Math.min(style.size, Math.max(7, Math.round((y1 - y0) * 0.72))) });
      }
    };
    views[i].layer.append(n);
  }
}

/* ---------- Objects ---------- */
function place(node, o) {
  Object.assign(node.style, { left: o.x + 'px', top: o.y + 'px', transform: `rotate(${o.angle || 0}deg)` });
  if (o.type !== 'text' || o.fixed) Object.assign(node.style, { width: o.w + 'px', height: o.h + 'px' });
}
function textStyle(node, o) {
  Object.assign(node.style, {
    fontFamily: engine.FONT_FILES[o.font], fontSize: o.size + 'px', color: o.color, textAlign: o.align || 'left',
    fontWeight: o.bold ? 'bold' : 'normal', fontStyle: o.italic ? 'italic' : 'normal',
  });
  node.classList.toggle('fixed', !!o.fixed);
  node.classList.toggle('bottom', o.valign === 'bottom');
  if (!o.fixed) node.style.width = node.style.height = '';
}
function objectElement(o) {
  const n = el('div', `obj ${o.type}`);
  n.dataset.id = o.id;
  place(n, o);
  if (o.type === 'text') { textStyle(n, o); n.append(el('div', 'txt', { textContent: o.text })); }
  else if (o.type === 'image') n.append(el('img', '', { src: o.src, alt: '', draggable: false }));
  else if (o.type === 'whiteout') n.style.background = o.color;
  else if (o.type === 'highlight') { n.style.background = o.color; n.style.opacity = 0.4; }
  else if (o.type === 'rect') n.style.boxShadow = `0 0 0 ${o.width / 2}px ${o.color}, inset 0 0 0 ${o.width / 2}px ${o.color}`;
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
  v.lines ||= engine.textLines(doc.bytes, i);
  for (const line of v.lines) {
    // Skip lines that were already turned into editable objects.
    const cx = (line.bbox[0] + line.bbox[2]) / 2, cy = line.baseline - line.size * 0.3;
    if (doc.pages[i].objects.some((o) => o.orig && cx >= o.orig.rect[0] && cx <= o.orig.rect[2]
      && cy >= o.orig.rect[1] && cy <= o.orig.rect[3])) continue;
    const hit = el('div', 'line-hit');
    rectStyle(hit, line.bbox);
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
    align: 'left', w: line.bbox[2] - line.bbox[0], h: size * engine.LINE_HEIGHT,
    // A thin band through the middle of the line, so neighbouring lines survive.
    orig: { rect: [line.bbox[0] + 0.2, line.baseline - line.size * 0.4, line.bbox[2] - 0.2, line.baseline - line.size * 0.2] },
  };
  doc.pages[i].objects.push(o);
  selected = o.id;
  drawPage(i); updateProps();
  startEditing(o.id, before, { revertIfSame: o.text });
}

/* ---------- Shapes and centering ---------- */
/** The smallest shape (drawn by you or already in the PDF) around a point. */
function shapeAt(i, x, y) {
  const own = doc.pages[i].objects.filter((o) => o.type === 'rect' || o.type === 'ellipse')
    .map((o) => ({ rect: engine.objectRect(o), id: o.id }));
  const printed = info(i).shapes.map((rect) => ({ rect }));
  const area = ({ rect: r }) => (r[2] - r[0]) * (r[3] - r[1]);
  return [...own, ...printed]
    .filter(({ rect: r }) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3])
    .filter((s) => area(s) < sizes[i].w * sizes[i].h * 0.5)
    .sort((a, b) => area(a) - area(b))[0];
}
const intoShape = ({ rect: [x0, y0, x1, y1], id }) =>
  ({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, angle: 0, fixed: true, valign: 'middle', align: 'center', parent: id });
function centerInShape() {
  const hit = selected && find(selected);
  if (!hit) return;
  finishEditing();
  const { o, p } = find(selected) || {};
  if (!o) return;
  const r = engine.objectRect(o);
  const shape = shapeAt(p, (r[0] + r[2]) / 2, (r[1] + r[3]) / 2);
  if (!shape) return toast('Move the text onto a box, circle or table cell first.');
  checkpoint();
  Object.assign(o, intoShape(shape));
  drawAll();
}
function createText(i, props) {
  finishEditing();
  const before = snapshot();
  const size = props.size || style.size;
  const o = { id: uid(), type: 'text', angle: 0, text: '', font: style.font, size, bold: style.bold, italic: style.italic,
    color: style.color, align: style.align, w: 4, h: size * engine.LINE_HEIGHT, ...props };
  doc.pages[i].objects.push(o);
  selected = o.id;
  drawPage(i); updateProps();
  startEditing(o.id, before);
}
const pointOn = (i, e) => {
  const r = views[i].layer.getBoundingClientRect();
  return [(e.clientX - r.left) / zoom, (e.clientY - r.top) / zoom];
};
function onDoubleClick(e, i) {
  if (tool !== 'select' || editing) return;
  const node = e.target.closest('.obj');
  const o = node && find(node.dataset.id)?.o;
  if (o?.type === 'text') return startEditing(o.id, snapshot());
  if (o && o.type !== 'rect' && o.type !== 'ellipse') return;
  const [x, y] = pointOn(i, e);
  const shape = o ? { rect: engine.objectRect(o), id: o.id } : shapeAt(i, x, y);
  if (shape) createText(i, intoShape(shape));
}

/* ---------- Text editing ---------- */
let editing = null;
function startEditing(id, before, { revertIfSame } = {}) {
  const node = nodeOf(id);
  const box = node?.querySelector('.txt');
  if (!box || editing?.id === id) return;
  const { o } = find(id);
  node.classList.add('editing');
  try { box.contentEditable = 'plaintext-only'; } catch { box.contentEditable = 'true'; }
  box.spellcheck = false;
  editing = { id, node, box, before, revertIfSame };
  box.focus();
  const range = document.createRange();
  range.selectNodeContents(box);
  if (!revertIfSame) range.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  box.addEventListener('input', () => { o.text = readText(box); measure(o, node); positionCtx(); });
  box.addEventListener('paste', (e) => {
    e.preventDefault();
    document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
  });
  box.addEventListener('blur', (e) => {
    // Keep editing while the user adjusts font, size or colour.
    if (!e.relatedTarget?.closest?.('#ctx, .popover')) finishEditing();
  });
}
const readText = (node) => node.innerText.replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\n$/, '');
function measure(o, node) {
  if (o.fixed) return;
  o.w = Math.max(node.offsetWidth, 4);
  o.h = Math.max(node.offsetHeight, o.size * engine.LINE_HEIGHT);
}
async function warnMissing(o) {
  const font = window.fontkit.create(await loadFont(engine.fontKey(o)));
  const missing = [...new Set(o.text.replace(/\s/g, ''))].filter((c) => !font.hasGlyphForCodePoint(c.codePointAt(0)));
  if (missing.length) toast(`${engine.FONT_NAMES[o.font].name} can't show: ${missing.join(' ')} (saved as "?")`);
}
function finishEditing() {
  if (!editing) return;
  const { id, node, box, before, revertIfSame } = editing;
  editing = null;
  const hit = find(id);
  if (!hit) return;
  const { o, p } = hit;
  o.text = readText(box);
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
  if (e.button > 0 || e.target.closest('.ff, .blank')) return;
  const v = views[i];
  const at = (ev) => pointOn(i, ev);
  const [sx, sy] = at(e);
  const node = e.target.closest('.obj');
  if (editing) {
    if (node?.dataset.id === editing.id) return;
    finishEditing();
    if (tool === 'text') { e.preventDefault(); setTool('select'); return; }
  }

  if (tool === 'select' || tool === 'edit' || tool === 'fill') {
    if (!node || !node.isConnected) {
      if (!e.target.closest('.line-hit') && selected) { selected = null; drawAll(); }
      return;
    }
    e.preventDefault();
    return moveOrResize(e, i, node.dataset.id, at, e.target.classList.contains('handle'));
  }

  e.preventDefault();
  if (tool === 'text') {
    const shape = shapeAt(i, sx, sy);
    // Tapping inside a small shape centres the text in it.
    if (shape && shape.rect[3] - shape.rect[1] <= 160) createText(i, intoShape(shape));
    else createText(i, { x: sx, y: sy - style.size * 0.7 });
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
  } else temp.style.border = '1px dashed #2b50e0';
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
    if (tool === 'redact') toast('Content under this box is removed from the downloaded file.');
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
  try { target.setPointerCapture(id); } catch {} // the element may have just been redrawn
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
  const node = nodeOf(id);
  // Text centred inside this shape travels with it.
  const children = doc.pages[i].objects.filter((c) => c.parent === id).map((c) => ({ c, x: c.x, y: c.y, w: c.w, h: c.h }));
  let moved = false;
  drag(e, (ev) => {
    const p = at(ev), dx = p[0] - start[0], dy = p[1] - start[1];
    if (!moved && Math.hypot(dx, dy) * zoom < 4) return;
    moved = true;
    $('#ctx').classList.add('away');
    if (resizing) {
      // Express the drag in the object's own (rotated) axes.
      const a = (-(o.angle || 0) * Math.PI) / 180;
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
      o.w = Math.max(6, orig.w + lx);
      o.h = o.type === 'image' ? (o.w * orig.h) / orig.w : Math.max(6, orig.h + ly);
      if (o.strokes) o.strokes = orig.strokes.map((s) => s.map(([x, y]) => [(x * o.w) / orig.w, (y * o.h) / orig.h]));
      node.replaceChildren(...objectElement(o).childNodes);
      for (const k of children) Object.assign(k.c, { w: k.w + o.w - orig.w, h: k.h + o.h - orig.h });
    } else {
      o.x = orig.x + dx; o.y = orig.y + dy;
      delete o.parent;
      for (const k of children) Object.assign(k.c, { x: k.x + dx, y: k.y + dy });
    }
    place(node, o);
    for (const k of children) place(nodeOf(k.c.id), k.c);
  }, () => {
    $('#ctx').classList.remove('away');
    if (moved) { checkpoint(before); positionCtx(); return; }
    if (o.type !== 'text') return;
    // Second tap on a text box edits it.
    if (lastTap.id === id && Date.now() - lastTap.t < 600) startEditing(id, snapshot());
    lastTap = { id, t: Date.now() };
  });
}

/* ---------- Dock ---------- */
const hints = {
  edit: 'Tap a highlighted line to change it', text: 'Tap to type. Inside a box, text is centred',
  fill: 'Tap a field or blank to fill it in', draw: 'Draw on the page',
  redact: 'Drag over content to remove it', whiteout: 'Drag to cover. Use Redact for secrets',
  highlight: 'Drag across text', rect: 'Drag to draw a box', ellipse: 'Drag to draw a circle',
  check: 'Tap to place a check mark', cross: 'Tap to place a cross',
};
const groups = {
  shapes: [['rect', 'Box'], ['ellipse', 'Circle'], ['check', 'Check mark'], ['cross', 'Cross']],
  hide: [['whiteout', 'Whiteout'], ['redact', 'Redact']],
};
function setTool(next, keepSelection) {
  if (next === 'sign') return openSignature();
  if (next === 'image') return $('#f-image').click();
  closePopover();
  finishEditing();
  tool = next;
  if (!keepSelection) selected = null;
  document.querySelectorAll('#dock button').forEach((b) => {
    const group = groups[b.dataset.group];
    const on = b.dataset.tool === tool || !!group?.some(([t]) => t === tool);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  if (doc && views.length) drawAll();
  if (tool === 'edit' && doc && !views.some((v, i) => (v.lines ||= engine.textLines(doc.bytes, i)).length))
    toast('No editable text found. This may be a scanned page.');
  if (tool === 'fill' && doc && !views.some((v, i) => info(i).fields.length || info(i).blanks.length))
    toast('No input fields found. Use Text to type anywhere.');
}
function updateButtons() {
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
}

/* ---------- Contextual toolbar ---------- */
const colors = ['#111318', '#ffffff', '#d92d20', '#e8710a', '#12805c', '#2b50e0', '#7c3aed'];
const highlights = ['#ffe14d', '#86efac', '#7dd3fc', '#f9a8d4', '#fdba74'];
function updateProps() {
  const bar = $('#ctx');
  const o = selected && doc ? find(selected)?.o : null;
  const kind = o ? o.type : tool;
  const s = o || style;
  const parts = [];
  const sep = () => el('i', 'sep');
  const toggle = (iconName, title, on, run) => button({ iconName, title, cls: `icon ${on ? 'on' : ''}`, onClick: run });
  if (kind === 'text') {
    const font = button({ cls: 'select font', title: 'Font', onClick: () => popover(font, fontList(s.font)) });
    font.append(el('span', '', { textContent: engine.FONT_NAMES[s.font].name }), icon('chevron'));
    font.style.fontFamily = engine.FONT_FILES[s.font];
    parts.push(font,
      el('div', 'stepper', {},
        button({ iconName: 'minus', title: 'Smaller', onClick: () => setProp('size', Math.max(4, Math.round(s.size) - 1)) }),
        el('input', '', { value: s.size, inputMode: 'decimal', ariaLabel: 'Font size',
          onchange: (e) => setProp('size', Math.min(200, Math.max(4, parseFloat(e.target.value) || 14))) }),
        button({ iconName: 'plus', title: 'Larger', onClick: () => setProp('size', Math.min(200, Math.round(s.size) + 1)) })),
      sep(),
      toggle('bold', 'Bold', s.bold, () => setProp('bold', !s.bold)),
      toggle('italic', 'Italic', s.italic, () => setProp('italic', !s.italic)),
      sep(),
      ...['left', 'center', 'right'].map((a) => toggle(`align-${a}`, `Align ${a}`, (s.align || 'left') === a, () => setProp('align', a))),
      o && button({ iconName: 'center', label: 'Center in shape', title: 'Center in shape', cls: 'wide', onClick: centerInShape }));
  }
  if (['text', 'highlight', 'ink', 'rect', 'ellipse', 'draw', 'check', 'cross', 'whiteout'].includes(kind) && !(kind === 'whiteout' && !o)) {
    const value = o ? o.color : tool === 'highlight' ? style.highlight : style.color;
    const swatch = button({ cls: 'icon swatch', title: 'Color', onClick: () => popover(swatch, palette(kind === 'highlight' ? highlights : colors, value)) });
    swatch.append(el('b', '', {}));
    swatch.firstChild.style.background = value;
    if (parts.length) parts.push(sep());
    parts.push(swatch);
  }
  if (['ink', 'rect', 'ellipse', 'draw'].includes(kind)) {
    parts.push(el('div', 'weights', {}, ...[1, 2, 4, 8].map((w) => {
      const b = button({ title: `Line weight ${w}`, cls: `icon ${s.width === w ? 'on' : ''}`, onClick: () => setProp('width', w) });
      const dot = el('b');
      dot.style.width = dot.style.height = 4 + w + 'px';
      b.append(dot);
      return b;
    })));
  }
  if (o) parts.push(sep(),
    button({ iconName: 'copy', title: 'Duplicate', cls: 'icon', onClick: duplicateSelected }),
    button({ iconName: 'trash', title: 'Delete', cls: 'icon danger', onClick: removeSelected }));
  else if (hints[tool]) parts.push(el('span', 'hint', { textContent: hints[tool] }));
  bar.replaceChildren(...parts.filter(Boolean));
  bar.hidden = !doc || !bar.childElementCount;
  positionCtx();
}
/** Float the toolbar next to the selection; otherwise it sits under the header. */
function positionCtx() {
  const bar = $('#ctx');
  if (bar.hidden) return;
  const node = selected && nodeOf(selected);
  bar.style.left = bar.style.top = bar.style.transform = '';
  if (!node || phone()) return;
  const r = node.getBoundingClientRect(), w = bar.offsetWidth, h = bar.offsetHeight;
  let top = r.top - h - 14;
  if (top < 72) top = Math.min(r.bottom + 14, innerHeight - h - 100);
  bar.style.top = Math.max(72, top) + 'px';
  bar.style.left = Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + 'px';
  bar.style.transform = 'none';
}
const fontList = (active) => el('div', 'menu fonts', {}, ...Object.entries(engine.FONT_NAMES).map(([key, f]) => {
  const b = button({ cls: `item ${key === active ? 'on' : ''}`, title: `${f.name}, ${f.like}`, onClick: () => { closePopover(); setProp('font', key); } });
  b.dataset.font = key;
  const sample = el('span', 'fname', { textContent: f.name });
  sample.style.fontFamily = engine.FONT_FILES[key];
  b.append(sample, el('small', '', { textContent: f.like }));
  return b;
}));
function palette(list, value) {
  const hex = el('input', 'field', { value, maxLength: 7, ariaLabel: 'Hex color', spellcheck: false });
  hex.onchange = () => { if (/^#[0-9a-f]{6}$/i.test(hex.value)) { closePopover(); setProp('color', hex.value.toLowerCase()); } };
  return el('div', 'palette', {}, el('div', 'swatches', {}, ...list.map((c) => {
    const b = button({ title: c, cls: c === value ? 'on' : '', onClick: () => { closePopover(); setProp('color', c); } });
    b.style.background = c;
    return b;
  })), hex);
}
function setProp(key, value) {
  const hit = selected && find(selected);
  if (!hit) {
    if (key === 'color' && tool === 'highlight') style.highlight = value;
    else style[key] = value;
    return updateProps();
  }
  const { o, p } = hit;
  if (!editing) checkpoint();
  o[key] = value;
  if (o.orig) o.restyled = true;
  if (o.type === 'text') {
    const node = editing?.id === o.id ? editing.node : nodeOf(o.id);
    textStyle(node, o);
    place(node, o);
    document.fonts.load(`${node.style.fontStyle} ${node.style.fontWeight} 12px ${node.style.fontFamily}`)
      .then(() => node.isConnected && measure(o, node));
    measure(o, node);
    changed();
    if (editing && !document.activeElement?.closest('.txt')) editing.box.focus();
  } else drawPage(p);
  updateProps();
}
function removeSelected() {
  finishEditing();
  const hit = selected && find(selected);
  if (!hit) return;
  checkpoint();
  const { o, p } = hit;
  // Deleting edited original text keeps it removed: empty the object instead.
  if (o.orig && o.text) o.text = '';
  else doc.pages[p].objects.splice(doc.pages[p].objects.findIndex((x) => x.id === o.id), 1);
  selected = null;
  drawAll();
}
function duplicateSelected() {
  finishEditing();
  const hit = selected && find(selected);
  if (!hit) return;
  const copy = clone(hit.o);
  delete copy.orig; delete copy.parent;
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
  toast('Drag to position. Drag the corner to resize.');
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

/* ---------- Pages drawer ---------- */
function drawThumbs() {
  const box = $('#thumbs');
  box.replaceChildren();
  sizes.forEach((s, i) => {
    const k = 150 / Math.max(s.w, s.h);
    const img = el('img', '', { alt: `Page ${i + 1}` });
    const url = URL.createObjectURL(engine.renderPage(doc.bytes, i, k * 2,
      doc.pages[i].objects.filter((o) => o.orig || o.type === 'redact'), doc.pages[i].fields));
    img.onload = () => URL.revokeObjectURL(url);
    img.src = url;
    // Show added text and markup by scaling a copy of the page layer.
    const overlay = views[i].layer.cloneNode(true);
    overlay.querySelectorAll('.line-hit, .handle, .blank, .ff').forEach((n) => n.remove());
    overlay.querySelectorAll('.obj').forEach((n) => n.classList.remove('selected', 'editing'));
    overlay.className = 'layer';
    overlay.style.transform = `scale(${k})`;
    const frame = el('div', 'frame', { onclick: () => views[i].root.scrollIntoView({ behavior: 'smooth', block: 'start' }) }, img, overlay);
    Object.assign(frame.style, { width: s.w * k + 'px', height: s.h * k + 'px' });
    const b = (iconName, title, onClick, disabled) => button({ iconName, title, cls: 'icon', onClick, disabled: !!disabled });
    box.append(el('div', 'thumb', {}, frame, el('div', 'num', { textContent: i + 1 }), el('div', 'row', {},
      b('up', 'Move up', () => pageOp(() => engine.movePage(doc.bytes, i, i - 1), (p) => p.splice(i - 1, 0, ...p.splice(i, 1))), i === 0),
      b('down', 'Move down', () => pageOp(() => engine.movePage(doc.bytes, i, i + 1), (p) => p.splice(i + 1, 0, ...p.splice(i, 1))), i === sizes.length - 1),
      b('rotate', 'Rotate', () => rotate(i)),
      b('extract', 'Save this page only', () => download(i)),
      b('trash', 'Delete page', () => pageOp(() => engine.deletePage(doc.bytes, i), (p) => p.splice(i, 1)), sizes.length === 1))));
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
async function mergeFiles(files) {
  if (!files.length) return;
  try {
    const extra = await combine(files);
    const n = engine.pageSizes(extra).length;
    pageOp(() => engine.appendPdf(doc.bytes, extra), (p) => { for (let k = 0; k < n; k++) p.push(blankPage()); });
    toast(`Added ${n} page${n > 1 ? 's' : ''} at the end.`);
  } catch (e) { toast('Could not add: ' + e.message); }
}

/* ---------- Saving a file ---------- */
async function build(only = null) {
  finishEditing();
  return engine.exportPdf(doc.bytes, doc.pages, loadFont, only);
}
const baseName = () => name.replace(/\.pdf$/i, '');
async function download(only = null) {
  try {
    toast('Preparing PDF…');
    const out = await build(only);
    const file = baseName() + (only === null ? '-edited' : `-page${only + 1}`) + '.pdf';
    const url = URL.createObjectURL(new Blob([out], { type: 'application/pdf' }));
    el('a', '', { href: url, download: file }).click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast('Downloaded ' + file);
  } catch (e) { console.error(e); toast('Could not save: ' + e.message); }
}
async function share() {
  try {
    const file = new File([await build()], baseName() + '-edited.pdf', { type: 'application/pdf' });
    await navigator.share({ files: [file] });
  } catch (e) { if (e.name !== 'AbortError') toast('Sharing failed. Use Download instead.'); }
}

/* ---------- Wiring ---------- */
const pickFile = () => $('#f-open').click();
$('#btn-open').onclick = pickFile;
$('#w-new').onclick = async () => newDocument(engine.normalize(await engine.blankPdf()), 'Untitled.pdf');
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
$('#btn-home').onclick = goHome;
$('#btn-name').onclick = async () => {
  const next = (await promptBox({ title: 'Rename document', input: name, confirmLabel: 'Rename' }))?.trim();
  if (!next) return;
  name = next;
  $('#doc-name').textContent = name;
  autosave();
};
$('#search').oninput = drawLibrary;
$('#btn-clear').onclick = async () => {
  if (!await confirmBox({ title: 'Delete all saved documents?', message: 'This removes every document stored in this browser. It cannot be undone.', confirmLabel: 'Delete all', danger: true })) return;
  await library.clear();
  drawLibrary();
};
$('#btn-merge').onclick = () => $('#f-merge').click();
$('#btn-blank').onclick = () => {
  const i = currentPage();
  pageOp(() => engine.insertBlank(doc.bytes, i, sizes[i].w, sizes[i].h), (p) => p.splice(i + 1, 0, blankPage()));
};
const toggleDrawer = () => {
  $('#drawer').hidden = !$('#drawer').hidden;
  $('#btn-pages').classList.toggle('on', !$('#drawer').hidden);
  if (!$('#drawer').hidden) drawThumbs();
};
$('#btn-pages').onclick = $('#btn-close-drawer').onclick = toggleDrawer;
$('#btn-undo').onclick = () => step(undoStack, redoStack);
$('#btn-redo').onclick = () => step(redoStack, undoStack);
function setZoom(z) {
  const v = $('#viewer'), old = zoom;
  zoom = Math.min(4, Math.max(0.25, z));
  const cx = v.scrollLeft + v.clientWidth / 2, cy = v.scrollTop + v.clientHeight / 2;
  layout();
  v.scrollLeft = (cx * zoom) / old - v.clientWidth / 2;
  v.scrollTop = (cy * zoom) / old - v.clientHeight / 2;
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => views.forEach((p, i) => p.visible && renderImage(i)), 120);
}
let zoomTimer;
const fitWidth = () => setZoom(($('#viewer').clientWidth - (phone() ? 16 : 80)) / sizes[currentPage()].w);
$('#btn-zoom-in').onclick = () => setZoom(zoom * 1.2);
$('#btn-zoom-out').onclick = () => setZoom(zoom / 1.2);
$('#btn-fit').onclick = fitWidth;
$('#viewer').addEventListener('scroll', () => { closePopover(); positionCtx(); }, { passive: true });
$('#viewer').addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !doc) return;
  e.preventDefault();
  setZoom(zoom * Math.exp(-e.deltaY / 300));
}, { passive: false });
// Two-finger zoom of the page only, not of the whole app.
let pinch = null;
const spread = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
$('#viewer').addEventListener('touchstart', (e) => { if (e.touches.length === 2) pinch = { d: spread(e), z: zoom }; }, { passive: true });
$('#viewer').addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  setZoom((pinch.z * spread(e)) / pinch.d);
}, { passive: false });
$('#viewer').addEventListener('touchend', () => (pinch = null), { passive: true });
addEventListener('resize', () => doc && positionCtx());

$('#btn-save').onclick = () => download();
$('#btn-share').onclick = share;
$('#btn-share').hidden = !navigator.canShare?.({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] });
$('#btn-full').hidden = !document.documentElement.requestFullscreen;
$('#btn-full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
const applyTheme = (t) => {
  document.documentElement.dataset.theme = t;
  $('meta[name=theme-color]').content = t === 'dark' ? '#0e1013' : '#eef0f3';
};
let theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
try { theme = localStorage.getItem('theme') || theme; } catch {}
applyTheme(theme);
$('#btn-theme').onclick = () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  try { localStorage.setItem('theme', theme); } catch {}
};

document.querySelectorAll('#dock button').forEach((b) => {
  b.onclick = () => {
    const group = groups[b.dataset.group];
    if (!group) return setTool(b.dataset.tool);
    popover(b, el('div', 'menu', {}, ...group.map(([t, label]) => {
      const item = button({ label, iconName: t, cls: `item ${tool === t ? 'on' : ''}`, onClick: () => setTool(t) });
      item.dataset.tool = t;
      return item;
    })));
  };
});
// Toolbar buttons must not steal focus from a text box being typed in.
$('#ctx').addEventListener('mousedown', (e) => { if (!e.target.closest('input')) e.preventDefault(); });
$('#ctx').addEventListener('focusout', (e) => {
  if (editing && !e.relatedTarget?.closest?.('#ctx, .popover, .txt') && e.target.matches('input')) editing.box.focus();
});

// Our own right-click menu in place of the browser's.
addEventListener('contextmenu', (e) => {
  if (e.target.closest('input, textarea, [contenteditable]')) return;
  e.preventDefault();
  const layer = e.target.closest('#pages .layer');
  if (!layer) return;
  const i = +layer.dataset.i, [x, y] = pointOn(i, e);
  const node = e.target.closest('.obj');
  if (node) { selected = node.dataset.id; setTool('select', true); }
  const shape = shapeAt(i, x, y);
  menu({ x: e.clientX, y: e.clientY }, node ? [
    { label: 'Duplicate', icon: 'copy', run: duplicateSelected },
    find(selected)?.o.type === 'text' && { label: 'Center in shape', icon: 'center', run: centerInShape },
    { label: 'Delete', icon: 'trash', danger: true, run: removeSelected },
  ] : [
    { label: 'Add text here', icon: 'text', run: () => { setTool('select'); createText(i, { x, y: y - style.size * 0.7 }); } },
    shape && { label: 'Add centred text', icon: 'center', run: () => { setTool('select'); createText(i, intoShape(shape)); } },
    { label: 'Fit to width', icon: 'fit', run: fitWidth },
  ]);
});

addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (mod && k === 'o') { e.preventDefault(); pickFile(); return; }
  if (!doc) return;
  if (mod && k === 's') { e.preventDefault(); download(); return; }
  if (e.key === 'Escape') {
    if (popoverOpen()) closePopover();
    else if (editing) finishEditing();
    else setTool('select');
    return;
  }
  if (editing || e.target.matches('input, textarea')) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? step(redoStack, undoStack) : step(undoStack, redoStack); }
  else if (mod && k === 'y') { e.preventDefault(); step(redoStack, undoStack); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); }
  else if (selected && e.key.startsWith('Arrow')) {
    e.preventDefault();
    const { o, p } = find(selected), d = e.shiftKey ? 10 : 1;
    checkpoint();
    o.x += e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
    o.y += e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
    drawPage(p); positionCtx();
  }
});
let dragDepth = 0;
const dropping = (on) => document.body.classList.toggle('dropping', on);
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; dropping(true); } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) dropping(false); });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; dropping(false); openFiles(e.dataTransfer.files); });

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
  try {
    const old = await library.takeLegacy();
    if (old) {
      old.pages.forEach((p) => (p.fields ||= {}));
      const s = engine.pageSizes(old.bytes)[0];
      await library.save({ id: uid() + uid(), name: old.name, updated: Date.now(), size: old.bytes.length, pageCount: old.pages.length,
        thumb: engine.renderPage(old.bytes, 0, 420 / Math.max(s.w, s.h)) }, { bytes: old.bytes, pages: old.pages });
    }
  } catch (e) { console.warn(e); }
  await drawLibrary();
  // A file shared to the app (Android) is parked in a cache by the service worker.
  if (new URLSearchParams(location.search).has('shared') && window.caches) {
    const cache = await caches.open('paperkit-share');
    const res = await cache.match('shared-file');
    history.replaceState(null, '', location.pathname);
    if (res) {
      await cache.delete('shared-file');
      const fileName = decodeURIComponent(res.headers.get('x-name') || 'shared.pdf');
      openFiles([new File([await res.blob()], fileName, { type: res.headers.get('content-type') })]);
    }
  }
})();
