// Satın alma potansiyeli skorunun demosu: sentetik veri üretir, geriye dönük testi çalıştırır, en yüksek skorlu
// adayları gerekçeleriyle yazdırır. Veri uydurmadır; sonuçlar yöntemin çalıştığını gösterir, gerçek bir şirketin
// sonuçlarını değil.   Kullanım: node scripts/potential-demo.js [tohum] [işletme sayısı]
const { generate, TYPES } = require('../potential/synthetic');
const { backtest } = require('../potential/backtest');
const { fit } = require('../potential/model');
const { discover, listSource, planFor } = require('../potential/discovery');
const { run } = require('../potential/pipeline');

const seed = Number(process.argv[2]) || 1;
const count = Number(process.argv[3]) || 4000;
const pct = (x) => `%${(x * 100).toFixed(1)}`;
const tl = (n) => `₺${Math.round(n).toLocaleString('tr-TR')}`;

const data = generate({ seed, count });
const r = backtest({ businesses: data.businesses, orders: data.orders, asOf: '2026-01', labels: TYPES });

console.log(`SENTETİK VERİ (tohum ${seed}): ${data.businesses.length} işletme, ${data.orders.length.toLocaleString('tr-TR')} sipariş satırı`);
console.log(`Model ${r.as_of} öncesindeki ${r.trained_on_customers} müşteriyle kuruldu.`);
console.log(`Aday: ${r.candidates} işletme; sonraki ${r.horizon_months} ayda müşteri olan: ${r.positives} (${pct(r.base_rate)})\n`);
console.log('Dilim      Aday  İsabet  İsabet oranı  Yakalanan müşteri  Rastgeleye göre  Yakalanan hacim');
for (const s of r.slices) {
  console.log(`İlk ${pct(s.fraction).padEnd(6)} ${String(s.candidates).padStart(4)}  ${String(s.hits).padStart(6)}  ${pct(s.hit_rate).padStart(12)}  ${pct(s.capture).padStart(17)}  ${`${s.lift.toFixed(1)} kat`.padStart(15)}  ${pct(s.value_capture).padStart(15)}`);
}
console.log('\nEn yüksek skorlu 5 aday:');
for (const x of r.ranked.slice(0, 5)) {
  console.log(`\n${x.business.name} · ${x.business.city} · skor ${x.score} (hacim ${x.volume_score}, uyum ${x.fit_score}) · beklenen yıllık ${tl(x.expected_annual)} · güven ${x.confidence}`);
  for (const line of x.reasons) console.log(`  - ${line}`);
}

// ── Keşif → skor → segment → yönlendirme (bugünkü veriyle) ──
(async () => {
  const model = fit({ businesses: data.businesses, orders: data.orders, asOf: '2027-01', labels: TYPES });
  const customers = data.businesses.filter((b) => model.isCustomer(b));
  const { prospects, stats } = await discover({ sources: [listSource('sentetik pazar', data.businesses)], customers, limitPerSearch: 2000,
    plan: planFor(['otel', 'restoran', 'yemek_sirketi', 'hastane'], ['İzmir', 'Manisa', 'Aydın']) });
  const reps = [{ name: 'Temsilci A', region: 'İzmir' }, { name: 'Temsilci B', region: 'Manisa, Aydın' }];
  const out = run({ model, prospects, reps, repRule: 'region', labels: TYPES });
  console.log(`\n\nKEŞİF VE YÖNLENDİRME: ${stats.searches} tarama, ${stats.found} sonuç, ${stats.existing_customers} mevcut müşteri elendi, ${stats.new} yeni aday`);
  console.log('Öncelik  Aday  Hepsi müşteri olursa yıllık  Olasılıkla ağırlıklı yıllık');
  for (const k of ['A', 'B', 'C']) { const g = out.summary.by_priority[k]; if (g) console.log(`${k.padEnd(8)} ${String(g.count).padStart(4)}  ${tl(g.expected_annual).padStart(26)}  ${tl(g.expected_value).padStart(27)}`); }
  console.log('Temsilci başına aday: ' + Object.entries(out.summary.by_rep).map(([n, g]) => `${n} ${g.count}`).join(', '));
  console.log('İlk 3 aday: ' + out.rows.slice(0, 3).map((r) => `${r.name} (${r.city}, ${r.segment}, skor ${r.score}, ${r.rep})`).join('; '));
})();
