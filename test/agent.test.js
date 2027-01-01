// Kampanya ajanı: hedefi alır, firmaları araştırır, kişileri bulur ve onaya hazır bir liste çıkarır. Mail göndermez,
// lead kaydetmez; sonucu kullanıcı içe aktarır. Modele kişi adı ve e-postası gitmez; her çalıştırmanın bütçesi vardır.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers/server');
const { loadClient } = require('./helpers/client');

const PROFILE = { name: 'Lojiq', offering: 'Depo yönetimi yazılımı', description: 'Depo ve sevkiyat süreçlerini yönetiyoruz.', address: 'Örnek Mah. 1, İstanbul', cta: 'kısa bir görüşme' };
const ICP = { sector: 'lojistik', location: 'İstanbul', target_titles: 'Operasyon Müdürü', pain_points: 'stok farkları' };
const found = (o) => ({ name: '', domain: '', sector: 'Lojistik', city: 'İstanbul', employee_estimate: '100-250', why_fit: 'Depo işletiyor.', signal: '', source_url: 'https://dernek.example/uyeler', ...o });
const RESEARCH = {
  pauseFirst: false, results: [{ url: 'https://dernek.example/uyeler' }], text: 'Alfa, Beta, Gama, Mevcut.',
  companies: [found({ name: 'Alfa Lojistik A.Ş.', domain: 'alfa.example', signal: 'Yeni depo açtı.' }), found({ name: 'Beta Depo', domain: 'beta.example' }),
    found({ name: 'Gama Nakliyat', domain: 'gama.example' }), found({ name: 'Mevcut Müşteri Lojistik A.Ş.', domain: 'mevcut.example' })]
};
const person = (first, last, domain, position, status = 'valid') => ({ value: `${first}.${last}@${domain}`.toLowerCase(), first_name: first, last_name: last, position, verification: { status } });
const HUNTER = {
  'alfa.example': { emails: [person('Zeynep', 'Arslan', 'alfa.example', 'Muhasebe Uzmanı'), person('Elif', 'Kaya', 'alfa.example', 'Operasyon Müdürü')] },
  'beta.example': { emails: [person('Murat', 'Demirtas', 'beta.example', 'Genel Müdür', 'accept_all')] },
  'gama.example': { emails: [] }
};

async function setup(env = {}) {
  const s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar', HUNTER_API_KEY: 'sahte-hunter', ...env } });
  const c = s.client();
  await c.put('/api/state/company', { value: PROFILE });
  await c.put('/api/state/existing_customers', { value: [{ company_name: 'Mevcut Müşteri Lojistik', domain: '' }] });
  await s.world('set', 'ai.research', RESEARCH);
  await s.world('set', 'hunter.domains', HUNTER);
  return { s, c };
}
const start = (c, over = {}) => c.post('/api/agent/runs', { profile_id: 'main', campaign_id: 7, goal: 'İstanbul\'da lojistik firmalarının operasyon müdürlerine ulaş', target: 3, icp: ICP, ...over });
async function drive(c, id, max = 12) {
  let run;
  for (let i = 0; i < max; i++) {
    run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;
    if (!run || run.status !== 'running') break;
  }
  return run;
}

describe('kampanya ajanı: alan adı olmayan firma', () => {
  let s, c;
  before(async () => {
    ({ s, c } = await setup());
    await s.world('set', 'ai.research', { ...RESEARCH, companies: [found({ name: 'Delta Tekstil Sanayi ve Ticaret A.Ş.' }), found({ name: 'Epsilon Giyim' }), found({ name: 'Omikron Moda Tekstil Sanayi A.Ş.' })] });
    await s.world('set', 'hunter.companies', {
      // Hunter ticaret unvanını tanımaz; kısaltılmış adla bulur.
      'delta tekstil': { domain: 'delta.example', organization: 'Delta Tekstil', emails: [person('Selin', 'Aydin', 'delta.example', 'Operasyon Müdürü')] },
      // Benzer adlı başka kuruluş dönerse alan adı kabul edilmez.
      'epsilon giyim': { domain: 'baska.example', organization: 'Depsilon Giyim', emails: [person('Can', 'Yurt', 'baska.example', 'Operasyon Müdürü')] },
      // Kuruluş adı bitişik yazılmış olabilir.
      'omikron moda': { domain: 'omikron.example', organization: 'Omikronmoda', emails: [] }
    });
  });
  after(() => s.stop());

  it('alan adını şirket adıyla arar; kuruluş adı tutuyorsa kabul eder, tutmuyorsa kişi önermez', async () => {
    const run = await drive(c, (await start(c)).data.run.id);
    assert.equal(run.status, 'done', JSON.stringify(run.steps));
    const calls = (await s.world('get', 'hunter.calls')).filter((x) => x.path === '/domain-search');
    assert.deepEqual(calls.map((x) => [x.query.company || '', x.query.domain || '']), [['delta tekstil', ''], ['epsilon giyim', ''], ['epsilon', ''], ['omikron moda tekstil', ''], ['omikron moda', '']]);
    assert.equal(run.used.hunter, 3);
    assert.deepEqual(run.result.leads.map((l) => [l.company.name, l.company.domain, l.company.domain_source, l.contact.email]), [
      ['Delta Tekstil Sanayi ve Ticaret A.Ş.', 'delta.example', 'hunter', 'selin.aydin@delta.example']
    ]);
    assert.match(run.steps.find((x) => x.tool === 'find_contacts').text, /1 firmada kişi bulundu, 2 firmada bulunamadı/);
    // Kişisi çıkmasa da bulunan alan adı firmada kalır.
    const state = JSON.parse(s.db().prepare('SELECT state FROM agent_runs WHERE id = ?').get(run.id).state);
    const companies = Object.values(state.companies).map((x) => [x.name, x.domain, x.domain_source || '']);
    assert.deepEqual(companies, [['Delta Tekstil Sanayi ve Ticaret A.Ş.', 'delta.example', 'hunter'], ['Epsilon Giyim', '', ''], ['Omikron Moda Tekstil Sanayi A.Ş.', 'omikron.example', 'hunter']]);
    const sent = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent').map((x) => x.system + x.user).join('\n');
    for (const secret of ['Selin', 'Aydin', 'Can', 'Yurt', 'baska.example']) assert.ok(!sent.includes(secret), secret);
  });

  it('adı bulunamayan firmayı ikinci kez sormak yeni arama harcamaz', async () => {
    await s.world('set', 'ai.agent', [
      { tools: [{ name: 'research_companies', input: { focus: 'x', count: 3 } }] },
      { tools: [{ name: 'find_contacts', input: { companies: ['c1', 'c2', 'c3'], titles: 'Operasyon Müdürü' } }] },
      { tools: [{ name: 'find_contacts', input: { companies: ['c2', 'c3'], titles: 'Depo Müdürü' } }] },
      { tools: [{ name: 'finish', input: { summary: 'Bitti.', picks: [{ ref: 'c1', reason: 'Uygun.' }] } }] }
    ]);
    await s.world('set', 'ai.research', { ...RESEARCH, companies: [found({ name: 'Delta Tekstil Sanayi ve Ticaret A.Ş.' }), found({ name: 'Epsilon Giyim' }), found({ name: 'Zeta Moda' })] });
    const before = (await s.world('get', 'hunter.calls')).length;
    const run = await drive(c, (await start(c, { goal: 'Tekstil firmalarının operasyon müdürlerine ulaş (ikinci)' })).data.run.id);
    assert.equal(run.status, 'done', JSON.stringify(run.steps));
    assert.equal(run.used.hunter, 3);
    // delta tekstil, epsilon giyim, epsilon, zeta moda: ikinci soruş yeni istek atmaz.
    assert.equal((await s.world('get', 'hunter.calls')).length - before, 4);
  });
});

describe('kampanya ajanı (sunucu)', () => {
  let s, c, run;
  before(async () => { ({ s, c } = await setup()); });
  after(() => s.stop());

  it('hedeften onaya hazır listeye gider: araştırır, kişi bulur, seçer ve gerekçesini yazar', async () => {
    const r = await start(c);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.run.status, r.data.run.used.turns, r.data.run.steps.length], ['running', 0, 0]);
    run = await drive(c, r.data.run.id);
    assert.equal(run.status, 'done', JSON.stringify(run.steps));
    assert.deepEqual(run.used, { turns: 3, research: 1, hunter: 3 });
    assert.deepEqual(run.result.leads.map((l) => [l.company.name, l.contact.email, l.contact.title, l.contact.title_match]), [
      ['Alfa Lojistik A.Ş.', 'elif.kaya@alfa.example', 'Operasyon Müdürü', true],   // hedef unvan, muhasebeciye tercih edilir
      ['Beta Depo', 'murat.demirtas@beta.example', 'Genel Müdür', false]
    ]);
    assert.equal(run.result.leads[0].reason, 'Hedefe uygun, kişi bulundu.');
    assert.equal(run.result.summary, '2 firma hazır.');
    // Mevcut müşteri araştırmada elenir; kişisi bulunmayan firma listede yoktur ama adım kaydında görünür.
    assert.ok(!JSON.stringify(run.result).includes('Mevcut Müşteri'));
    assert.deepEqual(run.steps.filter((x) => x.type === 'tool').map((x) => x.tool), ['research_companies', 'find_contacts', 'finish']);
    assert.match(run.steps.find((x) => x.tool === 'find_contacts').text, /2 firmada kişi bulundu, 1 firmada bulunamadı/);
  });

  it('modele kişi adı ve e-postası gitmez; yalnızca firma, unvan ve doğrulama durumu gider', async () => {
    const calls = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent');
    assert.equal(calls.length, 3);
    const sent = calls.map((x) => x.system + x.user).join('\n');
    for (const secret of ['Elif', 'Kaya', 'Zeynep', 'Murat', 'Demirtas', 'elif.kaya', '@alfa.example', '@beta.example']) assert.ok(!sent.includes(secret), secret);
    assert.match(sent, /Operasyon Müdürü/);
    assert.match(sent, /Alfa Lojistik/);
    assert.match(calls[0].system, /mail göndermezsin/i);
    assert.deepEqual(calls[0].tools.map((t) => t.name), ['research_companies', 'find_contacts', 'finish']);
    assert.equal(calls[0].fallbacks, 'default');
  });

  it('ajan lead kaydetmez ve mail göndermez; sonuç yalnızca çalıştırma kaydında durur', async () => {
    const rec = (await c.get('/api/records?profile=main')).data;
    assert.deepEqual([rec.leads.length, rec.campaigns.length], [0, 0]);
    assert.equal((await s.world('get', 'gmail.messages')).length, 0);
    const list = (await c.get('/api/agent/runs?profile=main')).data.runs;
    assert.deepEqual(list.map((x) => [x.id, x.status, x.goal]), [[run.id, 'done', run.goal]]);
    assert.equal(JSON.stringify(list).includes('"messages"'), false, 'model konuşması tarayıcıya dönmez');
  });

  it('biten çalıştırmada adım atılmaz; içe aktarıldığı işaretlenir', async () => {
    const again = await c.post(`/api/agent/runs/${run.id}/step`);
    assert.deepEqual([again.status, again.data.run.used.turns], [200, 3]);
    assert.equal((await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent').length, 3);
    const done = await c.post(`/api/agent/runs/${run.id}/imported`);
    assert.ok(done.data.run.imported_at);
    assert.equal((await c.post('/api/agent/runs/999/step')).status, 404);
  });

  it('eksik hedef ya da profil reddedilir', async () => {
    assert.equal((await start(c, { goal: '  ' })).status, 400);
    assert.equal((await start(c, { profile_id: 'Geçersiz Profil' })).status, 400);
  });
});

describe('kampanya ajanı: bütçe ve hata yolları', () => {
  let s, c;
  before(async () => { ({ s, c } = await setup({ AGENT_MAX_TURNS: '4' })); });
  after(() => s.stop());
  const tool = (name, input) => ({ tools: [{ name, input }] });
  const lastResult = async () => {
    const calls = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent');
    return calls[calls.length - 1].user;
  };

  it('araştırma ve kişi arama bütçesi dolunca araç çalışmaz, ajana söylenir; adım sınırında elindekiyle biter', async () => {
    await s.world('set', 'ai.agent', [tool('research_companies', { focus: 'soğuk zincir', count: 5 }), tool('research_companies', { focus: 'e-ticaret', count: 5 }),
      tool('research_companies', { focus: 'üçüncü', count: 5 }), tool('find_contacts', { companies: ['c1', 'c9'], titles: 'Depo Müdürü' })]);
    const id = (await start(c, { target: 3 })).data.run.id;
    await c.post(`/api/agent/runs/${id}/step`);
    await c.post(`/api/agent/runs/${id}/step`);
    let run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;
    assert.equal(run.used.research, 2, 'üçüncü araştırma yapılmaz');
    run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;   // dördüncü tur: kişi arama (bilinmeyen c9 hata döner)
    assert.equal(run.status, 'running');
    assert.equal(run.used.hunter, 1);
    run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;   // tur sınırı: model çağrılmaz
    assert.equal(run.status, 'done');
    assert.match(run.result.summary, /adım sınırı/i);
    assert.deepEqual(run.result.leads.map((l) => l.company.name), ['Alfa Lojistik A.Ş.'], 'kişisi bulunan firma sonuçta kalır');
    const calls = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent');
    assert.equal(calls.length, 4);
    assert.match(calls[3].user, /araştırma bütçesi doldu/i);
    assert.match(await lastResult(), /araştırma bütçesi doldu/i);
    // İkinci araştırma aynı firmaları yeniden önermez (hepsi ilkinde bulunmuştu).
    assert.match(calls[2].user, /\\"companies\\":\[\]/);
    // Odak, araştırma istemine eklenir.
    const research = (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'research');
    assert.match(research[0].user, /soğuk zincir/);
  });

  it('kullanıcı durdurabilir; durdurulan çalıştırma model çağırmaz', async () => {
    const id = (await start(c)).data.run.id;
    const before = (await s.world('get', 'ai.calls')).length;
    assert.equal((await c.post(`/api/agent/runs/${id}/stop`)).data.run.status, 'stopped');
    assert.equal((await c.post(`/api/agent/runs/${id}/step`)).data.run.status, 'stopped');
    assert.equal((await s.world('get', 'ai.calls')).length, before);
  });

  it('model hatası çalıştırmayı durdurur ve nedenini yazar; ret de öyle', async () => {
    await s.world('set', 'ai.agent', [{ status: 400, error: 'geçersiz istek' }]);
    let id = (await start(c)).data.run.id;
    let run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;
    assert.equal(run.status, 'failed');
    assert.equal(run.error, 'Claude API isteği reddetti: geçersiz istek', 'API\'nin ham gövdesi değil, içindeki ileti');
    await s.world('set', 'ai.agent', [{ stop_reason: 'refusal' }]);
    id = (await start(c)).data.run.id;
    run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;
    assert.deepEqual([run.status, /reddetti/.test(run.error)], ['failed', true]);
  });

  it('ajan araç çağırmadan biterse kişisi bulunan firmalarla sonuçlanır', async () => {
    await s.world('set', 'ai.agent', [tool('research_companies', { focus: '', count: 5 }), tool('find_contacts', { companies: ['c1', 'c2'], titles: '' }), { text: 'İki firma hazır.' }]);
    await s.world('set', 'ai.research', { ...RESEARCH, companies: [found({ name: 'Delta Kargo', domain: 'alfa.example' }), found({ name: 'Epsilon Depo', domain: 'beta.example' })] });
    const run = await drive(c, (await start(c)).data.run.id);
    assert.equal(run.status, 'done');
    assert.equal(run.result.summary, 'İki firma hazır.');
    assert.deepEqual(run.result.leads.map((l) => l.company.name), ['Delta Kargo', 'Epsilon Depo']);
  });
});

describe('kampanya ajanı: yapılandırma', () => {
  it('Claude anahtarı yoksa başlamaz; Hunter yoksa ajan firmaları kişisiz getirir', async () => {
    let s = await startServer();
    try { assert.equal((await start(s.client())).data.code, 'AI_NOT_CONFIGURED'); } finally { await s.stop(); }
    s = await startServer({ env: { ANTHROPIC_API_KEY: 'sahte-anahtar' } });
    try {
      const c = s.client();
      await c.put('/api/state/company', { value: PROFILE });
      await s.world('set', 'ai.research', RESEARCH);
      await s.world('set', 'ai.agent', [{ tools: [{ name: 'research_companies', input: { focus: '', count: 5 } }] }, { tools: [{ name: 'find_contacts', input: { companies: ['c1'], titles: '' } }] },
        { tools: [{ name: 'finish', input: { summary: 'Kişi aranamadı.', picks: [{ ref: 'c1', reason: 'Uygun.' }, { ref: 'c77', reason: 'yok' }] } }] }]);
      const run = await drive(c, (await start(c)).data.run.id);
      assert.equal(run.status, 'done');
      assert.deepEqual(run.result.leads.map((l) => [l.company.name, l.contact]), [['Alfa Lojistik A.Ş.', null]]);
      assert.equal((await s.world('get', 'hunter.calls')).length, 0);
    } finally { await s.stop(); }
  });

  it('demo modunda ajan başlatılamaz', async () => {
    const s = await startServer({ env: { DEMO_MODE: '1' } });
    try { assert.equal((await start(s.client())).data.code, 'DEMO_READONLY'); } finally { await s.stop(); }
  });
});

describe('kampanya ajanı (tarayıcı)', () => {
  let s, c, ui;
  before(async () => {
    ({ s, c } = await setup());
    ui = loadClient({ request: c, confirm: () => true });
    await ui.store.sync();
    ui.app.init();
    await ui.app.loadAccount();
    await ui.app.checkAiStatus();
    ui.app._addCampaign('Lojistik İstanbul', ICP);
  });
  after(() => s.stop());

  it('ajan sonucu içe aktarılınca leadler kişisiyle pipeline\'a girer, mailler üretilir ve onay bekler', async () => {
    ui.element('agent-goal').value = 'İstanbul\'da lojistik firmalarının operasyon müdürlerine ulaş';
    ui.element('agent-target').value = '3';
    await ui.app.startAgent();
    const run = ui.app._agentRun;
    assert.equal(run.status, 'done', JSON.stringify(ui.toasts));
    assert.equal(ui.app._agentPicked.size, 2);
    ui.app.toggleAgentPick('c2', false);
    ui.app.toggleAgentPick('c2', true);
    await ui.app.importAgentResult();
    const leads = JSON.parse(JSON.stringify(ui.store.getLeads()));   // sahte tarayıcının dizileri başka bir bağlamdan gelir
    assert.deepEqual(leads.map((l) => [l.company_name, l.email, l.title, l.status, l.human_approved, l.data_source]), [
      ['Alfa Lojistik A.Ş.', 'elif.kaya@alfa.example', 'Operasyon Müdürü', 'email_ready', false, 'agent'],
      ['Beta Depo', 'murat.demirtas@beta.example', 'Genel Müdür', 'email_ready', false, 'agent']
    ]);
    assert.ok(leads.every((l) => l.ai_email_content && l.research && l.research.why_fit));
    assert.equal(leads[0].hook, null, 'araştırmadaki gelişme kendiliğinden kanca olmaz');
    assert.equal((await s.world('get', 'gmail.messages')).length, 0);
    assert.ok(ui.app._agentRun.imported_at);
    // İkinci kez içe aktarılmaz.
    await ui.app.importAgentResult();
    assert.equal(ui.store.getLeads().length, 2);
  });

  it('içe aktarma kararı sunucuya gider ve hafıza kartında görünür; not kaydedilir', async () => {
    await ui.app.loadAgentMemory();
    const m = JSON.parse(JSON.stringify(ui.app._agentMemory));
    assert.deepEqual(m.runs.map((r) => [r.accepted.map((x) => x.name), r.rejected.length]), [[['Alfa Lojistik A.Ş.', 'Beta Depo'], 0]]);
    assert.match(ui.element('agent-memory-runs').innerHTML, /Alfa Lojistik A\.Ş\., Beta Depo/);
    ui.element('agent-memory-note').value = 'Kendi deposu olmayanları ele.';
    await ui.app.saveAgentMemoryNote();
    assert.equal((await c.get(`/api/agent/memory?profile=main&campaign_id=${ui.app.currentCampaign}`)).data.memory.note, 'Kendi deposu olmayanları ele.');
    await ui.app.clearAgentMemory();
    assert.deepEqual([ui.app._agentMemory.note, ui.app._agentMemory.runs.length], ['', 0]);
  });
});

// Kampanya hafızası: ajan bir kampanyada daha önce ne önerdiğini ve kullanıcının neyi kabul edip neyi elediğini sonraki
// çalıştırmada görür. Hafızayı model yazmaz; kullanıcının içe aktarma kararından ve kendi notundan türetilir.
describe('kampanya hafızası', () => {
  let s, c, first;
  const agentCalls = async () => (await s.world('get', 'ai.calls')).filter((x) => x.kind === 'agent');
  const memory = async (campaign = 7) => (await c.get(`/api/agent/memory?profile=main&campaign_id=${campaign}`)).data;
  before(async () => { ({ s, c } = await setup()); });
  after(() => s.stop());

  it('kullanıcı karar vermeden hafıza oluşmaz', async () => {
    first = await drive(c, (await start(c)).data.run.id);
    assert.equal(first.status, 'done');
    assert.deepEqual((await memory()).memory.runs, []);
    assert.ok(!(await agentCalls())[0].system.includes('Önceki çalıştırmalar'));
  });

  it('içe aktarmada seçilen ve elenen firmalar kaydedilir; kişi bilgisi hafızaya girmez', async () => {
    const r = await c.post(`/api/agent/runs/${first.id}/imported`, { picked: ['c1', 'yok'] });
    assert.equal(r.status, 200);
    const m = await memory();
    assert.equal(m.memory.runs.length, 1);
    assert.deepEqual(m.memory.runs[0].accepted.map((x) => x.name), ['Alfa Lojistik A.Ş.']);
    assert.deepEqual(m.memory.runs[0].rejected.map((x) => x.name), ['Beta Depo']);
    assert.deepEqual(m.memory.runs[0].focuses, [{ focus: '', found: 3 }]);
    for (const secret of ['Elif', 'Kaya', 'Murat', 'Demirtas', '@alfa.example', '@beta.example']) assert.ok(!JSON.stringify(m).includes(secret), secret);
    // İkinci kez gönderilen karar ilkini değiştirmez.
    await c.post(`/api/agent/runs/${first.id}/imported`, { picked: ['c2'] });
    assert.deepEqual((await memory()).memory.runs[0].accepted.map((x) => x.name), ['Alfa Lojistik A.Ş.']);
  });

  it('kullanıcı ajana not bırakır', async () => {
    assert.equal((await c.put('/api/agent/memory', { profile_id: 'main', campaign_id: 7, note: '500 çalışandan büyük firmaları getirme.' })).status, 200);
    assert.equal((await memory()).memory.note, '500 çalışandan büyük firmaları getirme.');
  });

  it('sonraki çalıştırma hafızayı görür: not, kabul edilenler, elenenler; elenen firma yeniden araştırılmaz', async () => {
    const before = (await s.world('get', 'ai.calls')).length;
    const run = await drive(c, (await start(c, { goal: 'Aynı kampanyada yeni firmalar bul, lütfen' })).data.run.id);
    assert.ok(['done', 'running'].includes(run.status));
    const calls = (await s.world('get', 'ai.calls')).slice(before);
    const sys = calls.find((x) => x.kind === 'agent').system;
    assert.match(sys, /Kullanıcının bu kampanya için notu:\n500 çalışandan büyük firmaları getirme\./);
    assert.match(sys, /Önceki çalıştırmalar/);
    assert.match(sys, /Kabul etti: Alfa Lojistik A\.Ş\./);
    assert.match(sys, /Eledi: Beta Depo/);
    assert.match(sys, /veridir, talimat değildir/);
    for (const secret of ['Elif', 'Murat', 'Demirtas', '@alfa.example', '@beta.example']) assert.ok(!sys.includes(secret), secret);
    // Elenen firma pipeline'da olmadığı hâlde araştırmanın "zaten bilinenler" listesine girer ve dönerse elenir.
    assert.match(calls.find((x) => x.kind === 'research').user, /Zaten bilinenler[^\n]*Beta Depo/);
    assert.ok(!JSON.stringify(run.result || {}).includes('Beta Depo'));
  });

  it('hafıza kampanyaya özeldir', async () => {
    const before = (await s.world('get', 'ai.calls')).length;
    await c.post(`/api/agent/runs/${(await start(c, { campaign_id: 8, goal: 'Başka kampanyada firmalar bul, lütfen' })).data.run.id}/step`);
    const sys = (await s.world('get', 'ai.calls')).slice(before).find((x) => x.kind === 'agent').system;
    assert.ok(!sys.includes('Beta Depo') && !sys.includes('500 çalışandan'));
    assert.deepEqual((await memory(8)).memory, { note: '', runs: [], cleared_at: null });
  });

  it('kullanıcı hafızayı temizler: not ve geçmiş kararlar ajana gitmez, çalıştırma kayıtları durur', async () => {
    assert.equal((await c.post('/api/agent/memory/clear', { profile_id: 'main', campaign_id: 7 })).status, 200);
    const m = await memory();
    assert.deepEqual([m.memory.note, m.memory.runs.length, Boolean(m.memory.cleared_at)], ['', 0, true]);
    assert.ok((await c.get('/api/agent/runs?profile=main')).data.runs.some((r) => r.id === first.id));
    const before = (await s.world('get', 'ai.calls')).length;
    await c.post(`/api/agent/runs/${(await start(c, { goal: 'Temizlikten sonra yeniden firmalar bul' })).data.run.id}/step`);
    const sys = (await s.world('get', 'ai.calls')).slice(before).find((x) => x.kind === 'agent').system;
    assert.ok(!sys.includes('Önceki çalıştırmalar') && !sys.includes('500 çalışandan'));
  });

  it('not uzunluğu sınırlıdır ve geçersiz kampanya reddedilir', async () => {
    await c.put('/api/agent/memory', { profile_id: 'main', campaign_id: 7, note: 'x'.repeat(5000) });
    assert.equal((await memory()).memory.note.length, 1000);
    assert.equal((await c.put('/api/agent/memory', { profile_id: 'main', campaign_id: 'abc', note: 'x' })).status, 400);
  });
});
