// Documents saved in this browser (IndexedDB). "docs" holds the list, "data" the contents.
let opening;
function db() {
  opening ||= new Promise((resolve, reject) => {
    const r = indexedDB.open('paperkit', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('data');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return opening;
}
async function run(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(stores, mode);
    const request = fn((name) => tx.objectStore(name));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const list = async () => (await run(['docs'], 'readonly', (s) => s('docs').getAll())).sort((a, b) => b.updated - a.updated);
export const load = (id) => run(['data'], 'readonly', (s) => s('data').get(id));
export const save = (meta, data) => run(['docs', 'data'], 'readwrite', (s) => { s('docs').put(meta); s('data').put(data, meta.id); });
export const rename = async (id, name) => {
  const meta = await run(['docs'], 'readonly', (s) => s('docs').get(id));
  if (meta) await run(['docs'], 'readwrite', (s) => { s('docs').put({ ...meta, name }); });
};
export const remove = (id) => run(['docs', 'data'], 'readwrite', (s) => { s('docs').delete(id); s('data').delete(id); });
export const clear = () => run(['docs', 'data', 'kv'], 'readwrite', (s) => { s('docs').clear(); s('data').clear(); s('kv').clear(); });
/** The single autosaved document from the first version of the app. */
export async function takeLegacy() {
  const old = await run(['kv'], 'readonly', (s) => s('kv').get('current'));
  if (old) await run(['kv'], 'readwrite', (s) => { s('kv').delete('current'); });
  return old;
}
