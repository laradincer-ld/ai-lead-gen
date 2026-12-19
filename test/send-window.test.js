// Takip mailleri yalnızca hafta içi 09:00–18:00 (İstanbul) arasında gider. Saat dışarıdan verilebildiği için
// arka plan görevi burada sunucu olmadan, sahte Gmail ile doğrudan çalıştırılır.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'alg-window-')), 'test.db');
delete process.env.SEND_WINDOW;
const db = require('../db');
const sequences = require('../sequences');

describe('gönderim saati penceresi', () => {
  const sent = [];
  let seq;
  before(async () => {
    await db.init();
    seq = sequences.create({
      db, llm: { isConfigured: () => false }, auth: { loadRefreshToken: async () => 'tok' },
      gmail: { repliesForThreads: async () => [], optOutRequests: async () => [] },
      loadCompany: async () => ({}), suppressionList: async () => [], insertHistory: async () => 0,
      aiAllowed: async () => false, recordAiUse: async () => {},
      sendTracked: async (m) => { sent.push(m); return { id: `m${sent.length}`, redirected_to: null }; }
    });
    await db.run(`INSERT INTO scheduled_sends (profile_id, lead_id, step, sender, recipient, subject, body, thread_id, due_at, status, created_at)
      VALUES ('main', 1, 1, 'g@test.example', 'a@b.example', 'Re: x', 'metin', 't1', '2020-01-01T00:00:00.000Z', 'scheduled', '2020-01-01T00:00:00.000Z')`);
  });

  it('saat sınırları İstanbul saatine göredir', () => {
    const at = (iso) => sequences.inSendWindow(new Date(iso));
    assert.equal(at('2026-11-16T06:00:00Z'), true, 'Pazartesi 09:00');
    assert.equal(at('2026-11-16T05:59:00Z'), false, 'Pazartesi 08:59');
    assert.equal(at('2026-11-16T14:59:00Z'), true, 'Pazartesi 17:59');
    assert.equal(at('2026-11-16T15:00:00Z'), false, 'Pazartesi 18:00');
    assert.equal(at('2026-11-20T21:30:00Z'), false, 'UTC Cuma 21:30 = İstanbul Cumartesi 00:30');
    assert.equal(at('2026-11-14T09:00:00Z'), false, 'Cumartesi öğlen');
    assert.equal(at('2026-11-15T09:00:00Z'), false, 'Pazar öğlen');
  });

  it('pencere dışında vakti gelen takip bekler, pencere açılınca gider', async () => {
    const sunday = await seq.tick(new Date('2026-11-15T09:00:00Z'));
    assert.deepEqual([sunday.sent, sunday.waiting, sunday.in_window, sent.length], [0, 1, false, 0]);
    const monday = await seq.tick(new Date('2026-11-16T07:00:00Z'));
    assert.deepEqual([monday.sent, monday.waiting, monday.in_window, sent.length], [1, 0, true, 1]);
    assert.deepEqual([sent[0].threadId, sent[0].to], ['t1', 'a@b.example']);
  });

  it('SEND_WINDOW=off pencereyi kapatır', () => {
    process.env.SEND_WINDOW = 'off';
    assert.equal(sequences.inSendWindow(new Date('2026-11-15T01:00:00Z')), true);
    delete process.env.SEND_WINDOW;
  });
});
