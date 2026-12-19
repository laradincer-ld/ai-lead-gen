// PoC ölçütleri: satış ekibinin adaylara verdiği "görüşmeye değer / değmez" kararlarından ve keşif sayılarından
// hesaplanır. Bunlar teklifte taahhüt edilen ölçütlerdir:
//   - kabul oranı: karar verilen adayların ne kadarı "görüşmeye değer" (genel, öncelik, temsilci ve segment bazında)
//   - çakışma oranı: keşifte bulunan işletmelerin ne kadarı zaten müşteriydi (elenmiş olanlar)
//   - aday başına süre: temsilcinin bir adayı değerlendirme süresinin ortancası
// Karşılaştırma tabanı (bugünkü yöntemin kabul oranı ve aday başına süresi) müşteriden alınır ve elle girilir;
// verilmezse karşılaştırma üretilmez, uydurulmaz.
//
//   rows: pipeline.run çıktısındaki satırlar; feedback: null | { verdict: 'worth'|'not_worth', reason?, seconds? }

const REASONS = ['Zaten müşteri', 'Hedef kitle değil', 'Çok küçük', 'Kapanmış ya da bulunamadı', 'Rakiple sözleşmeli', 'Diğer'];
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function tally(rows) {
  const decided = rows.filter((r) => r.feedback && (r.feedback.verdict === 'worth' || r.feedback.verdict === 'not_worth'));
  const worth = decided.filter((r) => r.feedback.verdict === 'worth');
  return { total: rows.length, decided: decided.length, worth: worth.length, not_worth: decided.length - worth.length,
    acceptance_rate: decided.length ? worth.length / decided.length : null,
    expected_annual_worth: worth.reduce((n, r) => n + (r.expected_annual || 0), 0) };
}
const groupBy = (rows, key) => {
  const out = {};
  for (const r of rows) (out[r[key]] = out[r[key]] || []).push(r);
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, tally(v)]));
};

function metrics(rows, { discovery = null, baseline = null } = {}) {
  const all = tally(rows);
  const seconds = rows.map((r) => r.feedback && Number(r.feedback.seconds)).filter((s) => s > 0 && s < 3600); // bir saati aşan süre "sekme açık kaldı" sayılır
  const reasons = {};
  for (const r of rows) if (r.feedback && r.feedback.verdict === 'not_worth') { const k = r.feedback.reason || 'Belirtilmedi'; reasons[k] = (reasons[k] || 0) + 1; }
  const byPriority = groupBy(rows, 'priority');
  // Skor işe yarıyorsa A önceliğinin kabul oranı C'den yüksek olmalıdır; yeterli karar yoksa hüküm verilmez.
  const a = byPriority.A, c = byPriority.C;
  const enough = a && c && a.decided >= 10 && c.decided >= 10;
  const out = {
    ...all, coverage: all.total ? all.decided / all.total : 0,
    median_seconds: median(seconds), timed: seconds.length,
    by_priority: byPriority, by_rep: groupBy(rows, 'rep'), by_segment: groupBy(rows, 'segment'), not_worth_reasons: reasons,
    score_separates: enough ? a.acceptance_rate > c.acceptance_rate : null,
    overlap_rate: discovery && discovery.found ? discovery.existing_customers / discovery.found : null,
    discovery: discovery ? { searches: discovery.searches, found: discovery.found, existing_customers: discovery.existing_customers, duplicates: discovery.duplicates, new: discovery.new } : null,
    comparison: null
  };
  if (baseline) {
    const rate = Number(baseline.acceptance_rate), mins = Number(baseline.minutes_per_prospect);
    out.comparison = {
      baseline_acceptance_rate: rate >= 0 && rate <= 1 ? rate : null, baseline_minutes: mins > 0 ? mins : null,
      acceptance_change: rate >= 0 && rate <= 1 && all.acceptance_rate != null ? all.acceptance_rate - rate : null,
      // Süre karşılaştırması yalnızca değerlendirme süresini kapsar: adayı bulma süresi ajanda sıfıra yakındır.
      minutes_saved_per_prospect: mins > 0 && out.median_seconds != null ? mins - out.median_seconds / 60 : null
    };
  }
  return out;
}

module.exports = { metrics, REASONS };
