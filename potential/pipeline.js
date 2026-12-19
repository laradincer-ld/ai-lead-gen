// Uçtan uca hat: keşfedilen adayları skorlar, segmente ayırır, satış temsilcisine yönlendirir ve CRM'in içe
// aktarabileceği bir tablo üretir. Kişi ve e-posta içermez; mail gönderimi bu hattın parçası değildir.
//
//   run({ model, prospects, reps, repRule }) → { rows, summary }
// Segment: tür + büyüklük dilimi; öncelik: A (skor ≥ 75), B (50–74), C (< 50). Eşikler seçenektir.
const rules = require('../public/rules.js'); // temsilci atama kuralı uygulamayla ortaktır

const SIZE_LABEL = { small: 'küçük', mid: 'orta', large: 'büyük', unknown: 'büyüklük bilinmiyor' };

// Büyüklük dilimi: adayların kendi içindeki üçte birlik dilimler (tür bazında).
function sizeBands(prospects) {
  const caps = {};
  for (const p of prospects) if (p.capacity > 0) (caps[p.type] = caps[p.type] || []).push(p.capacity);
  const cuts = Object.fromEntries(Object.entries(caps).map(([t, xs]) => {
    const s = xs.sort((a, b) => a - b);
    return [t, [s[Math.floor(s.length / 3)], s[Math.floor(2 * s.length / 3)]]];
  }));
  return (p) => (!(p.capacity > 0) || !cuts[p.type] ? 'unknown' : p.capacity <= cuts[p.type][0] ? 'small' : p.capacity <= cuts[p.type][1] ? 'mid' : 'large');
}

function run({ model, prospects, reps = [], repRule = 'region', labels = {}, thresholds = { A: 75, B: 50 }, fallbackRep = 'Atanmadı' }) {
  const label = (type) => (labels[type] && labels[type].label) || type;
  const band = sizeBands(prospects);
  const scored = prospects.map((p) => ({ p, s: model.score(p) })).sort((a, b) => b.s.score - a.s.score || b.s.expected_value - a.s.expected_value);
  const assigned = [];
  const rows = scored.map(({ p, s }, i) => {
    const priority = s.score >= thresholds.A ? 'A' : s.score >= thresholds.B ? 'B' : 'C';
    // Atama kuralı uygulamadaki yanıt atamasıyla aynıdır (bölge, sektör ya da eşit dağıtım).
    const lead = { id: p.id, city: p.city, address: [p.district, p.address].filter(Boolean).join(' '), sector: label(p.type) };
    const a = rules.assignRepFor(lead, reps, assigned, { rule: repRule, fallbackName: fallbackRep });
    assigned.push({ id: p.id, assigned_rep: a.name });
    return {
      rank: i + 1, id: p.id, name: p.name, type: p.type, type_label: label(p.type), city: p.city, district: p.district, domain: p.domain,
      capacity: p.capacity, chain: p.chain, segment: `${label(p.type)} · ${SIZE_LABEL[band(p)]}`, priority,
      score: s.score, volume_score: s.volume_score, fit_score: s.fit_score, expected_monthly: s.expected_monthly, expected_annual: s.expected_annual,
      expected_value: s.expected_value, product_groups: s.product_groups.map((g) => g.name), confidence: s.confidence, reasons: s.reasons,
      rep: a.name, rep_reason: a.reason.replace(/atanmış yanıt/g, 'atanmış aday'), sources: p.sources || [], found_at: p.found_at || null,
      feedback: null // satış temsilcisi dolduracak: 'worth' | 'not_worth'
    };
  });
  const group = (key) => {
    const out = {};
    for (const r of rows) {
      const g = (out[r[key]] = out[r[key]] || { count: 0, expected_annual: 0, expected_value: 0 });
      g.count++; g.expected_annual += r.expected_annual; g.expected_value += r.expected_value;
    }
    return out;
  };
  return { rows, summary: { prospects: rows.length, by_priority: group('priority'), by_segment: group('segment'), by_rep: group('rep'),
    expected_annual: rows.reduce((n, r) => n + r.expected_annual, 0), expected_value: rows.reduce((n, r) => n + r.expected_value, 0) } };
}

// CSV çıktısı (CRM'e içe aktarım için). Formül olarak yorumlanabilecek hücrelerin başına ' konur.
const COLUMNS = [['rank', 'Sıra'], ['name', 'İşletme'], ['type_label', 'Tür'], ['city', 'İl'], ['district', 'İlçe'], ['domain', 'Alan adı'], ['capacity', 'Büyüklük'],
  ['segment', 'Segment'], ['priority', 'Öncelik'], ['score', 'Skor'], ['expected_annual', 'Beklenen yıllık hacim (TL)'], ['product_groups', 'Olası ürün grupları'],
  ['confidence', 'Güven'], ['rep', 'Temsilci'], ['reasons', 'Gerekçe']];
function toCsv(rows) {
  const cell = (v) => {
    let s = Array.isArray(v) ? v.join(' | ') : v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [COLUMNS.map((c) => cell(c[1])).join(';'), ...rows.map((r) => COLUMNS.map((c) => cell(r[c[0]])).join(';'))].join('\n');
}

module.exports = { run, toCsv };
