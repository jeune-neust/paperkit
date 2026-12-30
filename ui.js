// Small interface kit, so that no browser-styled control or dialog is ever shown.
export const $ = (s) => document.querySelector(s);

export function el(tag, cls, props = {}, ...children) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  Object.assign(n, props);
  n.append(...children.filter(Boolean));
  return n;
}
const NS = 'http://www.w3.org/2000/svg';
export function svg(tag, attrs = {}) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
export function icon(name) {
  const s = svg('svg', { class: 'i', 'aria-hidden': 'true' });
  s.append(svg('use', { href: `#i-${name}` }));
  return s;
}
export function button({ label, iconName, title, cls = '', onClick, ...props }) {
  return el('button', cls, { type: 'button', title: title || '', ariaLabel: title || label || '', onclick: onClick, ...props },
    iconName && icon(iconName), label && el('span', '', { textContent: label }));
}

let toastTimer;
export function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ---------- Popover ---------- */
let current = null;
export function closePopover() {
  current?.node.remove();
  current = null;
}
/** Show `content` next to an anchor element, or at a point {x, y}. */
export function popover(anchor, content, { cls = '' } = {}) {
  const same = current && current.anchor === anchor;
  closePopover();
  if (same) return;
  const node = el('div', `popover ${cls}`, {}, content);
  // Keep focus in the text box being typed in.
  node.addEventListener('mousedown', (e) => { if (!e.target.closest('input')) e.preventDefault(); });
  document.body.append(node);
  const a = anchor instanceof Element ? anchor.getBoundingClientRect()
    : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y, width: 0 };
  const { offsetWidth: w, offsetHeight: h } = node;
  const below = a.bottom + 8 + h <= innerHeight - 8;
  node.style.left = Math.max(8, Math.min(innerWidth - w - 8, a.left + a.width / 2 - w / 2)) + 'px';
  node.style.top = Math.max(8, below ? a.bottom + 8 : a.top - h - 8) + 'px';
  current = { node, anchor };
}
addEventListener('pointerdown', (e) => {
  if (current && !current.node.contains(e.target) && !(current.anchor instanceof Element && current.anchor.contains(e.target))) closePopover();
}, true);
export const popoverOpen = () => !!current;

export function menu(anchor, items) {
  popover(anchor, el('div', 'menu', {}, ...items.filter(Boolean).map((it) =>
    button({ label: it.label, iconName: it.icon, cls: `item ${it.on ? 'on' : ''} ${it.danger ? 'danger' : ''}`,
      onClick: () => { closePopover(); it.run(); } }))));
}

/* ---------- Dialog (replaces confirm and prompt) ---------- */
function ask({ title, message, input, password, confirmLabel = 'OK', danger }) {
  return new Promise((resolve) => {
    const field = input !== undefined && el('input', 'field', { type: password ? 'password' : 'text', value: input, ariaLabel: title });
    const dlg = el('dialog', 'modal');
    const done = (value) => { dlg.close(); dlg.remove(); resolve(value); };
    const ok = () => done(field ? field.value : true);
    dlg.append(el('h2', '', { textContent: title }), message ? el('p', '', { textContent: message }) : '', field || '',
      el('div', 'row end', {},
        button({ label: 'Cancel', cls: 'outline', onClick: () => done(null) }),
        button({ label: confirmLabel, cls: danger ? 'danger-solid' : 'primary', onClick: ok })));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });
    dlg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && field) { e.preventDefault(); ok(); } });
    document.body.append(dlg);
    dlg.showModal();
    if (field) field.select();
  });
}
export const confirmBox = (o) => ask(o);
export const promptBox = (o) => ask({ input: '', ...o });
