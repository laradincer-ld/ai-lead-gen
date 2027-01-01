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

  it('resmî tatilde pencere kapalıdır: sabit tarihler, yıla göre değişen bayramlar ve elle eklenen günler', () => {
    const at = (iso) => sequences.inSendWindow(new Date(iso));
    assert.equal(at('2027-01-01T09:00:00Z'), false, '1 Ocak 2027 Cuma');
    assert.equal(at('2027-01-04T09:00:00Z'), true, '4 Ocak 2027 Pazartesi');
    assert.equal(at('2027-04-23T09:00:00Z'), false, '23 Nisan');
    assert.equal(at('2027-10-29T09:00:00Z'), false, '29 Ekim');
    assert.equal(at('2027-03-09T09:00:00Z'), false, 'Ramazan Bayramı 2027');
    assert.equal(at('2027-05-17T09:00:00Z'), false, 'Kurban Bayramı 2027');
    assert.equal(at('2026-12-31T21:30:00Z'), false, 'UTC 31 Aralık 21:30 = İstanbul 1 Ocak 00:30');
    assert.equal(at('2027-02-10T09:00:00Z'), true, 'sıradan bir Çarşamba');
    process.env.SEND_HOLIDAYS = '2027-02-10, 2027-02-11';
    try { assert.equal(at('2027-02-10T09:00:00Z'), false, 'elle eklenen gün'); } finally { delete process.env.SEND_HOLIDAYS; }
    assert.equal(sequences.isHoliday(new Date('2027-01-01T09:00:00Z')), true);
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

  it('SEND_WINDOW=off pencereyi kapatır; tatil denetimini de (testler buna güvenir)', () => {
    process.env.SEND_WINDOW = 'off';
    try {
      assert.equal(sequences.inSendWindow(new Date('2026-11-15T01:00:00Z')), true);
      assert.equal(sequences.inSendWindow(new Date('2027-01-01T09:00:00Z')), true, 'tatil günü');
    } finally { delete process.env.SEND_WINDOW; }
  });

  it('tatil günü İstanbul saatine göre başlar ve biter; 2027 ve 2028 listesi eksiksizdir', () => {
    const on = (iso) => sequences.isHoliday(new Date(iso));
    assert.deepEqual([on('2026-12-31T20:59:59Z'), on('2026-12-31T21:00:00Z'), on('2027-01-01T20:59:59Z'), on('2027-01-01T21:00:00Z')], [false, true, true, false]);
    const fixed = ['01-01', '04-23', '05-01', '05-19', '07-15', '08-30', '10-29'];
    const moving = { 2027: ['03-09', '03-10', '03-11', '05-16', '05-17', '05-18', '05-19'], 2028: ['02-26', '02-27', '02-28', '05-05', '05-06', '05-07', '05-08'] };
    for (const year of [2027, 2028]) {
      const want = [...new Set([...fixed, ...moving[year]])].sort();
      const got = [];
      for (let t = Date.UTC(year, 0, 1, 9); t < Date.UTC(year + 1, 0, 1); t += 86400000) if (on(new Date(t).toISOString())) got.push(new Date(t).toISOString().slice(5, 10));
      assert.deepEqual(got, want, String(year));
    }
  });

  it('SEND_HOLIDAYS: virgül, noktalı virgül ya da boşlukla ayrılır; gün.ay.yıl da kabul edilir, tanınmayan değer kayda yazılır', () => {
    const at = (iso) => sequences.inSendWindow(new Date(iso));
    const errors = [], orig = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try {
      process.env.SEND_HOLIDAYS = '2027-02-09;2027-02-10 11.02.2027';
      assert.deepEqual([at('2027-02-09T09:00:00Z'), at('2027-02-10T09:00:00Z'), at('2027-02-11T09:00:00Z'), at('2027-02-12T09:00:00Z')], [false, false, false, true]);
      assert.deepEqual(errors, []);
      process.env.SEND_HOLIDAYS = '2027-2-10, 2027-02-12';
      assert.deepEqual([at('2027-02-10T09:00:00Z'), at('2027-02-12T09:00:00Z')], [true, false], 'tanınmayan gün tatil sayılmaz, tanınan sayılır');
      at('2027-02-10T10:00:00Z');
      assert.equal(errors.length, 1, 'aynı değer için bir kez yazılır');
      assert.match(errors[0], /SEND_HOLIDAYS[\s\S]*2027-2-10/);
    } finally { console.error = orig; delete process.env.SEND_HOLIDAYS; }
  });
});
