// Satın alma potansiyeli skoru. Mevcut müşterilerin sipariş geçmişinden iki şey öğrenir ve yeni bir işletmeye uygular:
//   1. Hacim: bu tür ve büyüklükte bir işletme müşteri olursa ayda ne kadar sipariş verir?
//   2. Uyum: bu tür, şehir ve büyüklükteki işletmelerin ne kadarı bugüne kadar müşteri oldu?
// Skor (0–100) ikisinin ağırlıklı birleşimidir ve her skorun okunabilir bir gerekçesi vardır. Bilerek sade ve
// açıklanabilir tutuldu (ortalamalar, oranlar, küçük gruplarda genele doğru çekme): satış ekibi "neden 82?"
// sorusunun cevabını görebilmeli. Ağ, veritabanı ya da model çağrısı kullanmaz; girdisi iki düz listedir.
//
//   businesses: [{ id, type, city, capacity|null, chain }]   bilinen bütün işletmeler (müşteri olan ve olmayan)
//   orders:     [{ business_id, month: 'YYYY-AA', value, group }]
// Müşteri, `asOf` ayından önce en az bir siparişi olan işletmedir. `asOf` ve sonrasındaki siparişler görülmez
// (geriye dönük testte geleceğin sızmaması için).

const monthIndex = (m) => { const [y, mo] = String(m).split('-').map(Number); return y * 12 + (mo - 1); };
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
const median = (xs) => quantile([...xs].sort((a, b) => a - b), 0.5);
const tl = (n) => `₺${Math.round(n).toLocaleString('tr-TR')}`;
const pct = (x) => `%${(x * 100).toLocaleString('tr-TR', { maximumFractionDigits: x < 0.1 ? 1 : 0 })}`;

// Küçük gruplarda gözlenen değer genel değere doğru çekilir: n gözlem, k kadar "genel" gözlemle harmanlanır.
const shrink = (n, value, prior, k) => (n * value + k * prior) / (n + k);

function fit({ businesses, orders, asOf, k = 5, weights = { volume: 0.6, fit: 0.4 }, windowMonths = 12, labels = {} }) {
  const cut = monthIndex(asOf);
  const label = (type) => (labels[type] && labels[type].label) || type;
  const unit = (type) => (labels[type] && labels[type].unit) || 'kapasite birimi';

  // ── Müşteriler ve son dönemdeki aylık sipariş düzeyleri ──
  const hist = new Map();
  for (const o of orders) {
    const mi = monthIndex(o.month);
    if (mi >= cut) continue;
    let h = hist.get(o.business_id);
    if (!h) hist.set(o.business_id, h = { total: 0, months: new Set(), groups: {} });
    if (mi < cut - windowMonths) continue; // müşteri sayılır ama eski sipariş hacme katılmaz
    h.total += Number(o.value) || 0;
    h.months.add(mi);
    h.groups[o.group] = (h.groups[o.group] || 0) + (Number(o.value) || 0);
  }
  const isCustomer = (b) => hist.has(b.id);
  const monthlyOf = (b) => { const h = hist.get(b.id); return h && h.months.size ? h.total / h.months.size : null; };

  // ── Hacim modeli ──
  const types = {}, segs = {};
  const typeOf = (t) => (types[t] = types[t] || { monthly: [], perCap: [], caps: [], groups: {}, u: 0, c: 0, band: {}, chain: { u: [0, 0], c: [0, 0] } });
  const segOf = (b) => (segs[`${b.type}|${b.city}`] = segs[`${b.type}|${b.city}`] || { monthly: [], u: 0, c: 0 });
  for (const b of businesses) {
    const t = typeOf(b.type), s = segOf(b);
    t.u++; s.u++;
    if (b.capacity > 0) t.caps.push(b.capacity);
    if (!isCustomer(b)) continue;
    t.c++; s.c++;
    const m = monthlyOf(b);
    if (m == null) continue;
    t.monthly.push(m); s.monthly.push(m);
    if (b.capacity > 0) t.perCap.push(m / b.capacity);
    for (const [g, v] of Object.entries(hist.get(b.id).groups)) t.groups[g] = (t.groups[g] || 0) + v;
  }
  const allMonthly = Object.values(types).flatMap((t) => t.monthly);
  const globalMean = mean(allMonthly);
  for (const t of Object.values(types)) {
    t.mean = shrink(t.monthly.length, mean(t.monthly), globalMean, k);
    t.rate = t.perCap.length >= 3 ? median(t.perCap) : null;
    const sorted = [...t.caps].sort((a, b) => a - b);
    t.cuts = [quantile(sorted, 1 / 3), quantile(sorted, 2 / 3)];
  }
  const bandOf = (b) => { const t = types[b.type]; return !(b.capacity > 0) || !t ? 'unknown' : b.capacity <= t.cuts[0] ? 'small' : b.capacity <= t.cuts[1] ? 'mid' : 'large'; };

  const baseMonthly = (b) => {
    const t = types[b.type];
    if (!t) return { value: globalMean, basis: 'global', n: allMonthly.length };
    const s = segs[`${b.type}|${b.city}`];
    const segMean = s && s.monthly.length ? shrink(s.monthly.length, mean(s.monthly), t.mean, k) : t.mean;
    if (b.capacity > 0 && t.rate) return { value: 0.7 * t.rate * b.capacity + 0.3 * segMean, basis: 'capacity', n: t.perCap.length };
    return { value: segMean, basis: s && s.monthly.length ? 'segment' : 'type', n: s && s.monthly.length ? s.monthly.length : t.monthly.length };
  };
  // Zincir etkisi: zincir işletmelerin gerçekleşen / beklenen oranı (genele doğru çekilir).
  const ratios = [[], []];
  for (const b of businesses) { const m = monthlyOf(b); if (m != null) { const e = baseMonthly(b).value; if (e > 0) ratios[b.chain ? 1 : 0].push(m / e); } }
  const chainFactor = ratios.map((xs) => shrink(xs.length, mean(xs) || 1, 1, k * 2));
  const predictMonthly = (b) => { const base = baseMonthly(b); return { ...base, value: base.value * chainFactor[b.chain ? 1 : 0] }; };

  // ── Uyum (müşteri olma oranı) ──
  const U = businesses.length, C = businesses.filter(isCustomer).length;
  const hasUniverse = U > C && C > 0; // müşteri olmayan işletmeler de verildiyse oran hesaplanabilir
  for (const b of businesses) {
    const t = types[b.type], band = bandOf(b), cust = isCustomer(b);
    const bd = (t.band[band] = t.band[band] || { u: 0, c: 0 });
    bd.u++; t.chain.u[b.chain ? 1 : 0]++;
    if (cust) { bd.c++; t.chain.c[b.chain ? 1 : 0]++; }
  }
  const pAll = U ? C / U : 0;
  const propensity = (b) => {
    const t = types[b.type];
    if (!hasUniverse) return null;
    if (!t) return { p: pAll, pType: pAll, seg: null };
    const pType = shrink(t.u, t.u ? t.c / t.u : 0, pAll, k);
    const s = segs[`${b.type}|${b.city}`];
    const pSeg = s ? shrink(s.u, s.c / s.u, pType, k) : pType;
    const bd = t.band[bandOf(b)];
    const fBand = bd && pType > 0 ? shrink(bd.u, bd.c / bd.u, pType, k * 2) / pType : 1;
    const ci = b.chain ? 1 : 0;
    const fChain = t.chain.u[ci] && pType > 0 ? shrink(t.chain.u[ci], t.chain.c[ci] / t.chain.u[ci], pType, k * 2) / pType : 1;
    return { p: Math.min(0.99, pSeg * fBand * fChain), pType, seg: s || null, fBand };
  };
  const pRef = hasUniverse ? quantile(businesses.map((b) => propensity(b).p).sort((a, b) => a - b), 0.95) || pAll : null;

  const annualSorted = allMonthly.map((m) => m * 12).sort((a, b) => a - b);
  const percentile = (x) => { // x'in mevcut müşterilerin yıllık hacimleri içindeki yüzdelik sırası (0–1)
    if (!annualSorted.length) return 0;
    let lo = 0, hi = annualSorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (annualSorted[mid] <= x) lo = mid + 1; else hi = mid; }
    return lo / annualSorted.length;
  };

  function score(b) {
    const vol = predictMonthly(b);
    const annual = vol.value * 12;
    const volumeScore = 100 * percentile(annual);
    const pr = propensity(b);
    const fitScore = pr ? 100 * Math.min(1, pRef > 0 ? pr.p / pRef : 0) : null;
    const total = fitScore == null ? volumeScore : weights.volume * volumeScore + weights.fit * fitScore;
    const t = types[b.type];
    const groupTotal = t ? Object.values(t.groups).reduce((a, x) => a + x, 0) : 0;
    const productGroups = t && groupTotal ? Object.entries(t.groups).sort((a, x) => x[1] - a[1]).slice(0, 2).map(([name, v]) => ({ name, share: v / groupTotal })) : [];

    // Gerekçe: skorun dayandığı sayılar, satış ekibinin okuyacağı dille.
    const reasons = [];
    if (!t || !t.monthly.length) reasons.push(`${label(b.type)} türünde henüz müşteri yok; tahmin bütün müşterilerin ortalamasına dayanıyor (güven düşük).`);
    else if (vol.basis === 'capacity') reasons.push(`${label(b.type)}, ${b.capacity.toLocaleString('tr-TR')} ${unit(b.type)}: bu türdeki ${vol.n} müşteride ${unit(b.type)} başına aylık sipariş tipik olarak ${tl(t.rate)}; beklenen aylık hacim ${tl(vol.value)}.`);
    else reasons.push(`${label(b.type)}${vol.basis === 'segment' ? `, ${b.city}` : ''}: büyüklük bilgisi yok; benzer ${vol.n} müşterinin aylık ortalaması ${tl(vol.value)}.`);
    reasons.push(`Beklenen yıllık hacim ${tl(annual)}; mevcut müşterilerin ${pct(percentile(annual))} kadarından yüksek.`);
    if (pr && pr.seg) reasons.push(`${b.city} ilinde bilinen ${pr.seg.u} ${label(b.type).toLocaleLowerCase('tr')} işletmesinin ${pr.seg.c} tanesi müşteri (tür geneli ${pct(pr.pType)}).`);
    if (pr && pr.fBand > 1.15) reasons.push('Bu büyüklükteki işletmeler türünün ortalamasından daha sık müşteri oluyor.');
    if (pr && pr.fBand < 0.85) reasons.push('Bu büyüklükteki işletmeler türünün ortalamasından daha seyrek müşteri oluyor.');
    if (!pr) reasons.push('Müşteri olmayan işletme verisi olmadığı için uyum oranı hesaplanamadı; skor yalnızca hacme dayanıyor.');
    if (b.chain) reasons.push('Zincir işletme.');
    if (productGroups.length) reasons.push(`Olası ürün grupları: ${productGroups.map((g) => `${g.name} (${pct(g.share)})`).join(', ')}.`);
    const support = Math.min(vol.n, pr && pr.seg ? pr.seg.u : vol.n);
    return {
      id: b.id, score: Math.round(total), volume_score: Math.round(volumeScore), fit_score: fitScore == null ? null : Math.round(fitScore),
      expected_monthly: Math.round(vol.value), expected_annual: Math.round(annual), propensity: pr ? pr.p : null,
      expected_value: Math.round(annual * (pr ? pr.p : 1)), // olasılıkla ağırlıklı yıllık hacim
      product_groups: productGroups, reasons,
      // Tür hiç görülmediyse tahmin genel ortalamadır: örnek sayısı ne olursa olsun güven düşüktür.
      confidence: vol.basis === 'global' ? 'düşük' : support >= 30 ? 'yüksek' : support >= 10 ? 'orta' : 'düşük'
    };
  }

  return {
    score, isCustomer,
    rank: (list) => list.map((b) => ({ business: b, ...score(b) })).sort((a, b) => b.score - a.score || b.expected_value - a.expected_value),
    summary: { as_of: asOf, businesses: U, customers: C, has_universe: hasUniverse, base_rate: pAll, mean_monthly: Math.round(globalMean),
      types: Object.fromEntries(Object.entries(types).map(([name, t]) => [name, { businesses: t.u, customers: t.c, mean_monthly: Math.round(t.mean), rate_per_capacity: t.rate == null ? null : Math.round(t.rate) }])) }
  };
}

module.exports = { fit, monthIndex };
