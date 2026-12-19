// Toplu aday keşfi ve skor → segment → yönlendirme hattı (potential/discovery.js, potential/pipeline.js).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generate, TYPES } = require('../potential/synthetic');
const { fit } = require('../potential/model');
const { discover, listSource, planFor, nameKey } = require('../potential/discovery');
const { run, toCsv } = require('../potential/pipeline');

const B = (over) => ({ name: 'Ege Otel', type: 'otel', city: 'İzmir', ...over });

describe('toplu aday keşfi', () => {
  it('ad anahtarı yalnızca sondaki şirket eklerini düşürür', () => {
    assert.equal(nameKey('Ege Otel A.Ş.'), nameKey('EGE OTEL'));
    assert.equal(nameKey('Ege Otel Turizm San. ve Tic. Ltd. Şti.'), 'ege otel turizm');
    assert.notEqual(nameKey('Ege Gıda'), nameKey('Ege Turizm'));
    assert.equal(nameKey('AS Otel'), 'as otel', 'adın başındaki sözcük ek sayılmaz');
    assert.equal(nameKey('A.Ş.'), 'a', 'tek sözcük kalana kadar düşürür, boş anahtar üretmez');
  });

  it('planı her kaynakta tarar; tekrarları birleştirir, mevcut müşterileri ve bilinen adayları eler', async () => {
    const harita = listSource('harita', [
      B({ id: 1, name: 'Ege Otel A.Ş.', capacity: 80 }),
      B({ id: 2, name: 'Körfez Restoran', type: 'restoran', domain: 'https://www.korfez.example/hakkimizda' }),
      B({ id: 3, name: 'Müşteri Otel' }),
      B({ id: 4, name: 'Bilinen Otel' }),
      B({ id: 5, name: 'Ankara Otel', city: 'Ankara' })
    ]);
    const rehber = listSource('rehber', [
      B({ id: 'r1', name: 'EGE OTEL', district: 'Konak', domain: 'egeotel.example' }),
      B({ id: 'r2', name: 'Korfez Lokantası', type: 'restoran', domain: 'korfez.example' }),
      B({ id: 'r3', name: '' })
    ]);
    const { prospects, stats } = await discover({
      sources: [harita, rehber], plan: planFor(['otel', 'restoran'], ['İzmir']),
      customers: [B({ name: 'MÜŞTERİ OTEL LTD. ŞTİ.' })], known: [B({ name: 'Bilinen Otel' })]
    });
    assert.deepEqual(prospects.map((p) => p.name), ['Ege Otel A.Ş.', 'Körfez Restoran']);
    const ege = prospects[0];
    assert.deepEqual([ege.capacity, ege.district, ege.domain], [80, 'Konak', 'egeotel.example'], 'eksik alanlar ikinci kaynaktan tamamlanır');
    assert.deepEqual(ege.sources.map((s) => s.name), ['harita', 'rehber']);
    assert.equal(prospects[1].sources.length, 2, 'adı farklı yazılmış ama alan adı aynı olan işletme birleşir');
    assert.equal(prospects[1].domain, 'korfez.example');
    assert.deepEqual([stats.searches, stats.found, stats.duplicates, stats.existing_customers, stats.already_known, stats.invalid, stats.new], [4, 7, 2, 1, 1, 1, 2]);
    assert.deepEqual(stats.by_segment, { 'otel|İzmir': 1, 'restoran|İzmir': 1 });
    assert.ok(prospects.every((p) => !('email' in p) && !('contact_name' in p)), 'aday firma düzeyindedir');
  });

  it('bir kaynak hata verirse diğerleri sürer ve hata raporlanır', async () => {
    const bozuk = { name: 'bozuk', search: async () => { throw new Error('servis yanıt vermedi'); } };
    const { prospects, stats } = await discover({ sources: [bozuk, listSource('liste', [B({ id: 1 })])], plan: [{ type: 'otel', city: 'İzmir' }] });
    assert.equal(prospects.length, 1);
    assert.deepEqual(stats.errors, [{ source: 'bozuk', type: 'otel', city: 'İzmir', message: 'servis yanıt vermedi' }]);
  });
});

describe('skor, segment ve yönlendirme hattı', () => {
  const data = generate({ seed: 5, count: 2500 });
  const model = fit({ businesses: data.businesses, orders: data.orders, asOf: '2026-01', labels: TYPES });
  const market = data.businesses.filter((b) => !model.isCustomer(b));
  const customers = data.businesses.filter((b) => model.isCustomer(b));
  const reps = [{ name: 'Ayşe Demir', email: '', region: 'İzmir, Manisa, Aydın' }, { name: 'Can Öz', email: '', region: 'İstanbul, Bursa' }, { name: 'Elif Su', email: '', region: 'Ankara, Antalya' }];
  let out;

  it('keşfedilen adaylar skorlanır, önceliklendirilir ve bölgeye göre temsilciye atanır', async () => {
    // Pazar listesine müşteriler de karıştırılır: keşif onları elemeli.
    const source = listSource('pazar', [...market, ...customers.slice(0, 40)]);
    const { prospects, stats } = await discover({ sources: [source], plan: planFor(['otel', 'yemek_sirketi', 'restoran'], ['İzmir', 'İstanbul', 'Ankara']), customers, limitPerSearch: 1000 });
    assert.ok(stats.existing_customers > 0 && prospects.length > 100);
    assert.ok(prospects.every((p) => !model.isCustomer({ id: p.sources[0].ref })), 'müşteri aday olarak çıkmaz');
    out = run({ model, prospects, reps, repRule: 'region', labels: TYPES });
    const rows = out.rows;
    assert.equal(rows.length, prospects.length);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].score >= rows[i].score, 'skora göre sıralı');
    assert.ok(rows.every((r) => (r.priority === 'A') === (r.score >= 75) && (r.priority === 'C') === (r.score < 50)));
    assert.ok(rows.every((r) => r.rep === { 'İzmir': 'Ayşe Demir', 'İstanbul': 'Can Öz', 'Ankara': 'Elif Su' }[r.city]), 'bölgeye göre atama');
    assert.match(rows[0].segment, /^(Otel|Yemek şirketi|Restoran) · (küçük|orta|büyük|büyüklük bilinmiyor)$/);
    assert.ok(rows[0].reasons.length >= 3 && rows[0].feedback === null);
    const total = Object.values(out.summary.by_priority).reduce((n, g) => n + g.count, 0);
    assert.equal(total, rows.length);
    assert.equal(out.summary.expected_annual, rows.reduce((n, r) => n + r.expected_annual, 0));
  });

  it('temsilci tanımlı değilse aday atanmamış olarak işaretlenir; eşit dağıtım yükü dengeler', () => {
    const some = out.rows.slice(0, 30).map((r) => ({ id: r.id, name: r.name, type: r.type, city: r.city, capacity: r.capacity, chain: r.chain }));
    assert.ok(run({ model, prospects: some, labels: TYPES }).rows.every((r) => r.rep === 'Atanmadı'));
    const balanced = run({ model, prospects: some, reps, repRule: 'balanced', labels: TYPES });
    assert.deepEqual(Object.values(balanced.summary.by_rep).map((g) => g.count), [10, 10, 10]);
    assert.match(balanced.rows[5].rep_reason, /atanmış aday/);
  });

  it('CSV çıktısı başlık ve her aday için bir satır taşır; formül gibi başlayan hücreler etkisizleştirilir', () => {
    const rows = out.rows.slice(0, 3).map((r, i) => (i === 0 ? { ...r, name: '=HYPERLINK("http://kotu.example")', district: '+90 532' } : r));
    const csv = toCsv(rows).split('\n');
    assert.equal(csv.length, 4);
    assert.match(csv[0], /^Sıra;İşletme;Tür;İl;İlçe;Alan adı;Büyüklük;Segment;Öncelik;Skor;/);
    assert.match(csv[1], /;"'=HYPERLINK\(""http:\/\/kotu\.example""\)";/);
    assert.match(csv[1], /;'\+90 532;/);
  });
});
