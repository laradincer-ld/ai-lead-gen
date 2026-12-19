// Satın alma potansiyeli skoru, sentetik veri üreticisi ve geriye dönük test (potential/). Sunucu gerektirmez.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generate, TYPES } = require('../potential/synthetic');
const { fit } = require('../potential/model');
const { backtest } = require('../potential/backtest');

const AS_OF = '2026-01';
const data = generate({ seed: 3, count: 3000 });

describe('sentetik veri', () => {
  it('aynı tohum aynı veriyi, farklı tohum farklı veriyi üretir', () => {
    const again = generate({ seed: 3, count: 3000 });
    assert.deepEqual(again.businesses.slice(0, 50), data.businesses.slice(0, 50));
    assert.equal(again.orders.length, data.orders.length);
    assert.notEqual(generate({ seed: 4, count: 3000 }).orders.length, data.orders.length);
  });

  it('işletme adları uydurmadır, bazı büyüklükler bilinmez, siparişler yalnızca müşteri olunan aydan sonra başlar', () => {
    assert.ok(data.businesses.every((b) => /^\S.* \d{5}$/.test(b.name) && TYPES[b.type]));
    const missing = data.businesses.filter((b) => b.capacity == null).length / data.businesses.length;
    assert.ok(missing > 0.1 && missing < 0.3, `büyüklüğü bilinmeyen oranı ${missing}`);
    for (const o of data.orders.slice(0, 2000)) {
      assert.ok(o.value > 0);
      assert.ok(o.month >= data.truth[o.business_id].acquired_month, 'müşteri olmadan önce sipariş yok');
    }
  });
});

describe('satın alma potansiyeli skoru', () => {
  const model = fit({ businesses: data.businesses, orders: data.orders, asOf: AS_OF, labels: TYPES });
  const prospect = (over) => ({ id: 900001, type: 'otel', city: 'İzmir', capacity: 80, chain: false, ...over });

  it('yalnızca kesim tarihinden önceki siparişleri görür', () => {
    const before = data.orders.filter((o) => o.month < AS_OF);
    const trimmed = fit({ businesses: data.businesses, orders: before, asOf: AS_OF, labels: TYPES });
    assert.deepEqual(model.summary, trimmed.summary, 'kesimden sonraki siparişler modeli değiştirmez');
    assert.deepEqual(model.score(prospect()), trimmed.score(prospect()));
  });

  it('skor 0–100 arasındadır; büyük işletme küçükten, sık müşteri olan tür seyrek olandan yüksek skor alır', () => {
    for (const b of data.businesses.slice(0, 300)) { const s = model.score(b).score; assert.ok(s >= 0 && s <= 100, `skor ${s}`); }
    assert.ok(model.score(prospect({ capacity: 300 })).score > model.score(prospect({ capacity: 15 })).score);
    assert.ok(model.score(prospect({ capacity: 300 })).expected_annual > model.score(prospect({ capacity: 15 })).expected_annual);
    assert.ok(model.score(prospect({ type: 'yemek_sirketi', capacity: 1500 })).fit_score > model.score(prospect({ type: 'ofis', capacity: 120 })).fit_score);
  });

  it('gömülü örüntüyü geri bulur: kapasite birimi başına sipariş tahmini gerçeğin yakınındadır', () => {
    for (const [type, t] of Object.entries(TYPES)) {
      const learned = model.summary.types[type].rate_per_capacity;
      assert.ok(learned > t.rate * 0.6 && learned < t.rate * 1.6, `${type}: öğrenilen ${learned}, gerçek ${t.rate}`);
    }
  });

  it('her skorun okunabilir bir gerekçesi vardır ve gerekçe skorun dayandığı sayıları taşır', () => {
    const s = model.score(prospect());
    assert.ok(s.reasons.length >= 3);
    assert.match(s.reasons[0], /Otel, 80 oda/);
    assert.match(s.reasons.join(' '), /İzmir ilinde bilinen \d+ otel işletmesinin \d+ tanesi müşteri/);
    assert.match(s.reasons.join(' '), /Olası ürün grupları: Süt ve süt ürünleri/);
    assert.ok(Math.abs(s.expected_annual - s.expected_monthly * 12) <= 12, 'yıllık hacim aylığın 12 katıdır (yuvarlama payıyla)');
    assert.ok(['yüksek', 'orta', 'düşük'].includes(s.confidence));
  });

  it('büyüklük bilinmiyorsa benzer müşterilerin ortalamasına düşer ve bunu söyler', () => {
    const s = model.score(prospect({ capacity: null }));
    assert.match(s.reasons[0], /büyüklük bilgisi yok/);
    assert.ok(s.expected_monthly > 0);
  });

  it('hiç görülmemiş bir türde çökmez; düşük güvenle genel ortalamayı kullanır', () => {
    const s = model.score(prospect({ type: 'stadyum', capacity: 5000 }));
    assert.match(s.reasons[0], /henüz müşteri yok/);
    assert.equal(s.confidence, 'düşük');
    assert.ok(Number.isFinite(s.score));
  });

  it('yalnızca müşteri listesi verilirse (müşteri olmayanlar yoksa) uyum hesaplanmaz, skor hacme dayanır', () => {
    const custOnly = data.businesses.filter((b) => model.isCustomer(b));
    const m = fit({ businesses: custOnly, orders: data.orders, asOf: AS_OF, labels: TYPES });
    const s = m.score(prospect());
    assert.equal(m.summary.has_universe, false);
    assert.deepEqual([s.fit_score, s.propensity, s.score], [null, null, s.volume_score]);
    assert.match(s.reasons.join(' '), /uyum oranı hesaplanamadı/);
  });

  it('veri hiç yokken de çökmez', () => {
    const empty = fit({ businesses: [], orders: [], asOf: AS_OF });
    const s = empty.score(prospect());
    assert.deepEqual([s.score, s.expected_annual, s.fit_score], [0, 0, null]);
  });
});

describe('geriye dönük test', () => {
  const r = backtest({ businesses: data.businesses, orders: data.orders, asOf: AS_OF, labels: TYPES });

  it('adaylar kesim tarihinde müşteri olmayanlardır; isabetler sonraki 12 ayda müşteri olanlardır', () => {
    const acquired = (b) => data.truth[b.id].acquired_month;
    const expectedCandidates = data.businesses.filter((b) => !(acquired(b) && acquired(b) < AS_OF)).length;
    const expectedPositives = data.businesses.filter((b) => acquired(b) && acquired(b) >= AS_OF && acquired(b) < '2027-01').length;
    assert.deepEqual([r.candidates, r.positives], [expectedCandidates, expectedPositives]);
    assert.ok(r.positives > 50, 'test için yeterli isabet var');
  });

  it('skor rastgele seçimden belirgin biçimde iyidir ve sıralama tutarlıdır', () => {
    const [top10, top20] = r.slices;
    assert.ok(top10.lift >= 1.8, `ilk %10 için rastgeleye göre ${top10.lift.toFixed(2)} kat`);
    assert.ok(top20.lift >= 1.5, `ilk %20 için ${top20.lift.toFixed(2)} kat`);
    assert.ok(top10.hit_rate > r.base_rate * 1.8);
    assert.ok(top20.capture > top10.capture && top20.capture <= 1);
    assert.ok(top10.value_capture > top10.capture, 'yüksek hacimli müşteriler öne gelir');
    for (let i = 1; i < r.ranked.length; i++) assert.ok(r.ranked[i - 1].score >= r.ranked[i].score);
  });

  it('gerçek olasılığa göre yapılabilecek en iyi sıralamanın makul bir kısmına ulaşır', () => {
    // Üretici her işletmenin gerçek müşteri olma olasılığını bilir; ona göre sıralama üst sınırdır.
    const cands = data.businesses.filter((b) => !r.model.isCustomer(b));
    const won = (b) => { const a = data.truth[b.id].acquired_month; return a && a >= AS_OF && a < '2027-01'; };
    const n = Math.round(cands.length * 0.1);
    const oracle = [...cands].sort((a, b) => data.truth[b.id].propensity - data.truth[a.id].propensity).slice(0, n).filter(won).length;
    assert.ok(r.slices[0].hits >= oracle * 0.6, `model ${r.slices[0].hits}, üst sınır ${oracle}`);
  });
});
