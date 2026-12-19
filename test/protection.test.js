// Gönderen itibarını koruyan kurallar: ısınma limiti, bounce freni, aynı kişiye tekrar yazmama, alan adı kayıtları.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT } = require('./helpers/server');

const SENDER = 'gonderen@test.example';
const mail = (id, over = {}) => ({ to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `Metin.\n\n—\n${OPTOUT}`, lead_id: id,
  followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }], ...over });
const sendMany = async (c, from, to) => { const out = []; for (let i = from; i <= to; i++) out.push(await c.post('/api/gmail/send', mail(i))); return out; };

describe('ısınma limiti', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { WARMUP: '', DAILY_SEND_LIMIT: '30' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('yeni hesap ilk üç gün 10, ilk hafta 20 mail atabilir; sonra asıl limit geçerli olur', async () => {
    const first = await sendMany(c, 1, 11);
    assert.deepEqual(first.map((r) => r.status), [...Array(10).fill(200), 429]);
    assert.equal(first[10].data.code, 'DAILY_LIMIT');
    assert.match(first[10].data.error, /ısınma döneminde \(1\. gün\): 24 saatte en fazla 10 mail/);
    const d = (await c.get('/api/deliverability')).data;
    assert.deepEqual([d.limit, d.used_24h, d.warmup], [10, 10, { day: 1, full_limit: 30 }]);

    // İlk gönderim 4 gün önceye alınır (diğerleri son 24 saatin dışına): limit 20 olur.
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
    s.db().prepare('UPDATE send_log SET sent_at = ?').run(ago(4));
    assert.equal((await c.get('/api/deliverability')).data.limit, 20);
    s.db().prepare('UPDATE send_log SET sent_at = ?').run(ago(8));
    const after = (await c.get('/api/deliverability')).data;
    assert.deepEqual([after.limit, after.warmup], [30, null]);
  });
});

describe('bounce freni', () => {
  let s, c, threads;
  before(async () => {
    s = await startServer({ auth: true });
    c = await signedIn(s);
    threads = (await sendMany(c, 1, 12)).map((r) => r.data.thread_id);
  });
  after(() => s.stop());
  const bounce = (threadId) => s.world('gmailIncoming', { account: SENDER, threadId, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', text: 'Address not found' });

  it('eşiğin altında gönderim sürer', async () => {
    await bounce(threads[0]);
    await s.cron();
    const b = (await c.get('/api/deliverability')).data.bounce;
    assert.deepEqual([b.sent, b.bounced, b.rate, b.paused], [12, 1, 8.3, false]);
    assert.equal((await c.post('/api/gmail/send', mail(13))).status, 200);
  });

  it('ulaşmayan oranı %10\'u geçince yeni gönderim ve takipler durur', async () => {
    await bounce(threads[1]);
    await s.cron();
    const b = (await c.get('/api/deliverability')).data.bounce;
    assert.deepEqual([b.sent, b.bounced, b.paused], [13, 2, true]);
    const r = await c.post('/api/gmail/send', mail(14));
    assert.deepEqual([r.status, r.data.code], [429, 'BOUNCE_PAUSE']);
    assert.match(r.data.error, /13 gönderimin 2 tanesi ulaşmadı/);

    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?").run(threads[5]);
    const tick = (await s.cron()).data;
    assert.deepEqual([tick.sent, tick.blocked], [0, 'BOUNCE_PAUSE']);
    assert.equal(s.db().prepare('SELECT status FROM scheduled_sends WHERE thread_id = ?').get(threads[5]).status, 'scheduled', 'takip iptal olmaz, bekler');
  });

  it('kullanıcı devam ettirince oran sıfırdan hesaplanır ve bekleyen takip gider', async () => {
    const r = await c.post('/api/deliverability/resume');
    assert.deepEqual([r.data.bounce.paused, r.data.bounce.sent], [false, 0]);
    assert.equal((await c.post('/api/gmail/send', mail(14))).status, 200);
    assert.equal((await s.cron()).data.sent, 1);
  });

  it('az sayıda gönderimde tek bounce freni tetiklemez', async () => {
    const s2 = await startServer({ auth: true });
    try {
      const c2 = await signedIn(s2);
      const [a] = await sendMany(c2, 1, 3);
      await s2.world('gmailIncoming', { account: SENDER, threadId: a.data.thread_id, from: 'mailer-daemon@googlemail.com', text: 'x' });
      await s2.cron();
      const b = (await c2.get('/api/deliverability')).data.bounce;
      assert.deepEqual([b.sent, b.bounced, b.paused], [3, 1, false]);
      assert.equal((await c2.post('/api/gmail/send', mail(4))).status, 200);
    } finally { await s2.stop(); }
  });
});

describe('aynı kişiye tekrar yazmama', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { CONTACT_COOLDOWN_DAYS: '' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('30 gün içinde aynı adrese ikinci ilk temas maili gitmez (farklı lead numarası ya da büyük harf fark etmez)', async () => {
    assert.equal((await c.post('/api/gmail/send', mail(1))).status, 200);
    const again = await c.post('/api/gmail/send', mail(99, { to: 'KISI1@firma1.example' }));
    assert.deepEqual([again.status, again.data.code], [409, 'RECENTLY_CONTACTED']);
    assert.equal((await s.world('get', 'gmail.messages')).length, 1);
    assert.equal((await c.get('/api/deliverability')).data.cooldown_days, 30);
  });

  it('takip maili bu kurala takılmaz', async () => {
    s.db().prepare("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z'").run();
    assert.equal((await s.cron()).data.sent, 1);
  });

  it('süre dolunca yeniden yazılabilir', async () => {
    s.db().prepare('UPDATE send_log SET sent_at = ?').run(new Date(Date.now() - 31 * 86400000).toISOString());
    assert.equal((await c.post('/api/gmail/send', mail(99, { to: 'kisi1@firma1.example' }))).status, 200);
  });

  it('test modunda uygulanmaz (aynı örnek adreslerle tekrar tekrar denenebilsin)', async () => {
    const t = await startServer({ auth: true, env: { CONTACT_COOLDOWN_DAYS: '', MAIL_REDIRECT_TO: 'test@kutu.example' } });
    try {
      const tc = await signedIn(t);
      assert.equal((await tc.post('/api/gmail/send', mail(1))).status, 200);
      assert.equal((await tc.post('/api/gmail/send', mail(2, { to: 'kisi1@firma1.example' }))).status, 200);
    } finally { await t.stop(); }
  });
});

describe('gönderen alan adı kayıtları', () => {
  let s;
  before(async () => { s = await startServer({ auth: true }); });
  after(() => s.stop());
  const check = async (email) => { const c = await signedIn(s, email); return (await c.get('/api/deliverability/dns')).data; };

  it('kişisel Gmail için kayıt aranmaz, uyarı döner', async () => {
    const d = await check('biri@gmail.com');
    assert.equal(d.personal, true);
    assert.match(d.note, /Workspace/);
  });

  it('kayıtları tam alan adı geçer', async () => {
    await s.world('set', 'dns', {
      'tamam.example': ['google-site-verification=abc', 'v=spf1 include:_spf.google.com ~all'],
      '_dmarc.tamam.example': ['v=DMARC1; p=quarantine; rua=mailto:dmarc@tamam.example'],
      'google._domainkey.tamam.example': ['v=DKIM1; k=rsa; p=MIIB'],
      'eksik.example': ['v=spf1 include:spf.baskasi.example -all']
    });
    const d = await check('satis@tamam.example');
    assert.deepEqual([d.spf.ok, d.dkim.ok, d.dmarc.ok, d.dmarc.policy], [true, true, true, 'quarantine']);
  });

  it('eksik ya da Google\'ı içermeyen kayıtlar ne yapılacağıyla birlikte bildirilir', async () => {
    const d = await check('satis@eksik.example');
    assert.deepEqual([d.spf.found, d.spf.ok, d.dkim.ok, d.dmarc.ok], [true, false, false, false]);
    assert.match(d.spf.note, /include:_spf\.google\.com/);
    assert.match(d.dmarc.note, /v=DMARC1/);
    const none = await check('satis@hicyok.example');
    assert.deepEqual([none.spf.found, none.dkim.found, none.dmarc.found], [false, false, false]);
  });
});
