// Arayüz dili katmanı. Uygulamanın metinleri kaynakta Türkçedir; İngilizce seçiliyken bu dosya ekrana basılan metni
// sözlükten (public/i18n-en.js) çevirir. app.js'teki metinlere dokunmaz: sayfaya eklenen her metin düğümünü ve
// placeholder/title niteliklerini izler (MutationObserver), sözlükte karşılığı varsa değiştirir; onay pencereleri
// (confirm/alert/prompt) de aynı sözlükten geçer.
// - Sözlük anahtarı kaynaktaki Türkçe metindir; `${...}` ile araya giren değerler anahtarda {0}, {1} diye durur.
//   Değerli metinler ekranda desenle eşleştirilir ve yakalanan parçalar da (iç içe metinler) çevrilir.
// - Dil seçimi tarayıcıda saklanır (localStorage `ui_lang`); `?lang=en` adresle de seçilir. Seçim yoksa sunucunun
//   verdiği `<html lang>` geçerlidir (UI_LANG ortam değişkeni; varsayılan Türkçe). Dil değişince sayfa yeniden yüklenir.
// - Kullanıcı verisi (firma ve kişi adları, mail metinleri, yanıtlar) çevrilmez: sözlükte olmayan metin aynen kalır,
//   içerik alanları ayrıca `data-no-i18n` ile işaretlenir.
// - `content()` aynı sözlüğü üretilen içerik için kullanır (şablon mail, simülasyon yanıtı): Şirket Profili'nde
//   `language: 'en'` ise app.js bu metinleri üretirken çevirir. Bkz. app.js → CL.
// Yeni bir ekran metni eklenince sözlüğe de eklenmelidir; test/i18n.test.js eksikleri listeler.
(function (root) {
  'use strict';
  const LANGS = ['tr', 'en'];
  const LOCALES = { tr: 'tr-TR', en: 'en-GB' };
  const STORE_KEY = 'ui_lang';
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Desenle çevrilen sayılı metinlerde İngilizce tekil: "1 leads" → "1 lead".
  const SINGULAR = { emails: 'email', leads: 'lead', replies: 'reply', companies: 'company', addresses: 'address', people: 'person',
    prospects: 'prospect', customers: 'customer', records: 'record', mailboxes: 'mailbox', 'follow-ups': 'follow-up', decisions: 'decision',
    campaigns: 'campaign', contacts: 'contact', months: 'month', hours: 'hour', days: 'day', researches: 'research', steps: 'step', lookups: 'lookup', calls: 'call' };
  const SINGULAR_RE = new RegExp(`(^|[^\\d.,/])1 ((?:[a-z-]+ ){0,2}?)(${Object.keys(SINGULAR).join('|')})\\b`, 'g');
  const singular = (s) => s.replace(SINGULAR_RE, (m, before, mid, word) => `${before}1 ${mid}${SINGULAR[word]}`);

  // Sözlükten çevirmen üretir. `piece(metin)` baştaki ve sondaki boşluğu koruyarak çevirir; karşılığı yoksa metni
  // aynen döndürür.
  function createTranslator(dict) {
    const exact = new Map();
    const patterns = [];
    for (const [key, value] of Object.entries(dict || {})) {
      if (typeof value !== 'string') continue;
      if (!/\{\d\}/.test(key)) { exact.set(key, value); continue; }
      // Neredeyse tamamı değerden oluşan anahtarlar ("{0} · {1}") her metne uyar; desen yapılmaz.
      const letters = key.replace(/\{\d\}/g, '').replace(/[^\p{L}]/gu, '').length;
      if (letters < 3) continue;
      const names = [];
      const source = key.split(/(\{\d\})/).map((part) => {
        const m = /^\{(\d)\}$/.exec(part);
        if (!m) return escapeRe(part);
        names.push(m[1]);
        return '([\\s\\S]*?)';
      }).join('');
      patterns.push({ re: new RegExp(`^${source}$`), names, value, letters });
    }
    patterns.sort((a, b) => b.letters - a.letters); // önce en belirgin desen
    const cache = new Map();
    const missed = new Set();

    function core(text, depth) {
      if (exact.has(text)) return exact.get(text);
      if (cache.has(text)) return cache.get(text);
      let out = null;
      const percent = /^%\s?(\d+(?:[.,]\d+)?)(\+?)$/.exec(text); // "%45" → "45%"
      if (percent) out = `${percent[1]}%${percent[2]}`;
      if (out == null && depth < 4 && text.length <= 4000) {
        for (const p of patterns) {
          const m = p.re.exec(text);
          if (!m) continue;
          const found = {};
          p.names.forEach((name, i) => { found[name] = piece(m[i + 1], depth + 1); });
          out = p.value.replace(/\{(\d)\}/g, (_, name) => (name in found ? found[name] : ''))
            .replace(/ +([.,;:!?])/g, '$1').replace(/ {2,}/g, ' ');
          out = singular(out);
          break;
        }
      }
      if (out == null && depth < 4) { // birden çok cümle art arda eklenmişse cümle cümle dene
        const parts = text.split(/(?<=[.!?…])\s+/);
        if (parts.length > 1) {
          let hit = false;
          const done = parts.map((part) => { const r = core(part, depth + 1); if (r != null) hit = true; return r == null ? part : r; });
          if (hit) out = done.join(' ');
        }
      }
      if (out == null && depth < 4) { // "A · B", "A — B", "A → B": iki yan ayrı ayrı çevrilir
        const sep = /\s(?:·|—|→)\s/.exec(text);
        if (sep) {
          const left = text.slice(0, sep.index), right = text.slice(sep.index + sep[0].length);
          const l = core(left, depth + 1), r = core(right, depth + 1);
          if (l != null || r != null) out = (l == null ? left : l) + sep[0] + (r == null ? right : r);
        }
      }
      if (out == null && depth < 4 && text.includes(', ')) { // virgüllü liste: yalnızca bütün öğeler sözlükteyse
        const items = text.split(', ').map((item) => core(item, depth + 1));
        if (items.every((item) => item != null)) out = items.join(', ');
      }
      if (cache.size < 5000) cache.set(text, out);
      return out;
    }
    function piece(text, depth = 0) {
      const s = String(text == null ? '' : text);
      if (s.includes('\n')) { // çok satırlı metin: her satır ayrı çevrilir, satır yapısı korunur
        const lines = s.split('\n').map((line) => piece(line, depth + 1)).join('\n');
        if (lines !== s) return lines;
        const whole = core(s.trim().replace(/\s+/g, ' '), depth); // hiçbir satır tutmadıysa bütün metin tek anahtar olabilir
        return whole == null ? s : whole;
      }
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
      if (!m[2]) return s;
      const r = core(m[2].replace(/\s+/g, ' '), depth);
      if (r == null) { if (depth === 0 && missed.size < 3000 && /\p{L}{2}/u.test(m[2])) missed.add(m[2]); return s; }
      return m[1] + r + m[3];
    }
    return { piece, missed: () => [...missed] };
  }

  if (typeof module !== 'undefined' && module.exports) { module.exports = { createTranslator, LANGS, LOCALES }; return; }

  const doc = root.document;
  function initialLang() {
    try {
      const q = new URLSearchParams(root.location.search).get('lang');
      if (LANGS.includes(q)) { root.localStorage.setItem(STORE_KEY, q); return q; }
      const saved = root.localStorage.getItem(STORE_KEY);
      if (LANGS.includes(saved)) return saved;
    } catch (_) { /* depolama kapalıysa sunucunun varsayılanı */ }
    const fromServer = doc && doc.documentElement && doc.documentElement.getAttribute && doc.documentElement.getAttribute('lang');
    return LANGS.includes(fromServer) ? fromServer : 'tr';
  }
  const lang = initialLang();
  const translator = createTranslator(root.I18N_EN);

  root.I18N = {
    lang, locale: LOCALES[lang],
    // Ekran metni: yalnızca arayüz İngilizceyken çevrilir.
    tr: (text) => (lang === 'en' ? translator.piece(text) : text),
    // Üretilen içerik (şablon mail, simülasyon yanıtı): arayüz dilinden bağımsız, istenen dile çevrilir.
    content: (text, to) => (to === 'en' ? translator.piece(text) : text),
    set(next) {
      if (!LANGS.includes(next) || next === lang) return;
      try { root.localStorage.setItem(STORE_KEY, next); } catch (_) { /* yok say */ }
      const url = new URL(root.location.href);
      url.searchParams.delete('lang');
      root.location.replace(url.toString());
    },
    // Geliştirme yardımcısı: ekranda görülüp sözlükte karşılığı bulunmayan metinler.
    missing: () => translator.missed()
  };
  // Menüdeki TR/EN düğmelerinde seçili dili işaretler.
  if (doc && doc.addEventListener) {
    doc.addEventListener('DOMContentLoaded', () => {
      for (const button of doc.querySelectorAll('.lang-switch [data-lang]')) button.classList.toggle('active', button.getAttribute('data-lang') === lang);
    });
  }
  if (doc && doc.documentElement && doc.documentElement.setAttribute) doc.documentElement.setAttribute('lang', lang);
  if (lang !== 'en' || !doc || typeof root.MutationObserver !== 'function') return;

  const ATTRS = ['placeholder', 'title', 'aria-label'];
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT']);
  const produced = new Set(); // bu dosyanın yazdığı metinler: yeniden çevrilmez
  const remember = (s) => { if (produced.size > 20000) produced.clear(); produced.add(s); };
  const excluded = (el) => {
    for (; el && el.nodeType === 1; el = el.parentNode) {
      if (SKIP_TAGS.has(el.tagName) || el.hasAttribute('data-no-i18n') || el.isContentEditable) return true;
    }
    return false;
  };
  // Metin kutusunun içeriği kullanıcının yazdığıdır ve çevrilmez; ipucu yazısı (placeholder) ise arayüzdür.
  const attrsExcluded = (el) => (el.tagName === 'TEXTAREA' ? el.hasAttribute('data-no-i18n') || excluded(el.parentNode) : excluded(el));
  function textNode(node) {
    const value = node.nodeValue;
    if (!value || produced.has(value) || !/\p{L}{2}|%\s?\d/u.test(value)) return;
    const out = translator.piece(value);
    if (out === value) return;
    const parent = node.parentNode;
    // value'su olmayan <option>'ın değeri metnidir; çeviri kaydedilen değeri değiştirmesin.
    if (parent && parent.tagName === 'OPTION' && !parent.hasAttribute('value')) parent.setAttribute('value', value.trim());
    remember(out);
    node.nodeValue = out;
  }
  function attributes(el) {
    for (const name of ATTRS) {
      const value = el.getAttribute(name);
      if (!value || produced.has(value)) continue;
      const out = translator.piece(value);
      if (out !== value) { remember(out); el.setAttribute(name, out); }
    }
  }
  function walk(node) {
    if (node.nodeType === 3) return textNode(node);
    if (node.nodeType !== 1) return;
    if (node.tagName === 'TEXTAREA' && !node.hasAttribute('data-no-i18n')) attributes(node);
    if (SKIP_TAGS.has(node.tagName) || node.hasAttribute('data-no-i18n') || node.isContentEditable) return;
    attributes(node);
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
  }
  new root.MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'childList') { if (!excluded(r.target)) r.addedNodes.forEach(walk); }
      else if (r.type === 'characterData') { if (!excluded(r.target.parentNode)) textNode(r.target); }
      else if (!attrsExcluded(r.target)) attributes(r.target);
    }
  }).observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  walk(doc.documentElement);

  for (const name of ['confirm', 'alert', 'prompt']) {
    const original = root[name];
    if (typeof original !== 'function') continue;
    root[name] = function (message, ...rest) { return original.call(root, translator.piece(message), ...rest); };
  }
})(typeof window !== 'undefined' ? window : globalThis);
