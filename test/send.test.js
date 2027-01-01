// Gerçek gönderim kuralları: ret satırı, ret listesi, günlük limit, test yönlendirmesi ve giden mailin biçimi.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, COMPANY } = require('./helpers/server');

const SENDER = 'gonderen@test.example';
const mail = (over = {}) => ({ to: 'ayse@firma.example', subject: 'Örnek Lojistik için kısa bir öneri', body: `Sayın Ayşe Hanım,\n\nMetin.\n\n—\n${OPTOUT}`, sender_name: 'Çağrı Öztürk', lead_id: 1, ...over });
const header = (m, name) => (m.headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value;

describe('gönderim kuralları', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());
  const sentCount = async () => (await s.world('get', 'gmail.messages')).length;

  it('hiçbir kutu bağlı değilse gönderilmez', async () => {
    const t = await startServer({ auth: true });
    try {
      const other = t.client();
      await other.login('bagsiz@test.example');
      const r = await other.post('/api/gmail/send', mail());
      assert.deepEqual([r.status, r.data.code], [400, 'GMAIL_NOT_CONNECTED']);
    } finally { await t.stop(); }
  });

  it('geçersiz alıcı, boş konu ve boş içerik reddedilir', async () => {
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'adres degil' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'a@b.example, c@d.example' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ subject: '  ' }))).status, 400);
    assert.equal((await c.post('/api/gmail/send', mail({ body: '' }))).status, 400);
    assert.equal(await sentCount(), 0);
  });

  it('ret satırı olmayan mail gönderilmez', async () => {
    const r = await c.post('/api/gmail/send', mail({ body: 'Ret satırı olmayan metin' }));
    assert.deepEqual([r.status, r.data.code], [400, 'OPTOUT_MISSING']);
    assert.equal(await sentCount(), 0);
  });

  it('ret listesindeki adrese gönderilmez', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', contact_email: 'cikan@x.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'opt:1' }] });
    const r = await c.post('/api/gmail/send', mail({ to: 'Cikan@X.example' }));
    assert.deepEqual([r.status, r.data.code], [409, 'SUPPRESSED']);
    assert.equal(await sentCount(), 0);
  });

  it('gönderilen mail doğru başlıklarla gider ve kaydedilir', async () => {
    const r = await c.post('/api/gmail/send', mail());
    assert.equal(r.status, 200);
    assert.equal(r.data.redirected_to, null);
    const [m] = await s.world('get', 'gmail.messages');
    assert.equal(header(m, 'To'), 'ayse@firma.example');
    assert.equal(header(m, 'Subject'), 'Örnek Lojistik için kısa bir öneri', 'Türkçe konu bozulmadan');
    assert.equal(header(m, 'From'), `Çağrı Öztürk <${SENDER}>`);
    const link = m.text.split('Listeden çık: ')[1];
    assert.equal(header(m, 'List-Unsubscribe').startsWith(`<${link}>, <mailto:${SENDER}?subject=`), true, 'posta istemcisinin kendi çıkış düğmesi için');
    assert.equal(header(m, 'List-Unsubscribe-Post'), 'List-Unsubscribe=One-Click');
    assert.equal(header(m, 'In-Reply-To'), undefined);
    assert.ok(m.text.startsWith(`${mail().body}\nListeden çık: `), 'gövde (Türkçe karakterler dahil) aynen, sonuna çıkış bağlantısı eklenir');
    const log = s.db().prepare('SELECT * FROM send_log').all();
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].sender, log[0].recipient, log[0].original_recipient, log[0].gmail_message_id, log[0].lead_id], [SENDER, 'ayse@firma.example', null, m.id, 1]);
  });

  it('konu ve gönderen adındaki satır sonları başlığa sızamaz', async () => {
    const before = await sentCount();
    await c.post('/api/gmail/send', mail({ subject: 'Konu\r\nBcc: gizli@kotu.example', sender_name: 'Ad\r\nBcc: gizli@kotu.example' }));
    const m = (await s.world('get', 'gmail.messages'))[before];
    assert.equal(header(m, 'Bcc'), undefined);
    assert.equal(header(m, 'Subject'), 'Konu Bcc: gizli@kotu.example');
  });

  it('Şirket Profili\'nde adres ya da ret metni yoksa gönderilmez', async () => {
    await c.put('/api/state/company', { value: { ...COMPANY, address: '' } });
    const r = await c.post('/api/gmail/send', mail());
    assert.deepEqual([r.status, r.data.code], [400, 'COMPANY_INCOMPLETE']);
    await c.put('/api/state/company', { value: COMPANY });
  });

  it('kendime test gönderimi alıcıyı istemciden almaz', async () => {
    const before = await sentCount();
    const r = await c.post('/api/emails/test-send', { subject: 'Deneme', body: 'Metin', to: 'kurban@firma.example', original_to: 'kurban@firma.example' });
    assert.equal(r.status, 200);
    const m = (await s.world('get', 'gmail.messages'))[before];
    assert.equal(header(m, 'To'), SENDER);
    assert.equal(header(m, 'Subject'), '[TEST] Deneme');
  });
});

describe('test modu (MAIL_REDIRECT_TO)', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { MAIL_REDIRECT_TO: 'test@kutu.example' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('mail alıcıya değil test adresine gider; asıl alıcı konuda ve kayıtta görünür', async () => {
    const r = await c.post('/api/gmail/send', mail());
    assert.equal(r.data.redirected_to, 'test@kutu.example');
    const [m] = await s.world('get', 'gmail.messages');
    assert.equal(header(m, 'To'), 'test@kutu.example');
    assert.equal(header(m, 'Subject'), '[TEST → ayse@firma.example] Örnek Lojistik için kısa bir öneri');
    assert.match(m.text, /ayse@firma\.example adresine gidecekti/);
    const log = s.db().prepare('SELECT recipient, original_recipient FROM send_log').get();
    assert.deepEqual([log.recipient, log.original_recipient], ['test@kutu.example', 'ayse@firma.example']);
  });

  it('ret listesi test modunda da asıl alıcıya göre uygulanır', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', contact_email: 'cikan@x.example', event_type: 'opt_out', occurred_at: new Date().toISOString(), dedupe_key: 'opt:1' }] });
    assert.equal((await c.post('/api/gmail/send', mail({ to: 'cikan@x.example' }))).status, 409);
  });
});

describe('günlük gönderim limiti', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true, env: { DAILY_SEND_LIMIT: '2' } }); c = await signedIn(s); });
  after(() => s.stop());

  it('son 24 saatte limit dolunca gönderilmez; eski gönderimler sayılmaz', async () => {
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 1 }))).status, 200);
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 2 }))).data.sent_count, 2);
    const r = await c.post('/api/gmail/send', mail({ lead_id: 3 }));
    assert.deepEqual([r.status, r.data.code], [429, 'DAILY_LIMIT']);
    assert.equal((await s.world('get', 'gmail.messages')).length, 2);
    // Gönderimlerden biri 25 saat önceye alınırsa yer açılır.
    s.db().prepare('UPDATE send_log SET sent_at = ? WHERE lead_id = 1').run(new Date(Date.now() - 25 * 3600e3).toISOString());
    assert.equal((await c.post('/api/gmail/send', mail({ lead_id: 3 }))).status, 200);
  });
});

describe('Gmail izni geri alınmışsa', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());

  it('önceden başarılı gönderim olsa bile "yeniden bağlayın" hatası döner ve bağlantı silinir', async () => {
    assert.equal((await c.post('/api/gmail/send', mail())).status, 200);
    await s.world('push', 'gmail.revoked', SENDER);
    const r = await c.post('/api/gmail/send', mail({ lead_id: 2 }));
    assert.deepEqual([r.status, r.data.code], [400, 'GMAIL_RECONNECT']);
    assert.equal((await c.get('/api/me')).data.gmail_connected, false);
    assert.equal(s.db().prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 1, 'gitmeyen mail kaydedilmez');
  });
});

// İnsan onayı sunucu kuralıdır: tarayıcıyı atlayan bir istek onaysız ya da onaylanandan farklı bir maili gönderemez.
describe('gönderim: onay sunucuda denetlenir', () => {
  let s, c;
  before(async () => { s = await startServer({ auth: true }); c = await signedIn(s); });
  after(() => s.stop());
  const sentCount = async () => (await s.world('get', 'gmail.messages')).length;

  it('onaylı lead kaydı olmadan mail gitmez: kayıt yoksa ya da onaylanmamışsa sunucu reddeder', async () => {
    const raw = s.client(); raw.jar.alg_session = c.jar.alg_session; raw.autoApprove = false;
    const put = (id, base, data) => raw.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id, base, data }], remove: [] } });
    const before = await sentCount();
    const m = mail({ to: 'onay@firma.example', lead_id: 9001 });
    let r = await raw.post('/api/gmail/send', m);
    assert.deepEqual([r.status, r.data.code], [403, 'NOT_APPROVED'], 'lead kaydı yok');
    r = await raw.post('/api/gmail/send', { ...m, lead_id: undefined });
    assert.deepEqual([r.status, r.data.code], [403, 'NOT_APPROVED'], 'lead numarası yok');
    await put(9001, null, { email: m.to, status: 'email_ready', human_approved: false, ai_email_subject: m.subject, ai_email_content: m.body });
    r = await raw.post('/api/gmail/send', m);
    assert.deepEqual([r.status, r.data.code], [403, 'NOT_APPROVED'], 'kayıt var ama onaylanmamış');
    assert.equal(await sentCount(), before);
  });

  it('yalnızca onaylanan metin, onaylanan kişiye gider: farklı konu, içerik, alıcı ya da takip metni reddedilir', async () => {
    const raw = s.client(); raw.jar.alg_session = c.jar.alg_session; raw.autoApprove = false;
    const fu = { step: 1, day: 3, subject: 'Re: x', body: `Onaylı takip.\n\n—\n${OPTOUT}` };
    const m = mail({ to: 'onay2@firma.example', lead_id: 9002, followups: [fu] });
    const content = m.body.split('\n\n—\n')[0];
    const ok = await raw.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id: 9002, base: null,
      data: { email: m.to, status: 'email_ready', human_approved: true, ai_email_subject: m.subject, ai_email_content: content, followups: [{ step: 1, day: 3, subject: fu.subject, body: 'Onaylı takip.' }] } }], remove: [] } });
    assert.equal(ok.status, 200);
    const before = await sentCount();
    const bad = async (over, why) => { const r = await raw.post('/api/gmail/send', { ...m, ...over }); assert.deepEqual([r.status, r.data.code], [409, 'APPROVAL_MISMATCH'], why); };
    await bad({ subject: 'Başka bir konu' }, 'konu farklı');
    await bad({ body: `Onaylanmamış metin.\n\n—\n${OPTOUT}` }, 'içerik farklı');
    await bad({ body: `${content}\n\n${'Sonradan eklenen uzun metin. '.repeat(80)}\n\n—\n${OPTOUT}` }, 'onaylı metnin arkasına uzun ek');
    await bad({ to: 'baskasi@firma.example' }, 'alıcı farklı');
    await bad({ followups: [{ ...fu, body: `Onaylanmamış takip.\n\n—\n${OPTOUT}` }] }, 'takip metni farklı');
    assert.equal(await sentCount(), before);
    const r = await raw.post('/api/gmail/send', m);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([await sentCount(), r.data.scheduled.length], [before + 1, 1]);
  });

  it('onaylı metnin arkasına yalnızca Şirket Profili\'ndeki alt bilgi eklenebilir; takibin konusu, günü ve sayısı da onaylanandır', async () => {
    const raw = s.client(); raw.jar.alg_session = c.jar.alg_session; raw.autoApprove = false;
    const content = 'Sayın Ayşe Hanım,\n\nMetin.';
    // Tarayıcının eklediği alt bilgi (app.js → emailFooter): ayırıcı, gönderen kimliği, varsa sicil satırı, ret metni.
    const footer = `—\n${COMPANY.name} · ${COMPANY.address}\n${OPTOUT}`;
    const fu = { step: 1, day: 3, subject: 'Re: x', body: `Onaylı takip.\n\n${footer}` };
    const m = mail({ to: 'onay3@firma.example', lead_id: 9003, body: `${content}\n\n${footer}`, followups: [fu] });
    const approve = (id, to, extra = {}) => raw.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id, base: null,
      data: { email: to, status: 'email_ready', human_approved: true, ai_email_subject: m.subject, ai_email_content: content, followups: [{ step: 1, day: 3, subject: 'Re: x', body: 'Onaylı takip.' }], ...extra } }], remove: [] } });
    assert.equal((await approve(9003, m.to)).status, 200);
    const before = await sentCount();
    const bad = async (over, why) => { const r = await raw.post('/api/gmail/send', { ...m, ...over }); assert.deepEqual([r.status, r.data.code], [409, 'APPROVAL_MISMATCH'], why); };
    await bad({ body: `${content}\n\nBu cümle onaydan sonra eklendi: http://baska.example\n\n${footer}` }, 'onaylı metinle alt bilgi arasına kısa ek');
    await bad({ body: `${content}\n\n—\n${COMPANY.name} · ${COMPANY.address}\nBizi ziyaret edin: http://baska.example\n${OPTOUT}` }, 'alt bilgide profilde olmayan satır');
    await bad({ body: `${content}\n\n—\nBaşka Şirket A.Ş. · Başka adres\n${OPTOUT}` }, 'kimlik satırı profildekinden farklı');
    await bad({ body: `${content}\n\n—\n${COMPANY.name} · ${COMPANY.address}\nMERSİS / VKN: 0123456789\n${OPTOUT}` }, 'profilde sicil numarası yokken sicil satırı');
    await bad({ body: `${content}\n\n${footer}\nEk not` }, 'ret metninden sonra ek');
    await bad({ followups: [{ ...fu, body: `Onaylı takip.\n\nSonradan eklenen cümle.\n\n${footer}` }] }, 'takip metnine ek');
    await bad({ followups: [{ ...fu, subject: 'Bambaşka bir konu' }] }, 'takibin konusu farklı');
    await bad({ followups: [{ ...fu, day: 1 }] }, 'takibin günü farklı');
    await bad({ followups: [fu, { ...fu, step: 2 }] }, 'onaylanan tek takip iki kez zamanlanamaz');
    assert.equal(await sentCount(), before);
    const r = await raw.post('/api/gmail/send', m);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([await sentCount(), r.data.scheduled.length], [before + 1, 1]);
    // Profilde tüzel ad, telefon, site ve sicil numarası varsa alt bilgi onları taşır (boşluk ve satır farkı önemsenmez).
    const full = { ...COMPANY, legal_name: 'Acme Yazılım A.Ş.', phone: '0212 000 00 00', website: 'acme.example', registry_no: '0123456789' };
    assert.equal((await raw.put('/api/state/company', { value: full })).status, 200);
    try {
      assert.equal((await approve(9004, 'onay4@firma.example', { followups: [] })).status, 200);
      const long = `—\nAcme Yazılım A.Ş. · ${COMPANY.address} · 0212 000 00 00 · acme.example\nMERSİS / VKN: 0123456789\n${OPTOUT}`;
      const m4 = mail({ to: 'onay4@firma.example', lead_id: 9004, body: `${content}\n\n${long}` });
      const wrong = await raw.post('/api/gmail/send', { ...m4, body: `${content}\n\n${long.replace('0123456789', '0123456789 — şimdi %50 indirim')}` });
      assert.deepEqual([wrong.status, wrong.data.code], [409, 'APPROVAL_MISMATCH'], 'sicil satırına ek');
      const ok = await raw.post('/api/gmail/send', m4);
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
    } finally { await raw.put('/api/state/company', { value: COMPANY }); }
  });
});
