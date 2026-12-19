// Toplu aday keşfi: "il × işletme türü" planını bir ya da birden çok kaynakta tarar, sonuçları tek biçime çevirir,
// tekrarları birleştirir ve mevcut müşterileri eler. Kaynaktan bağımsızdır: kaynak, aşağıdaki biçimde sonuç dönen
// bir `search` işlevidir. Hangi dış veri kaynağının kullanılacağı (harita verisi, web araması, rehberler, müşterinin
// kendi listesi) lisans koşullarına bağlı olduğu için bilerek dışarıda bırakıldı.
//
//   kaynak: { name, search: async ({ type, city, limit }) => [{ name, type?, city?, district?, address?, domain?,
//             capacity?, chain?, ref?, url? }] }
//
// Aday firma düzeyindedir (kişi ya da e-posta yoktur):
//   { id, name, type, city, district, address, domain, capacity, chain, sources: [{ name, ref, url }], found_at }

const fold = (s) => String(s || '').toLocaleLowerCase('tr-TR')
  .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c');

// Ad karşılaştırması için: noktalama atılır ve adın SONUNDAKİ şirket ekleri (A.Ş., Ltd. Şti., San. ve Tic. …)
// düşürülür: "Ege Otel A.Ş." ≈ "EGE OTEL". Adın ortasındaki sözcüklere dokunulmaz ("Ege Gıda" ≠ "Ege Turizm").
const LEGAL = new Set(['a', 's', 'as', 'ltd', 'sti', 'limited', 'sirketi', 'sirket', 'anonim', 'san', 'tic', 've', 'sanayi', 'ticaret']);
const nameKey = (name) => {
  const words = fold(name).replace(/[’'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  while (words.length > 1 && LEGAL.has(words[words.length - 1])) words.pop();
  return words.join(' ');
};
const domainKey = (d) => fold(d).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').trim();
const keysOf = (b) => {
  const out = [];
  const d = domainKey(b.domain);
  if (d && /\.[a-z]{2,}$/.test(d)) out.push(`d:${d}`);
  const n = nameKey(b.name);
  if (n) out.push(`n:${n}|${fold(b.city)}`);
  return out;
};

// Bilinen işletmelerin (mevcut müşteriler ya da daha önce bulunan adaylar) anahtar kümesi.
const keySet = (list) => new Set((list || []).flatMap(keysOf));

async function discover({ sources, plan, customers = [], known = [], limitPerSearch = 50, now = () => new Date().toISOString(), nextId = null }) {
  const customerKeys = keySet(customers), knownKeys = keySet(known);
  const byKey = new Map(), prospects = [];
  const stats = { searches: 0, found: 0, invalid: 0, duplicates: 0, existing_customers: 0, already_known: 0, new: 0, by_segment: {}, errors: [] };
  let seq = 0;
  for (const step of plan) {
    for (const source of sources) {
      stats.searches++;
      let rows;
      try { rows = await source.search({ type: step.type, city: step.city, limit: limitPerSearch }); }
      catch (e) { stats.errors.push({ source: source.name, type: step.type, city: step.city, message: String(e.message || e).slice(0, 200) }); continue; } // bir kaynak düşerse diğerleri sürer
      for (const raw of (rows || []).slice(0, limitPerSearch)) {
        stats.found++;
        const b = {
          name: String(raw.name || '').trim().slice(0, 200), type: raw.type || step.type, city: raw.city || step.city,
          district: raw.district || null, address: raw.address || null, domain: domainKey(raw.domain) || null,
          capacity: Number(raw.capacity) > 0 ? Number(raw.capacity) : null, chain: Boolean(raw.chain)
        };
        const keys = keysOf(b);
        if (!b.name || !keys.length) { stats.invalid++; continue; }
        const src = { name: source.name, ref: raw.ref == null ? null : String(raw.ref), url: /^https?:\/\//i.test(raw.url || '') ? raw.url : null };
        const seen = keys.map((k) => byKey.get(k)).find(Boolean);
        if (seen) {
          // Aynı işletme başka bir kaynaktan da geldi: kaynak eklenir, eksik alanlar tamamlanır.
          stats.duplicates++;
          if (!seen.sources.some((s) => s.name === src.name && s.ref === src.ref)) seen.sources.push(src);
          for (const f of ['district', 'address', 'domain', 'capacity']) if (seen[f] == null && b[f] != null) seen[f] = b[f];
          seen.chain = seen.chain || b.chain;
          keysOf(seen).forEach((k) => byKey.set(k, seen));
          continue;
        }
        if (keys.some((k) => customerKeys.has(k))) { stats.existing_customers++; continue; }
        if (keys.some((k) => knownKeys.has(k))) { stats.already_known++; continue; }
        const p = { id: nextId ? nextId() : ++seq, ...b, sources: [src], found_at: now() };
        keys.forEach((k) => byKey.set(k, p));
        prospects.push(p);
        const seg = `${p.type}|${p.city}`;
        stats.by_segment[seg] = (stats.by_segment[seg] || 0) + 1;
      }
    }
  }
  stats.new = prospects.length;
  return { prospects, stats };
}

// Bellekteki bir listeyi kaynak gibi sunar (müşterinin elindeki aday listesi, sentetik veri, testler).
const listSource = (name, list) => ({
  name,
  search: async ({ type, city, limit }) => list.filter((b) => (!type || b.type === type) && (!city || b.city === city)).slice(0, limit)
    .map((b) => ({ ...b, ref: b.ref == null ? b.id : b.ref }))
});

// Türlerin ve illerin çarpımından tarama planı.
const planFor = (types, cities) => cities.flatMap((city) => types.map((type) => ({ type, city })));

module.exports = { discover, listSource, planFor, nameKey, domainKey, keysOf };
