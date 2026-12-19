// public/profiles.js ve public/app.js dosyalarını tarayıcı olmadan, sahte bir DOM ile Node içinde yükler.
// İş kuralları (skor, yanıt sınıflandırma, ek uyumu, alt bilgi…) tarayıcı betiğinde yaşadığı için testler
// aynı kodu buradan çağırır. `request` verilirse fetch çağrıları test sunucusuna (oturum çereziyle) gider.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', '..', 'public');

// Her özelliği ve çağrıyı yutan sahte DOM öğesi; değer okumaları boş metin döner.
function fakeElement() {
  const store = { value: '', innerHTML: '', textContent: '', checked: false, disabled: false, files: [], children: [], options: [] };
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  return new Proxy(function () {}, {
    get(_, k) {
      if (k in store) return store[k];
      if (k === 'classList') return classList;
      if (k === 'style') return { setProperty() {}, removeProperty() {} };
      if (k === 'dataset') return {};
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'then') return undefined;
      if (k === 'querySelectorAll') return () => [];
      return fakeElement();
    },
    set(_, k, v) { store[k] = v; return true; },
    apply: () => fakeElement()
  });
}

function loadClient({ request, confirm = () => true, prompt = () => null } = {}) {
  const mem = {};
  const elements = {};
  const toasts = [];
  const ctx = {
    // Bekleme süreleri (kaydetme gecikmesi, gönderimler arası 1,5 sn) testte kısaltılır.
    console, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 5)), clearTimeout, setInterval: () => 0, clearInterval() {}, URLSearchParams, URL, Blob, Promise,
    localStorage: {
      getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: (k) => { delete mem[k]; },
      get length() { return Object.keys(mem).length; }, key: (i) => Object.keys(mem)[i] ?? null
    },
    document: {
      getElementById: (id) => elements[id] || (elements[id] = fakeElement()), querySelector: () => fakeElement(), querySelectorAll: () => [],
      addEventListener() {}, createElement: () => fakeElement(), hidden: false, body: fakeElement(), documentElement: fakeElement(), title: ''
    },
    // Sayfa kapanırken gönderilen son kayıtlar (sendBeacon) da sunucuya ulaşır.
    navigator: { sendBeacon: (url, blob) => { if (request) blob.text().then((t) => request('POST', url, JSON.parse(t))); return true; } }, location: { search: '', pathname: '/', href: '', reload() {} }, history: { replaceState() {} },
    addEventListener() {}, confirm, alert() {}, prompt: (...a) => prompt(...a),
    // Dosya seçimi: test { text } nesnesi verir, içerik hemen okunmuş sayılır.
    FileReader: class {
      readAsText(file) { this.result = file.text; this.onload(); }
      // Dosya yükleme: test { name, base64 } verir; tarayıcıdaki gibi "data:…;base64,…" döner.
      readAsDataURL(file) { this.result = `data:application/octet-stream;base64,${file.base64}`; this.onload(); }
    },
    fetch: request
      ? async (url, init = {}) => { const r = await request(init.method || 'GET', url, init.body ? JSON.parse(init.body) : undefined); return { ok: r.status < 400, status: r.status, headers: r.headers || { get: () => null }, json: async () => r.data, text: async () => String(r.data) }; }
      : async () => { throw new Error('sunucu yok'); }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['i18n-en.js', 'i18n.js', 'rules.js', 'profiles.js', 'app.js']) vm.runInContext(fs.readFileSync(path.join(PUBLIC, f), 'utf8'), ctx, { filename: f });
  // const/let ile tanımlananlar bağlam nesnesine düşmez; adıyla değerlendirilerek alınır.
  const get = (name) => vm.runInContext(name, ctx);
  const app = get('app');
  app.toast = (msg, type) => { toasts.push({ msg, type: type || 'success' }); };
  // element(id): betiğin göreceği sahte öğe (ör. kullanıcının bir alana yazdığını taklit etmek için).
  return { get, app, store: get('store'), toasts, element: (id) => ctx.document.getElementById(id), storage: mem };
}

module.exports = { loadClient };
