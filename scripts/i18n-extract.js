// Arayüzde görünen Türkçe metinleri kaynaktan çıkarır: index.html'in metin düğümleri ve nitelikleri, app.js /
// profiles.js / rules.js içindeki dizgiler. Şablon dizgilerinde `${...}` yerine {0}, {1} konur; HTML içeren dizgiler
// etiketlerden bölünür. Çıkan liste İngilizce sözlüğün (public/i18n-en.js) anahtarlarıdır.
//   Kullanım: node scripts/i18n-extract.js            → sözlükte olmayan metinleri listeler
//             node scripts/i18n-extract.js --all      → bütün metinleri listeler
// test/i18n.test.js aynı listeyi kullanır: sözlükte karşılığı olmayan yeni metin testi kırar.
const fs = require('fs');
const path = require('path');
const PUBLIC = path.join(__dirname, '..', 'public');
const SCRIPTS = ['app.js', 'profiles.js', 'rules.js'];
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", rarr: '→', larr: '←', hellip: '…', middot: '·', times: '×' };
const decode = (s) => s.replace(/&(#?\w+);/g, (m, name) => (name in ENTITIES ? ENTITIES[name] : /^#\d+$/.test(name) ? String.fromCodePoint(Number(name.slice(1))) : m));
const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;
const CODE = /this\.|\);|=>|&&|\|\||function|\bconst\b|\.log\(|document\./;

// JS kaynağındaki dizgileri verir; iç içe şablonların içindeki dizgiler de ayrı ayrı çıkar.
function jsStrings(src) {
  const out = [];
  const n = src.length;
  function quoted(i) {
    const q = src[i];
    let j = i + 1, buf = '';
    while (j < n && src[j] !== q) {
      if (src[j] === '\\') { buf += src[j + 1] === 'n' ? '\n' : src[j + 1]; j += 2; continue; }
      if (src[j] === '\n') return i + 1; // dizgi değil (ör. kesme işareti)
      buf += src[j]; j++;
    }
    out.push(buf);
    return j + 1;
  }
  let expression;
  function template(i) {
    let buf = '', k = 0;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { buf += src[i + 1] === 'n' ? '\n' : src[i + 1]; i += 2; continue; }
      if (c === '`') { out.push(buf); return i + 1; }
      if (c === '$' && src[i + 1] === '{') { buf += `{${k++}}`; i = expression(i + 2); continue; }
      buf += c; i++;
    }
    return i;
  }
  // Düzenli ifade sabiti: içindeki tırnaklar dizgi başlangıcı sanılmasın diye atlanır. Bölme işaretinden, kendinden
  // önceki anlamlı karaktere bakarak ayrılır.
  function regexEnd(i) {
    let k = i - 1;
    while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k--;
    const before = k < 0 ? '(' : src[k];
    if (!'(,=:[!&|?{};\n'.includes(before) && !/(?:return|typeof)$/.test(src.slice(Math.max(0, k - 6), k + 1))) return -1;
    let inClass = false;
    for (let j = i + 1; j < n; j++) {
      const c = src[j];
      if (c === '\\') { j++; continue; }
      if (c === '\n') return -1;
      if (c === '[') inClass = true; else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) return j + 1;
    }
    return -1;
  }
  function code(i, stopAtBrace) {
    let depth = 1;
    while (i < n) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') { const end = src.indexOf('*/', i); i = end < 0 ? n : end + 2; continue; }
      if (c === '/') { const end = regexEnd(i); if (end > 0) { i = end; continue; } }
      if (c === '`') { i = template(i + 1); continue; }
      if (c === "'" || c === '"') { i = quoted(i); continue; }
      if (stopAtBrace) {
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (!depth) return i + 1; }
      }
      i++;
    }
    return i;
  }
  expression = (i) => code(i, true);
  code(0, false);
  return out;
}

function extract() {
  const found = new Map(); // metin → kaynak dosyalar
  const add = (text, file) => {
    const s = decode(String(text)).replace(/\s+/g, ' ').trim();
    if (!s || !/\p{L}{2}/u.test(s)) return;
    if (!found.has(s)) found.set(s, new Set());
    found.get(s).add(file);
  };
  const markup = (text, file) => {
    for (const m of text.matchAll(/(?:placeholder|title|aria-label|alt)="([^"]*)"/g)) add(m[1], file);
    for (const part of text.split(/<[^>]*>/)) add(part, file);
  };
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '');
  markup(html, 'index.html');
  for (const file of SCRIPTS) {
    for (const s of jsStrings(fs.readFileSync(path.join(PUBLIC, file), 'utf8'))) {
      if (s.includes('<') && s.includes('>')) markup(s, file); else add(s, file);
    }
  }
  const keys = [];
  for (const [text, files] of found) {
    const fromHtml = files.has('index.html');
    if (!fromHtml && !TURKISH.test(text) && !(text.includes(' ') && /^[A-ZÇĞİÖŞÜ{0-9("]/.test(text))) continue; // kod parçaları, anahtarlar
    if ((!fromHtml && CODE.test(text)) || /^[\W\d{}]*$/.test(text)) continue;
    if (files.size === 1 && files.has('rules.js') && !/^[A-ZÇĞİÖŞÜ{0-9]/.test(text)) continue; // sınıflandırma anahtar kelimeleri
    keys.push(text);
  }
  return keys.sort((a, b) => a.localeCompare(b, 'tr'));
}

module.exports = { extract, jsStrings };

if (require.main === module) {
  const dict = require(path.join(PUBLIC, 'i18n-en.js'));
  const all = process.argv.includes('--all');
  const keys = extract().filter((k) => all || !(k in dict));
  console.log(keys.join('\n'));
  console.error(`${keys.length} metin${all ? '' : ' sözlükte yok'}`);
}
