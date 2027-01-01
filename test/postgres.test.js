// Canlı ortam PostgreSQL (Cloud SQL) kullanır; diğer testler SQLite ile koşar. Bu dosya aynı akışı gerçek bir
// Postgres üzerinde dener: şema kurulumu, eski şemadan geçiş, JSONB durum, BIGINT kimlikler, silinmezlik tetikleyicileri.
// Yalnızca TEST_DATABASE_URL verilirse çalışır (ör. postgres://kullanici@127.0.0.1:5432/postgres); her koşuda
// geçici bir veritabanı oluşturup sonunda siler.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, signedIn, OPTOUT, CRON_SECRET } = require('./helpers/server');

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const SENDER = 'gonderen@test.example';

describe('PostgreSQL üzerinde', { skip: !ADMIN_URL && 'TEST_DATABASE_URL tanımlı değil' }, () => {
  let admin, pg, s, c, dbName;
  const q = async (sql, params) => (await pg.query(sql, params)).rows;
  const mail = (id, over = {}) => ({
    to: `kisi${id}@firma${id}.example`, subject: `Konu ${id}`, body: `İlk mail.\n\n—\n${OPTOUT}`, lead_id: id,
    followups: [{ step: 1, day: 3, subject: `Re: Konu ${id}`, body: `Takip.\n\n—\n${OPTOUT}` }],
    meta: { company_key: `d:firma${id}.example`, company_name: `Firma ${id} A.Ş.`, contact_email: `kisi${id}@firma${id}.example`, contact_key: `e:kisi${id}@firma${id}.example` }, ...over
  });

  before(async () => {
    const { Client } = require('pg');
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    dbName = `alg_test_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    pg = new Client({ connectionString: String(url) });
    await pg.connect();
    // Önceki sürümün şeması: inbox tablosunda thread_id yok. Sunucu açılışta sütunu ekleyip doldurmalı.
    await pg.query(`CREATE TABLE inbox (id BIGSERIAL PRIMARY KEY, profile_id TEXT NOT NULL, lead_id BIGINT NOT NULL, message_id TEXT NOT NULL UNIQUE,
      from_addr TEXT, text TEXT, received_at TEXT NOT NULL, bounce INTEGER NOT NULL DEFAULT 0, category TEXT, reason TEXT, draft TEXT, engine TEXT, created_at TEXT NOT NULL, applied_at TEXT)`);
    await pg.query(`CREATE TABLE send_log (id BIGSERIAL PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, original_recipient TEXT, subject TEXT,
      gmail_message_id TEXT, gmail_thread_id TEXT, lead_id BIGINT, profile_id TEXT, sent_at TEXT NOT NULL)`);
    await pg.query(`INSERT INTO send_log (sender, recipient, gmail_message_id, gmail_thread_id, lead_id, profile_id, sent_at) VALUES ('${SENDER}', 'eski@x.example', 'eski-m', 'eski-konusma', 900, 'main', '2026-10-01T10:00:00.000Z')`);
    await pg.query(`INSERT INTO inbox (profile_id, lead_id, message_id, received_at, category, created_at) VALUES ('main', 900, 'eski-yanit', '2026-10-02T10:00:00.000Z', 'interested', '2026-10-02T10:00:00.000Z')`);

    // Eski yapı: leadler app_state içinde tek JSON dizisi.
    await pg.query('CREATE TABLE app_state (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TEXT)');
    await pg.query('INSERT INTO app_state (key, value) VALUES ($1, $2)', ['leads', JSON.stringify([{ id: 1, company_name: 'Eski Şirket A.Ş.', status: 'sent', email: 'Eski@X.example', campaign_id: 3 }])]);

    s = await startServer({ auth: true, env: { DATABASE_URL: String(url), ANTHROPIC_API_KEY: 'sahte-anahtar', HUBSPOT_ACCESS_TOKEN: 'sahte', DAILY_SEND_LIMIT: '6' } });
    c = await signedIn(s);
  });
  after(async () => {
    if (s) await s.stop();
    if (pg) await pg.end();
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin.end(); }
  });

  it('eski şemadaki inbox tablosuna thread_id eklenir ve gönderim kaydından doldurulur', async () => {
    assert.deepEqual(await q('SELECT thread_id FROM inbox WHERE message_id = $1', ['eski-yanit']), [{ thread_id: 'eski-konusma' }]);
  });

  it('eski lead dizisi satırlara taşınır; sürümle eşitleme JSONB üzerinde çalışır', async () => {
    assert.deepEqual(await q('SELECT id::text, campaign_id::text, email, status, version FROM leads'), [{ id: '1', campaign_id: '3', email: 'eski@x.example', status: 'sent', version: 1 }]);
    assert.deepEqual(await q("SELECT key FROM app_state WHERE key IN ('leads', 'legacy_leads')"), [{ key: 'legacy_leads' }]);
    const big = 1794733283940123; // zamana dayalı kimlik BIGINT'e sığar ve sayı olarak geri gelir
    const sync = (leads) => c.post('/api/records/sync', { profile_id: 'main', leads });
    assert.deepEqual((await sync({ upsert: [{ id: big, base: null, data: { id: big, company_name: 'Çağdaş Öğütücü', z: 1, a: { y: 2, b: 1 } } }] })).data.leads.applied, [{ id: big, version: 1 }]);
    assert.deepEqual((await sync({ upsert: [{ id: 1, base: 1, data: { id: 1, company_name: 'Eski Şirket A.Ş.', status: 'replied' } }] })).data.leads.applied, [{ id: 1, version: 2 }]);
    const stale = (await sync({ upsert: [{ id: 1, base: 1, data: { id: 1, status: 'x' } }] })).data.leads;
    assert.deepEqual([stale.applied, stale.conflicts[0].version, stale.conflicts[0].data.status], [[], 2, 'replied']);
    const rows = (await c.get('/api/records?profile=main')).data.leads;
    assert.deepEqual(rows.map((r) => [r.id, r.version]), [[1, 2], [big, 1]]);
    assert.deepEqual(rows[1].data, { id: big, company_name: 'Çağdaş Öğütücü', z: 1, a: { y: 2, b: 1 } });
    assert.equal((await c.post('/api/records/reset', { profile_id: 'main' })).data.deleted, 2);
  });

  it('uygulama durumu JSONB olarak saklanır ve Türkçe karakterler bozulmaz', async () => {
    const value = [{ id: 1, company_name: 'Çağdaş Öğütücü İşletmeleri A.Ş.', nested: { ok: true } }];
    await c.put('/api/state/existing_customers', { value });
    assert.deepEqual((await c.get('/api/state')).data.existing_customers, value);
    assert.equal((await c.get('/api/state')).data.company.name, 'Acme Yazılım');
  });

  it('geçmiş kaydı güncellenemez, silinemez, boşaltılamaz', async () => {
    await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', event_type: 'email_sent', occurred_at: new Date().toISOString(), dedupe_key: 'pg:1' }] });
    assert.equal((await c.post('/api/history', { events: [{ profile_id: 'main', company_key: 'd:x.example', event_type: 'email_sent', occurred_at: new Date().toISOString(), dedupe_key: 'pg:1' }] })).data.ignored, 1);
    await assert.rejects(pg.query("UPDATE interaction_history SET body = 'x'"), /silinmez/);
    await assert.rejects(pg.query('DELETE FROM interaction_history'), /silinmez/);
    await assert.rejects(pg.query('TRUNCATE interaction_history'), /silinmez/);
  });

  it('gönderim, takip, yanıt ve ret listesi akışı SQLite ile aynı sonucu verir', async () => {
    // Ek dosya BYTEA olarak saklanır ve maile bozulmadan eklenir.
    const bytes = require('node:crypto').randomBytes(4096);
    const up = await c.post('/api/attachments', { profile_id: 'main', name: 'Şirket Sunumu.pdf', data_base64: bytes.toString('base64') });
    assert.deepEqual([up.status, typeof up.data.file.id, up.data.file.size], [200, 'number', 4096]);
    const a = (await c.post('/api/gmail/send', mail(1, { attachments: [up.data.file.id] }))).data;
    const sentFile = (await s.world('get', 'gmail.messages'))[0].attachments[0];
    assert.deepEqual([sentFile.filename, sentFile.sha], ['Şirket Sunumu.pdf', require('node:crypto').createHash('sha1').update(bytes).digest('hex')]);
    const b = (await c.post('/api/gmail/send', mail(2, { followups: [{ ...mail(2).followups[0], attachments: [up.data.file.id] }] }))).data;
    assert.equal((await c.del(`/api/attachments/${up.data.file.id}`)).status, 409, 'zamanlanmış takibe bağlı dosya silinemez');
    assert.equal(a.scheduled.length, 1);
    assert.equal(a.sent_count, 1, 'sayaç metin değil sayı');

    // Lead 1 yanıt verir, lead 2'nin takibinin vakti gelir.
    const mid = await s.world('gmailIncoming', { account: SENDER, threadId: a.thread_id, from: 'kisi1@firma1.example', text: 'Perşembe görüşelim.' });
    await pg.query("UPDATE scheduled_sends SET due_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = $1", [b.thread_id]);
    const tick = (await s.cron()).data;
    assert.deepEqual([tick.replies, tick.sent, tick.errors], [1, 1, []]);
    // Geçmişteki olaylar HubSpot'a not olarak düşer (crm_log birleştirmesi Postgres'te de çalışır) ve tekrar gitmez.
    assert.deepEqual([tick.crm.synced, tick.crm.error], [2, null]);
    assert.equal((await s.cron()).data.crm.synced, 0);
    assert.deepEqual(await q('SELECT thread_id, status, reason FROM scheduled_sends ORDER BY id'),
      [{ thread_id: a.thread_id, status: 'cancelled', reason: 'reply' }, { thread_id: b.thread_id, status: 'sent', reason: null }]);
    const hist = await q("SELECT company_key, event_type, category, note FROM interaction_history WHERE company_key LIKE 'd:firma%' ORDER BY id");
    assert.deepEqual(hist, [
      { company_key: 'd:firma1.example', event_type: 'reply_received', category: 'İlgili — görüşme istiyor', note: null },
      { company_key: 'd:firma2.example', event_type: 'email_sent', category: null, note: 'Takip 1 · Ek: Şirket Sunumu.pdf' }
    ]);

    const sync = (await c.post('/api/inbox/sync', { profile_id: 'main' })).data;
    const row = sync.pending.find((p) => p.message_id === mid);
    assert.deepEqual([row.lead_id, typeof row.id, row.thread_id, row.bounce, row.draft], [1, 'number', a.thread_id, false, ['Teşekkürler, [gün/saat] uygun mu?']]);
    assert.deepEqual(row.extra, { follow_up_on: null, referral: null }, 'eski şemaya eklenen extra sütunu okunuyor');
    await c.post('/api/inbox/ack', { ids: sync.pending.map((p) => p.id) });

    // Cevap gönderme, gönderim durumu ve bounce freninin "devam et" kaydı (JSONB).
    assert.equal((await c.post('/api/gmail/reply', { thread_id: a.thread_id, body: 'Cevap metni.' })).status, 200);
    const d = (await c.get('/api/deliverability')).data;
    assert.deepEqual([d.limit, d.used_24h, d.bounce.sent, d.bounce.bounced, d.bounce.paused], [6, 4, 2, 0, false]);
    assert.equal((await c.post('/api/deliverability/resume')).data.bounce.sent, 0);
    assert.deepEqual((await c.post('/api/inbox/sync', { profile_id: 'main' })).data.pending, []);
    const steps = (await c.get('/api/sequences?profile=main')).data.steps;
    assert.deepEqual(steps.map((x) => [x.lead_id, x.step]), [[1, 1], [2, 1]]);

    // Ret listesi ve günlük limit.
    await s.world('gmailIncoming', { account: SENDER, from: 'Kişi 3 <kisi3@firma3.example>', subject: 'Listeden çıkar', text: '' });
    assert.equal((await s.cron()).data.opt_outs, 1);
    assert.equal((await c.post('/api/gmail/send', mail(3))).status, 409);
    for (const id of [4, 5]) assert.equal((await c.post('/api/gmail/send', mail(id))).status, 200);
    assert.equal((await c.post('/api/gmail/send', mail(7))).status, 429, 'takip ve cevap dahil 6 gönderim sonrası limit');

    // Yanıt lead kaydına sunucuda işlenir (sürümlü güncelleme ve JSON sütunu Postgres'te de çalışır).
    const t4 = (await q('SELECT gmail_thread_id FROM send_log WHERE lead_id = 4'))[0].gmail_thread_id;
    await c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [{ id: 4, base: 1, data: { id: 4, campaign_id: 1, company_name: 'Firma 4', email: 'kisi4@firma4.example', status: 'sent', gmail_thread_id: t4 } }] } });
    await s.world('gmailIncoming', { account: SENDER, threadId: t4, from: 'kisi4@firma4.example', text: 'Fiyat teklifi alabilir miyiz?' });
    assert.deepEqual((await s.cron()).data.applied, { replies: 1, bounces: 0, later: 0 });
    const rec = (await c.get('/api/records?profile=main')).data.leads.find((l) => l.id === 4);
    // Sürüm 1: gönderimden önce yazılan onaylı kayıt; 2: konuşma kimliği; 3: yanıt işlendi; 4: sıcak yanıt için HubSpot fırsatı kayda yazıldı.
    assert.deepEqual([rec.version, rec.data.status, typeof rec.data.reply.category, rec.data.gmail_seen.length, Boolean(rec.data.crm && rec.data.crm.deal_id)], [4, 'replied', 'string', 1, true]);
    assert.deepEqual(await q('SELECT status FROM leads WHERE id = 4'), [{ status: 'replied' }]);

    // Aday havuzu: sentetik adaylar, karar ve ölçütler Postgres'te de çalışır (JSONB veri, BIGSERIAL kimlik).
    const pool = (await c.post('/api/potential/demo', { seed: 2 })).data;
    assert.ok(pool.rows.length > 50 && typeof pool.rows[0].id === 'number' && Array.isArray(pool.rows[0].reasons));
    const fb = (await c.post('/api/potential/feedback', { id: pool.rows[0].id, verdict: 'not_worth', reason: 'Çok küçük', seconds: 42 })).data;
    assert.deepEqual([fb.metrics.decided, fb.metrics.median_seconds, fb.rows[0].feedback.reason], [1, 42, 'Çok küçük']);
    assert.equal((await c.put('/api/potential/baseline', { acceptance_percent: 30, minutes_per_prospect: 10 })).data.run.baseline.acceptance_rate, 0.3);
  });

  it('haftalık özet kaydı düz metin olsa da arka plan görevi çökmez; ikinci çalışma yeniden göndermez', async () => {
    // Canlıda görülen durum: JSONB içindeki düz metni Postgres çözülmüş verir, yeniden çözmek hata veriyordu.
    await pg.query(`INSERT INTO app_state (key, value, updated_at) VALUES ('digest_sent', '"1999-01-04"'::jsonb, 'x') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    const company = (await c.get('/api/state')).data.company;
    await c.put('/api/state/company', { value: { ...company, notify_email: 'satis@acme.example', weekly_digest: 'on' } });
    const tick = () => fetch(`${s.url}/api/cron/tick`, { method: 'POST', headers: { 'X-Cron-Secret': CRON_SECRET } });
    const first = await tick();
    assert.equal(first.status, 200);
    const second = await tick();
    assert.equal(second.status, 200);
    assert.equal((await second.json()).digest, null, 'aynı hafta ikinci kez denenmez');
    const { rows } = await pg.query(`SELECT value FROM app_state WHERE key = 'digest_sent'`);
    assert.equal(typeof rows[0].value, 'object');
    await c.put('/api/state/company', { value: company });
  });

  it('asistan: sohbet JSONB durumda saklanır; adım kilidi ve öneri kararı SQLite ile aynı çalışır', async () => {
    const at = new Date(Date.now() - 2 * 86400000).toISOString();
    const lead = { id: 5001, data: { id: 5001, campaign_id: 3, contact_name: 'Çağla', contact_surname: 'Öztürk', company_name: 'Şişli Örme A.Ş.', email: 'cagla@sisliorme.example', sector: 'Tekstil',
      city: 'İstanbul', title: 'Operasyon Müdürü', status: 'replied', send_mode: 'gmail', sent_at: at, human_approved: true, ai_email_content: 'x',
      reply: { text: 'Görüşelim.', received_at: at, category: 'interested', source: 'gmail' } } };
    assert.equal((await c.post('/api/records/sync', { profile_id: 'main', leads: { upsert: [lead], remove: [] } })).status, 200);
    await s.world('set', 'ai.assistant', [{ tools: [{ name: 'find_leads', input: {} }, { name: 'campaign_overview', input: {} }, { name: 'sending_status', input: {} }] },
      { tools: [{ name: 'propose_deal', input: { person: 'l1', reason: 'Olumlu yanıt verdi.' } }] }, { text: 'Öneri hazır.' }]);
    const made = await c.post('/api/assistant/chats', { profile_id: 'main', text: 'Çağla Öztürk için fırsat öner' });
    assert.equal(made.status, 200, JSON.stringify(made.data));
    const id = made.data.chat.id;
    assert.equal(typeof id, 'number', 'BIGINT kimlik sayı olarak döner');
    // Aynı anda iki adım: kilidi yalnızca biri alır (etkilenen satır sayısı Postgres'te de doğru okunmalı).
    await s.world('set', 'ai.delay', 200);
    const both = await Promise.all([c.post(`/api/assistant/chats/${id}/step`), c.post(`/api/assistant/chats/${id}/step`)]);
    await s.world('set', 'ai.delay', 0);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    let chat = both.find((r) => r.status === 200).data.chat;
    for (let i = 0; i < 6 && chat.status === 'running'; i++) chat = (await c.post(`/api/assistant/chats/${id}/step`)).data.chat;
    assert.equal(chat.status, 'idle');
    assert.deepEqual(await q('SELECT jsonb_typeof(state) AS kind, status, lock_until, profile_id FROM assistant_chats WHERE id = $1', [id]), [{ kind: 'object', status: 'idle', lock_until: null, profile_id: 'main' }]);
    const answer = chat.turns[chat.turns.length - 1];
    assert.deepEqual([answer.text, answer.error, answer.proposals.map((p) => [p.person, p.status]), answer.evidence.map((e) => e.tool)],
      ['Öneri hazır.', null, [['l1', 'pending']], ['find_leads', 'campaign_overview', 'sending_status']]);
    assert.deepEqual([chat.refs.l1.name, chat.refs.l1.lead_id, chat.turns[0].text, chat.turns[0].masked[0].text], ['Çağla Öztürk', 5001, 'Çağla Öztürk için fırsat öner', 'Çağla Öztürk']);
    assert.ok(Object.values(chat.refs).some((r) => r.email === SENDER), 'gönderim kutusu koduyla gelir');
    assert.equal(JSON.stringify((await s.world('get', 'ai.calls')).filter((x) => x.kind === 'assistant')).includes('Çağla'), false, 'ad modele gitmez');
    // Öneri kararı: önce üstlenilir, sonra sonucu yazılır. Aynı anda gelen iki üstlenmeden yalnızca biri yazılır
    // (ikisi de öneriyi "bekliyor" okur; ikincinin yazması zaman damgası tutmadığı için reddedilir).
    const decide = (outcome) => c.post(`/api/assistant/chats/${id}/proposals/p1`, { outcome });
    const claims = await Promise.all([decide('confirming'), decide('confirming')]);
    assert.deepEqual(claims.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual([(await decide('confirming')).status, (await decide('opened')).status, (await decide('failed')).status], [409, 200, 409]);
    const list = (await c.get('/api/assistant/chats?profile=main')).data;
    assert.deepEqual([list.chats.length, list.chats[0].id, list.chats[0].turns[1].proposals[0].status, list.daily.used], [1, id, 'opened', 3]);
  });

  it('veriler sıfırlanınca bekleyen takipler iptal olur; tam sıfırlama Gmail bağlantısını siler', async () => {
    await c.put('/api/state/reset_at', { value: new Date().toISOString() });
    assert.deepEqual(await q("SELECT COUNT(*)::int AS n FROM scheduled_sends WHERE status = 'scheduled'"), [{ n: 0 }]);
    assert.equal((await c.post('/api/admin/reset', { confirm: 'SIFIRLA' })).data.gmail_disconnected, 1);
    assert.deepEqual(await q('SELECT COUNT(*)::int AS n FROM oauth_tokens'), [{ n: 0 }]);
    assert.ok((await q('SELECT COUNT(*)::int AS n FROM interaction_history'))[0].n >= 3, 'geçmiş korunur');
    assert.deepEqual(await q('SELECT COUNT(*)::int AS n FROM assistant_chats'), [{ n: 0 }], 'asistan sohbetleri silinir');
  });
});
