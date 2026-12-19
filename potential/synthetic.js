// Sentetik kurumsal müşteri ve sipariş verisi üretir (otel, restoran, yemek şirketi…). GERÇEK VERİ DEĞİLDİR:
// işletme adları, oranlar ve tutarlar uydurmadır; hiçbir şirketin gerçek dağılımını yansıtmaz. Amaç, satın alma
// potansiyeli skorunu ve geriye dönük testi gerçek veri gelmeden geliştirebilmek ve demoda akışı gösterebilmektir.
//
// Üretici veriye bilinen bir örüntü gömer (hangi tür, şehir ve büyüklük daha sık müşteri oluyor ve ne kadar
// sipariş veriyor); skor modelinin bu örüntüyü geri bulup bulmadığı testlerde ölçülür. Aynı tohum (seed) her
// çalıştırmada aynı veriyi verir.

// Küçük, tohumlu rastgele sayı üreteci (mulberry32): Math.random tohumlanamadığı için.
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return {
    next, normal,
    lognormal: (median, sigma) => median * Math.exp(sigma * normal()),
    pick: (items) => items[Math.floor(next() * items.length)],
    weighted: (pairs) => { // [[değer, ağırlık], …]
      const total = pairs.reduce((n, p) => n + p[1], 0);
      let x = next() * total;
      for (const [value, w] of pairs) { x -= w; if (x <= 0) return value; }
      return pairs[pairs.length - 1][0];
    }
  };
}

const GROUPS = ['Süt ve süt ürünleri', 'Et ve şarküteri', 'İçecek', 'Dondurulmuş'];

// İşletme türleri. capacity: büyüklük ölçüsü ve tipik değeri; rate: kapasite birimi başına aylık sipariş (TL);
// base: üç yıl içinde müşteri olma olasılığının taban değeri; mix: ürün gruplarına dağılım; share: pazardaki payı.
const TYPES = {
  otel:          { label: 'Otel',          unit: 'oda',               cap: 60,   rate: 900, base: 0.30, share: 12, mix: [4, 3, 2, 1] },
  restoran:      { label: 'Restoran',      unit: 'kişilik kapasite',  cap: 80,   rate: 450, base: 0.18, share: 28, mix: [2, 5, 1, 2] },
  kafe:          { label: 'Kafe',          unit: 'kişilik kapasite',  cap: 40,   rate: 300, base: 0.08, share: 25, mix: [6, 1, 2, 1] },
  yemek_sirketi: { label: 'Yemek şirketi', unit: 'günlük öğün',       cap: 1500, rate: 60,  base: 0.35, share: 6,  mix: [3, 4, 1, 2] },
  ofis:          { label: 'Ofis',          unit: 'çalışan',           cap: 120,  rate: 80,  base: 0.05, share: 17, mix: [4, 1, 4, 1] },
  okul:          { label: 'Okul',          unit: 'öğrenci',           cap: 500,  rate: 35,  base: 0.12, share: 8,  mix: [6, 2, 1, 1] },
  hastane:       { label: 'Hastane',       unit: 'yatak',             cap: 150,  rate: 500, base: 0.20, share: 4,  mix: [4, 3, 1, 2] }
};

// Şehirler: pazardaki pay ve müşteri olma olasılığına etkisi (merkeze yakın şehirlerde daha yüksek varsayıldı).
const CITIES = [['İzmir', 22, 1.4], ['Manisa', 6, 1.3], ['Aydın', 6, 1.1], ['Antalya', 12, 1.0], ['İstanbul', 30, 0.9], ['Bursa', 9, 0.9], ['Ankara', 15, 0.8]];
const COASTAL = new Set(['İzmir', 'Aydın', 'Antalya']);

const monthName = (start, i) => {
  const [y, m] = start.split('-').map(Number);
  const k = y * 12 + (m - 1) + i;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
};
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Dönen: { businesses: [{ id, name, type, city, capacity|null, chain }], orders: [{ business_id, month, value, group }], truth }
// truth yalnızca testler içindir (gerçek olasılık ve müşteri olunan ay); modele verilmez.
function generate({ seed = 1, count = 4000, start = '2024-01', months = 36, missingCapacity = 0.2 } = {}) {
  const r = rng(seed);
  const businesses = [], orders = [], truth = {};
  const typeWeights = Object.entries(TYPES).map(([k, t]) => [k, t.share]);
  for (let i = 1; i <= count; i++) {
    const type = r.weighted(typeWeights);
    const t = TYPES[type];
    const [city, , cityFactor] = r.weighted(CITIES.map((c) => [c, c[1]]));
    const capacity = Math.max(5, Math.round(r.lognormal(t.cap, 0.6)));
    const chain = r.next() < 0.15;
    // Müşteri olma olasılığı: tür × şehir × büyüklük × zincir.
    const p = clamp(t.base * cityFactor * clamp(Math.sqrt(capacity / t.cap), 0.5, 2) * (chain ? 1.3 : 1), 0, 0.9);
    const becomes = r.next() < p;
    const acquired = becomes ? Math.floor(r.next() * months) : null;
    const known = r.next() >= missingCapacity; // bazı işletmelerin büyüklüğü bilinmez (gerçek hayattaki gibi)
    businesses.push({ id: i, name: `${t.label} ${String(i).padStart(5, '0')}`, type, city, capacity: known ? capacity : null, chain });
    truth[i] = { propensity: p, acquired_month: acquired == null ? null : monthName(start, acquired), capacity };
    if (!becomes) continue;
    const level = t.rate * capacity * r.lognormal(1, 0.4) * (chain ? 1.25 : 1); // işletmenin aylık sipariş düzeyi
    for (let m = acquired; m < months; m++) {
      const cal = (Number(start.split('-')[1]) - 1 + m) % 12; // 0 = Ocak
      const summer = cal >= 5 && cal <= 8;
      const season = type === 'okul' ? (summer ? 0.1 : 1.1) : type === 'otel' && COASTAL.has(city) ? (summer ? 1.5 : 0.8) : 1;
      const total = level * season * r.lognormal(1, 0.2);
      const mixTotal = t.mix.reduce((a, b) => a + b, 0);
      t.mix.forEach((w, g) => {
        const value = Math.round(total * (w / mixTotal) * r.lognormal(1, 0.15));
        if (value > 0) orders.push({ business_id: i, month: monthName(start, m), value, group: GROUPS[g] });
      });
    }
  }
  return { businesses, orders, truth };
}

module.exports = { generate, rng, TYPES, GROUPS, monthName };
