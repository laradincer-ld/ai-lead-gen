// Geriye dönük test: "skor geçen yıl elimizde olsaydı, sonradan müşteri olan işletmeleri öne alır mıydı?"
// Model yalnızca `asOf` ayından önceki siparişlerle kurulur; o tarihte müşteri olmayan işletmeler skorlanır ve
// sonraki `horizonMonths` ay içinde gerçekten müşteri olanlarla karşılaştırılır. Tek bir satış görüşmesi
// yapılmadan skorun işe yarayıp yaramadığını gösterir.
//
// Ölçütler (en yüksek skorlu %10 ve %20 için):
//   capture:        sonradan müşteri olanların ne kadarı bu dilimde
//   lift:           rastgele seçime göre kaç kat (1 = rastgeleyle aynı)
//   hit_rate:       bu dilimdeki adayların ne kadarı müşteri oldu (karşılaştırma: base_rate)
//   value_capture:  sonradan gelen sipariş hacminin ne kadarı bu dilimde
const { fit, monthIndex } = require('./model');

function backtest({ businesses, orders, asOf, horizonMonths = 12, top = [0.1, 0.2], ...options }) {
  const model = fit({ businesses, orders, asOf, ...options });
  const cut = monthIndex(asOf);
  // Her işletmenin ilk sipariş ayı ve test dönemindeki sipariş toplamı.
  const first = new Map(), later = new Map();
  for (const o of orders) {
    const mi = monthIndex(o.month);
    if (!first.has(o.business_id) || mi < first.get(o.business_id)) first.set(o.business_id, mi);
    if (mi >= cut && mi < cut + horizonMonths) later.set(o.business_id, (later.get(o.business_id) || 0) + (Number(o.value) || 0));
  }
  const candidates = businesses.filter((b) => !model.isCustomer(b));
  const won = (b) => first.has(b.id) && first.get(b.id) >= cut && first.get(b.id) < cut + horizonMonths;
  const ranked = model.rank(candidates);
  const positives = ranked.filter((r) => won(r.business)).length;
  const totalValue = ranked.reduce((n, r) => n + (won(r.business) ? later.get(r.business.id) || 0 : 0), 0);
  const baseRate = candidates.length ? positives / candidates.length : 0;
  const slices = top.map((fraction) => {
    const n = Math.max(1, Math.round(candidates.length * fraction));
    const head = ranked.slice(0, n);
    const hits = head.filter((r) => won(r.business)).length;
    const value = head.reduce((s, r) => s + (won(r.business) ? later.get(r.business.id) || 0 : 0), 0);
    const capture = positives ? hits / positives : 0;
    return { fraction, candidates: n, hits, hit_rate: hits / n, capture, lift: fraction > 0 ? capture / (n / candidates.length) : 0, value_capture: totalValue ? value / totalValue : 0 };
  });
  return { as_of: asOf, horizon_months: horizonMonths, trained_on_customers: model.summary.customers, candidates: candidates.length, positives, base_rate: baseRate, slices, ranked, model };
}

module.exports = { backtest };
