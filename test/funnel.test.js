// Kampanya hunisi ve "ne işe yarıyor" kırılımı (Dashboard). Kurallar sendMetrics ile aynıdır: gerçek gönderim varsa
// yalnızca gerçek gönderimler ve gerçek yanıtlar sayılır; yoksa simülasyon sayılır ve öyle işaretlenir.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadClient } = require('./helpers/client');

const plain = (v) => JSON.parse(JSON.stringify(v));
const COMPANY = { name: 'Acme Yazılım', legal_name: 'Acme Yazılım A.Ş.', offering: 'Stok yönetimi yazılımı', sender_name: 'Çağrı Öztürk', sender_title: 'Satış Müdürü', address: 'Örnek Mah. 1, İstanbul' };

let n = 0;
const lead = (o = {}) => ({ id: ++n, company_name: `Firma ${n}`, sector: 'Tekstil', title: 'Operasyon Müdürü', status: 'candidate', human_approved: false, ai_email_content: null, ...o });
const mailed = (o = {}) => lead({ ai_email_content: 'Metin', email_engine: 'template', ...o });
const sent = (o = {}) => mailed({ human_approved: true, status: 'sent', ...o });
const replied = (category, o = {}) => sent({ status: 'replied', reply: { category, source: 'simulation' }, ...o });
const hook = (type) => ({ type, text: 'Kanca' });

describe('kampanya hunisi', () => {
  let app;
  before(() => { const ui = loadClient(); ui.store.saveCompany(COMPANY); app = ui.app; });
  const stages = (leads) => Object.fromEntries(plain(app.funnel(leads)).stages.map((s) => [s.key, s]));

  it('aşamalar sırayla daralır; her aşamanın oranı bir öncekine göredir', () => {
    const leads = [lead(), lead(), mailed(), mailed(), mailed({ human_approved: true }),
      sent(), sent(), sent({ status: 'opened' }), sent({ status: 'bounced' }), replied('not_interested'), replied('interested'), replied('info')];
    const f = plain(app.funnel(leads));
    assert.equal(f.mode, 'sim');
    assert.deepEqual(f.stages.map((s) => [s.key, s.count]), [['leads', 12], ['mail', 10], ['approved', 8], ['sent', 7], ['delivered', 6], ['replied', 3], ['positive', 2]]);
    const s = stages(leads);
    assert.equal(s.leads.rate, null);
    assert.equal(s.mail.rate, 83.3);
    assert.equal(s.delivered.rate, 85.7);
    assert.equal(s.replied.rate, 50);
    assert.equal(s.positive.rate, 66.7);
  });

  it('hiç lead yokken oran üretmez', () => {
    const f = plain(app.funnel([]));
    assert.equal(f.mode, 'none');
    assert.ok(f.stages.every((s) => s.count === 0 && s.rate === null));
  });

  it('gerçek gönderim varsa simülasyon gönderimleri ve simülasyon yanıtları sayılmaz', () => {
    const leads = [sent({ send_mode: 'gmail' }), sent({ send_mode: 'gmail', status: 'replied', reply: { category: 'interested', source: 'gmail' } }),
      sent({ send_mode: 'gmail', status: 'replied', reply: { category: 'interested', source: 'simulation' } }), replied('interested'), sent()];
    const s = stages(leads);
    assert.equal(plain(app.funnel(leads)).mode, 'real');
    assert.equal(s.sent.count, 3);
    assert.equal(s.replied.count, 1);
    assert.equal(s.positive.count, 1);
  });

  it('devir aşaması yalnızca devredilmiş lead varsa görünür', () => {
    assert.ok(!('handoff' in stages([replied('interested')])));
    const s = stages([replied('interested', { handoff: { rep: 'Ayşe' } }), replied('info')]);
    assert.equal(s.handoff.count, 1);
    assert.equal(s.handoff.rate, 50);
  });
});

describe('ne işe yarıyor: yanıt oranı kırılımı', () => {
  let app;
  before(() => { const ui = loadClient(); ui.store.saveCompany(COMPANY); app = ui.app; });
  const rows = (leads, dim) => Object.fromEntries(plain(app.replyBreakdown(leads, dim)).rows.map((r) => [r.label, r]));

  it('kancaya göre: kancası olan ve olmayan ayrı satırdır, oran ulaşan maile göredir', () => {
    const leads = [
      ...Array.from({ length: 4 }, () => sent({ hook: hook('custom') })), replied('interested', { hook: hook('custom') }), replied('later', { hook: hook('custom') }),
      ...Array.from({ length: 9 }, () => sent()), replied('not_interested'), sent({ status: 'bounced' }), lead({ hook: hook('custom') })];
    const r = rows(leads, 'hook');
    assert.deepEqual([r['Sizin notunuz'].delivered, r['Sizin notunuz'].replied, r['Sizin notunuz'].positive, r['Sizin notunuz'].replyRate], [6, 2, 1, 33.3]);
    assert.deepEqual([r['Kanca yok'].delivered, r['Kanca yok'].replied, r['Kanca yok'].replyRate], [10, 1, 10]);
  });

  it('ulaşan mail sayısı 5\'in altındaki satır "örnek küçük" diye işaretlenir', () => {
    const b = plain(app.replyBreakdown([replied('interested', { sector: 'Gıda' }), sent({ sector: 'Gıda' }), ...Array.from({ length: 5 }, () => sent())], 'sector'));
    const by = Object.fromEntries(b.rows.map((r) => [r.label, r]));
    assert.equal(b.minSample, 5);
    assert.equal(by['Gıda'].small, true);
    assert.equal(by['Gıda'].replyRate, 50);
    assert.equal(by['Tekstil'].small, false);
    assert.deepEqual(b.rows.map((r) => r.label), ['Tekstil', 'Gıda'], 'en çok gönderim yapılan satır üstte');
  });

  it('mail motoruna, unvana ve kutuya göre de gruplanır; boş değer "Belirtilmemiş" olur', () => {
    const leads = [sent({ email_engine: 'ai', title: 'Genel Müdür', sent_from: 'a@kutu.example' }), sent({ title: '', sent_from: 'b@kutu.example' })];
    assert.deepEqual(Object.keys(rows(leads, 'engine')).sort(), ['Claude ile yazılan', 'Şablon']);
    assert.deepEqual(Object.keys(rows(leads, 'title')).sort(), ['Belirtilmemiş', 'Genel Müdür']);
    assert.deepEqual(Object.keys(rows(leads, 'sender')).sort(), ['a@kutu.example', 'b@kutu.example']);
  });

  it('gerçek gönderim varsa kırılım da yalnızca gerçek gönderimlerden hesaplanır', () => {
    const b = plain(app.replyBreakdown([sent({ send_mode: 'gmail' }), replied('interested'), sent()], 'sector'));
    assert.equal(b.mode, 'real');
    assert.deepEqual(b.rows.map((r) => [r.delivered, r.replied]), [[1, 0]]);
  });
});
