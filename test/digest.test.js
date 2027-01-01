// Haftalık özet: çeyrek hedefine göre gidişat, CRM'deki fırsatların özeti, Dashboard ucu ve haftalık mail.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, CRON_SECRET } = require('./helpers/server');
const { loadClient } = require('./helpers/client');
const Rules = require('../public/rules.js');
const digest = require('../digest');

const SENDER = 'gonderen@test.example';
const PROFILE = { name: 'Acme Yazılım', offering: 'Stok yönetimi yazılımı', address: 'Örnek Mah. 1, İstanbul', sender_name: 'Çağrı Öztürk' };
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;
const NOW = '2026-11-16T12:00:00Z'; // 4. çeyreğin yaklaşık yarısı
let n = 0;
const sent = (over = {}) => ({ id: ++n, company_name: `Firma ${n}`, sector: 'Lojistik', title: 'Operasyon Müdürü', status: 'sent', send_mode: 'gmail', sent_at: '2026-11-14T09:00:00Z', ...over });
const warm = (over = {}) => sent({ status: 'replied', sent_at: '2026-10-10T09:00:00Z', reply: { category: 'interested', source: 'gmail', received_at: '2026-11-15T10:00:00Z' }, ...over });

describe('özet kuralları (rules.js)', () => {
  const leads = [...Array.from({ length: 6 }, () => sent()), warm(), warm(), { id: 900, company_name: 'Bekleyen', status: 'new', ai_email_content: 'x', human_approved: false }];

  it('son 7 günü ve çeyreği ayrı sayar; hedefe göre gidişatı ve tahmini hesaplar', () => {
    const d = Rules.weeklyDigest({ leads, company: { goal_target: '10' }, now: NOW });
    assert.equal(d.mode, 'real');
    assert.deepEqual(d.week, { sent: 6, replied: 2, positive: 2 });
    assert.deepEqual([d.quarter.year, d.quarter.n, d.quarter.sent, d.quarter.positive], [2026, 4, 8, 2]);
    assert.deepEqual([d.goal.metric, d.goal.target, d.goal.actual, d.goal.pct, d.goal.status], ['positive', 10, 2, 20, 'behind']);
    assert.equal(d.goal.projected, 4);
    assert.equal(d.waiting, 1);
    assert.deepEqual(d.recs.map((r) => r.code), ['behind', 'waiting']);
  });

  it('son 7 günde yalnızca takip gittiyse öneri "hiç mail gönderilmedi" demez: sayılan ilk maildir', () => {
    // Özet leadin ilk gönderim tarihini sayar; takip mailleri lead kaydında durmaz. Gerçek kampanyada bir hafta önce
    // giden ilk mailin takipleri bu hafta gitmişken "hiç mail gönderilmedi" cümlesi yanıltıyordu.
    const d = Rules.weeklyDigest({ leads: [sent({ sent_at: '2026-11-01T09:00:00Z' })], company: {}, now: NOW });
    const rec = d.recs.find((r) => r.code === 'no_sends');
    assert.equal(d.week.sent, 0);
    assert.equal(rec.text, 'Son 7 günde yeni kişiye ilk mail gönderilmedi (takip mailleri bu sayıya girmez).');
    assert.equal(/hiç mail gönderilmedi/.test(JSON.stringify(d.recs)), false);
    assert.equal(Rules.GOAL_STATUS_TEXT.early, 'Tahmin için erken');
  });

  it('hedef yoksa gidişat üretmez; hedefe ulaşıldıysa öyle söyler', () => {
    assert.equal(Rules.weeklyDigest({ leads, company: {}, now: NOW }).goal, null);
    assert.equal(Rules.weeklyDigest({ leads, company: { goal_target: '2' }, now: NOW }).goal.status, 'reached');
  });

  it('toplantı hedefi CRM olmadan sayılamaz, uydurulmaz', () => {
    const d = Rules.weeklyDigest({ leads, company: { goal_target: '5', goal_metric: 'meeting' }, now: NOW });
    assert.deepEqual([d.goal.actual, d.goal.status, d.goal.projected], [null, 'unknown', null]);
    const withCrm = Rules.weeklyDigest({ leads, company: { goal_target: '5', goal_metric: 'meeting' }, now: NOW,
      crm: { status: 'ok', meetings_quarter: 3, stale: { count: 2, days: 14, top: [] } } });
    assert.equal(withCrm.goal.actual, 3);
    assert.ok(withCrm.recs.some((r) => r.code === 'stale'));
  });

  it('tarayıcının yazdığı yerel biçimli tarihleri de okur (gün.ay.yıl, Türkiye saati)', () => {
    assert.equal(new Date(Rules.parseWhen('14.11.2026 12:00:00')).toISOString(), '2026-11-14T09:00:00.000Z');
    assert.equal(new Date(Rules.parseWhen('14/11/2026, 12:00:00')).toISOString(), '2026-11-14T09:00:00.000Z');
    assert.equal(Rules.parseWhen('bilinmiyor'), null);
    const d = Rules.weeklyDigest({ leads: [sent({ sent_at: '14.11.2026 12:00:00' }), sent({ sent_at: '01.09.2026 12:00:00' })], company: {}, now: NOW });
    assert.deepEqual([d.week.sent, d.quarter.sent], [1, 1]);
  });

  it('gerçek gönderim yoksa simülasyon olarak işaretlenir', () => {
    const d = Rules.weeklyDigest({ leads: [sent({ send_mode: undefined })], company: {}, now: NOW });
    assert.equal(d.mode, 'sim');
  });
});

describe('haftalık gönderim anahtarı', () => {
  it('hafta pazartesi 08:00 (Türkiye saati) ile başlar', () => {
    assert.equal(digest.weekKey('2026-12-14T05:30:00Z'), '2026-12-14'); // pazartesi 08:30
    assert.equal(digest.weekKey('2026-12-14T04:30:00Z'), '2026-12-07'); // pazartesi 07:30: henüz önceki hafta
    assert.equal(digest.weekKey('2026-12-20T20:00:00Z'), '2026-12-14'); // pazar gecesi
  });
});

const day = (k) => new Date(Date.now() - k * 86400000).toISOString();
const deal = (id, name, stage, amount, modifiedDaysAgo, extra = {}) => ({ id, properties: { dealname: name, amount: String(amount), dealstage: stage, pipeline: 'default',
  createdate: new Date(Date.now() - 3600000).toISOString(), hs_lastmodifieddate: day(modifiedDaysAgo), ...extra } });
const DEALS = [
  deal('1', 'Eski Fırsat', 'qualifiedtobuy', 1000, 20),
  deal('2', 'Sunum Fırsatı', 'presentationscheduled', 2500, 1),
  deal('3', 'Kazanılan', 'closedwon', 4000, 2, { closedate: day(2) }),
  deal('4', 'Kaybedilen', 'closedlost', 700, 3, { closedate: day(3) }),
  deal('5', 'Yeni Fırsat', 'appointmentscheduled', 500, 0)
];

describe('sunucu: CRM özeti ve özet maili', () => {
  let s, c;
  before(async () => {
    s = await startServer({ auth: true, env: { HUBSPOT_ACCESS_TOKEN: 'sahte' } });
    c = await signedIn(s, SENDER, { ...PROFILE, notify_email: 'satis@acme.example', goal_target: '4', goal_metric: 'meeting', meeting_stage: 'Presentation Scheduled', weekly_digest: 'on' });
    await s.world('set', 'hubspot.deals', DEALS);
  });
  after(() => s.stop());
  const digestMails = async () => (await s.world('get', 'gmail.messages')).filter((m) => /^Haftalık özet/.test(header(m, 'Subject') || ''));

  it('açık fırsatları, hareketsizleri, haftanın kazanılan ve kaybedilenlerini ve toplantıları sayar', async () => {
    const r = await c.get('/api/digest');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const crm = r.data.crm;
    assert.equal(crm.status, 'ok');
    assert.deepEqual(crm.open, { count: 3, amount: 4000 });
    assert.deepEqual(crm.stages.map((x) => [x.label, x.count]), [['Appointment Scheduled', 1], ['Qualified To Buy', 1], ['Presentation Scheduled', 1]]);
    assert.deepEqual([crm.stale.count, crm.stale.top[0].name, crm.stale.top[0].days], [1, 'Eski Fırsat', 20]);
    assert.deepEqual([crm.won_week.count, crm.won_week.amount, crm.lost_week.count], [1, 4000, 1]);
    assert.equal(crm.meetings_quarter, 2, 'sunum aşamasındaki ve kazanılan; kaybedilen ve daha erken aşamadaki sayılmaz');
    assert.deepEqual([r.data.goal.actual, r.data.goal.target], [2, 4]);
  });

  it('CRM yalnızca okunur: fırsat araması ve aşama listesi dışında istek gitmez', async () => {
    const calls = await s.world('get', 'hubspot.calls');
    assert.deepEqual([...new Set(calls.map((x) => `${x.method} ${x.path}`))].sort(), ['GET /crm/v3/pipelines/deals', 'POST /crm/v3/objects/deals/search']);
    assert.equal(calls.find((x) => x.path.endsWith('/search')).body.sorts[0].propertyName, 'hs_lastmodifieddate');
  });

  it('"şimdi gönder" özeti bildirim adresine yollar', async () => {
    const r = await c.post('/api/digest/send', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const [m] = await digestMails();
    assert.equal(header(m, 'To'), 'satis@acme.example');
    assert.match(m.text, /Toplantı: 2 \/ 4 \(%50\)/);
    assert.match(m.text, /Açık fırsat: 3 \(toplam 4\.000\)/);
    assert.match(m.text, /14 gündür hareketsiz: 1 — Eski Fırsat \(20 gün\)/);
    assert.match(m.text, /Son 7 günde kazanılan: 1 \(4\.000\) · kaybedilen: 1/);
  });

  it('arka plan görevi haftada bir kez gönderir', async () => {
    const tick = () => fetch(`${s.url}/api/cron/tick`, { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET } }).then((r) => r.json());
    const before = (await digestMails()).length;
    const first = await tick();
    assert.equal(first.digest && first.digest.sent, true, JSON.stringify(first));
    assert.equal((await tick()).digest, null);
    assert.equal((await digestMails()).length, before + 1);
  });

  it('CRM hata verirse özet yine döner ve hatayı belirtir; gerçek veri kalmadığı için mail gitmez', async () => {
    await s.world('set', 'hubspot.fail', { status: 403 });
    const r = await c.post('/api/digest/send', {});
    assert.deepEqual([r.status, r.data.code], [400, 'nothing_real']);
    await s.world('set', 'hubspot.fail', null);
  });
});

describe('sunucu: gönderilecek gerçek veri yoksa', () => {
  it('bildirim adresi yoksa ya da gerçek gönderim ve CRM yoksa mail gitmez; kapalıyken arka plan görevi göndermez', async () => {
    const s = await startServer({ auth: true });
    try {
      const c = await signedIn(s, SENDER, { ...PROFILE });
      assert.equal((await c.post('/api/digest/send', {})).data.code, 'no_address');
      await c.post('/api/state/company', { value: { ...PROFILE, notify_email: 'satis@acme.example' } });
      assert.equal((await c.post('/api/digest/send', {})).data.code, 'nothing_real');
      const t = await fetch(`${s.url}/api/cron/tick`, { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET } }).then((r) => r.json());
      assert.equal(t.digest, null);
      assert.equal((await c.get('/api/digest')).data.crm.status, 'not_configured');
    } finally { await s.stop(); }
  });
});

describe('Dashboard kartı', () => {
  it('sunucu yokken özet tarayıcıda hesaplanır ve hedefe göre gidişatı gösterir', async () => {
    const ui = loadClient({});
    ui.app.init();
    ui.store.saveLeads([sent({ sent_at: new Date().toISOString() }), warm({ sent_at: new Date().toISOString(), reply: { category: 'interested', source: 'gmail', received_at: new Date().toISOString() } })]);
    await ui.app.renderDigest();
    const html = ui.element('digest-body').innerHTML;
    assert.match(html, /Son 7 gün: 2 gönderim, 1 yanıt, 1 olumlu yanıt/);
    assert.match(html, /Çeyrek hedefi tanımlı değil/);
    assert.equal(ui.app._digest.crm, null);
  });
});

describe('haftalık özet kaydı iki veritabanında da okunur', () => {
  const db = require('../db');
  it('düz metin değer yeniden çözülmeye çalışılınca çökmez (Postgres JSONB metni çözülmüş verir)', () => {
    assert.equal(db.parseJson('2026-12-14'), '2026-12-14');
    assert.equal(db.parseJson('"2026-12-14"'), '2026-12-14');
    assert.deepEqual(db.parseJson('{"week":"2026-12-14"}'), { week: '2026-12-14' });
    assert.deepEqual(db.parseJson({ week: 'x' }), { week: 'x' });
  });
});
