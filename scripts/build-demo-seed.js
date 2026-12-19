// Demo modunun örnek verisini üretir: demo/seed.json. Uygulamanın kendi akışını (arayüz betiği + sunucu) geçici bir
// veritabanında baştan sona yürütür ve tabloları dosyaya döker; yani demodaki veri elle yazılmış değil, uygulamanın
// gerçekten ürettiği veridir. Dış servis kullanılmaz: mailler şablonla yazılır, gönderim ve yanıtlar simülasyondur
// (uygulama bunları ekranda "simülasyon" diye işaretler). Şirket, kişiler ve işletmeler uydurmadır.
// İki dilde üretilir: Türkçe (demo/seed.json) ve İngilizce (demo/seed.en.json). İngilizce veride şirket profili
// `language: 'en'` taşır; şablon mailler, takipler ve simülasyon yanıtları uygulamanın kendi akışında İngilizce üretilir.
//   Kullanım: node scripts/build-demo-seed.js        → Türkçe
//             node scripts/build-demo-seed.js en     → İngilizce   (ikisi birden: npm run demo:seed)
const fs = require('fs');
const path = require('path');
const { startServer } = require('../test/helpers/server');
const { loadClient } = require('../test/helpers/client');
const demo = require('../demo');

const LANG = process.argv[2] === 'en' ? 'en' : 'tr';
const pick = (tr, en) => (LANG === 'en' ? en : tr);

const COMPANY_EN = {
  name: 'Lojiq', website: 'lojiq.example', accent: '#1a73e8', language: 'en',
  offering: 'Warehouse and shipping management software',
  description: 'We help mid-sized e-commerce, textile and logistics companies run inventory, order picking and shipping from a single screen.',
  value_props: 'Reduces stock count differences\nShortens order picking time\nReady-made integrations with carriers',
  proof_points: 'Used in more than 120 warehouses\nISO 27001 certified\nGo-live takes 3 weeks on average',
  cta: 'a short 20-minute call', tone: 'resmi',
  sender_name: 'Deniz Yılmaz', sender_title: 'Business Development Specialist',
  // Bölge kuralı İstanbul yakalarını "avrupa" / "anadolu" kelimesiyle tanır; açıklaması parantez içinde.
  reps: 'Ayşe Demir, ayse.demir@lojiq.example, Avrupa (European side), Marmara\nMert Kaya, mert.kaya@lojiq.example, Anadolu (Anatolian side)\nElif Su, elif.su@lojiq.example, Ankara, Ege',
  rep_rule: 'region', followup_days: '3, 7',
  legal_name: 'Lojiq Software Inc.', address: 'Sample St. No: 1, Istanbul', phone: '', optout_text: '', unsubscribe_label: ''
};
const COMPANY_TR = {
  name: 'Lojiq', website: 'lojiq.example', accent: '#1a73e8',
  offering: 'Depo ve sevkiyat yönetimi yazılımı',
  description: 'Orta ölçekli e-ticaret, tekstil ve lojistik firmalarının stok, sipariş toplama ve sevkiyat süreçlerini tek ekrandan yönetmesini sağlıyoruz.',
  value_props: 'Stok sayım farklarını azaltır\nSipariş toplama süresini kısaltır\nKargo firmalarıyla hazır entegrasyon',
  proof_points: '120\'den fazla depoda kullanılıyor\nISO 27001 sertifikalı\nKurulum ortalama 3 hafta',
  cta: '20 dakikalık kısa bir görüşme', tone: 'resmi',
  sender_name: 'Deniz Yılmaz', sender_title: 'İş Geliştirme Uzmanı',
  reps: 'Ayşe Demir, ayse.demir@lojiq.example, Avrupa yakası, Marmara\nMert Kaya, mert.kaya@lojiq.example, Anadolu yakası\nElif Su, elif.su@lojiq.example, Ankara, Ege',
  rep_rule: 'region', followup_days: '3, 7',
  legal_name: 'Lojiq Yazılım A.Ş.', address: 'Örnek Mah. Demo Cad. No: 1, İstanbul', phone: '', optout_text: '', unsubscribe_label: ''
};
const COMPANY = pick(COMPANY_TR, COMPANY_EN);
const CAMPAIGN = pick(
  { name: 'Depo yönetimi — İstanbul', icp: { sector: 'tekstil, e-ticaret, lojistik', target_titles: 'Operasyon Müdürü', location: 'İstanbul', pain_points: 'stok sayım farkları, geciken sevkiyatlar' } },
  { name: 'Warehouse management — Istanbul', icp: { sector: 'textiles, e-commerce, logistics', target_titles: 'Operations Manager', location: 'Istanbul', pain_points: 'stock count differences, delayed shipments' } });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

// Kampanya ajanının örnek çalıştırması. Demo dış servise bağlanmadığı için bu bir canlandırmadır: ajanın gerçek kodu
// (araçlar, bütçe, kişisel veriyi modelden gizleme) çalışır, ama modelin kararları ve bulunan firmalar aşağıda yazılıdır.
const AGENT_GOAL = pick('İstanbul\'da kendi deposunu işleten orta ölçekli e-ticaret ve tekstil firmalarının operasyon müdürlerine ulaş',
  'Reach operations managers at mid-sized e-commerce and textile companies in Istanbul that run their own warehouse');
const firm = (o) => ({ name: '', domain: '', sector: '', city: pick('İstanbul', 'Istanbul'), employee_estimate: '', why_fit: '', signal: '', source_url: 'https://sektor-rehberi.example/depolar', ...o });
const who = (first, last, domain, position, status = 'valid') => ({ value: `${first}.${last}@${domain}`.toLowerCase(), first_name: first, last_name: last, position, verification: { status } });
const ROUND_1_TR = [
  firm({ name: 'Trendline Giyim', domain: 'trendline.example', sector: 'Tekstil / e-ticaret', employee_estimate: '150-300', why_fit: 'Kendi deposundan günde binlerce sipariş çıkarıyor.', signal: 'Geçen ay Tuzla\'da ikinci deposunu açtığını duyurdu.' }),
  firm({ name: 'Kutu Kutu Market', domain: 'kutukutu.example', sector: 'E-ticaret', employee_estimate: '50-100', why_fit: 'Abonelik kutuları için kendi toplama hattını işletiyor.' }),
  firm({ name: 'Atölye Nil', domain: '', sector: 'Tekstil', employee_estimate: '10-20', why_fit: 'Küçük bir butik atölye.', source_url: 'https://blog.example/butik-atolyeler' })
];
const ROUND_2_TR = [
  firm({ name: 'Marmara Ev Tekstili', domain: 'marmaraev.example', sector: 'Ev tekstili', employee_estimate: '200-400', why_fit: 'Pazaryeri siparişlerini kendi deposundan karşılıyor; iade oranı yüksek bir kategori.', signal: 'Yeni bir depo yönetim ekibi kurmak için ilan açtı.' }),
  firm({ name: 'Bosfor Spor', domain: 'bosforspor.example', sector: 'Spor giyim / e-ticaret', employee_estimate: '80-150', why_fit: 'Çok kanallı satış yapıyor, stok tek depoda.' })
];
const AGENT_PEOPLE_TR = {
  'trendline.example': { emails: [who('Selin', 'Aydemir', 'trendline.example', 'Operasyon Müdürü'), who('Kaan', 'Erol', 'trendline.example', 'Pazarlama Uzmanı')] },
  'kutukutu.example': { emails: [who('Bora', 'Tunc', 'kutukutu.example', 'Kurucu Ortak', 'accept_all')] },
  'marmaraev.example': { emails: [who('Deniz', 'Korkmaz', 'marmaraev.example', 'Lojistik ve Operasyon Müdürü')] },
  'bosforspor.example': { emails: [] }
};
const AGENT_SCRIPT_TR = [
  { text: 'Hedef, kendi deposunu işleten orta ölçekli firmalar. Önce e-ticaret ve tekstil tarafında deposunu kendisi yöneten firmaları araştırıyorum.',
    tools: [{ name: 'research_companies', input: { focus: 'kendi deposunu işleten, günlük sipariş hacmi yüksek firmalar', count: 6 } }] },
  { text: 'Üç firma geldi. Atölye Nil 10-20 kişilik bir butik ve alan adı yok; hedef ölçeğin altında, eliyorum. Diğer ikisinde operasyon tarafındaki kişiyi arıyorum.',
    tools: [{ name: 'find_contacts', input: { companies: ['c1', 'c2'], titles: 'Operasyon Müdürü, Depo Müdürü' } }] },
  { text: 'İki uygun firma hedefin altında kalıyor. İlk aramada giyim ağırlıklı sonuç geldi; bu kez iade ve stok yükü yüksek olan ev tekstili ve spor giyim tarafına bakıyorum.',
    tools: [{ name: 'research_companies', input: { focus: 'ev tekstili ve spor giyim; pazaryerinde satan, stoku tek depoda tutan firmalar', count: 5 } }] },
  { text: 'İki yeni firma var, ikisi de ölçek olarak uygun. Operasyon ve lojistik unvanlarıyla kişi arıyorum.',
    tools: [{ name: 'find_contacts', input: { companies: ['c4', 'c5'], titles: 'Operasyon Müdürü, Lojistik Müdürü' } }] },
  { tools: [{ name: 'finish', input: {
    summary: 'İki araştırmayla beş firma buldum; dördünü öneriyorum. Atölye Nil\'i hedef ölçeğin altında olduğu için eledim. Trendline ve Marmara Ev Tekstili\'nde hedef unvanda, adresi doğrulanmış kişiler var. Kutu Kutu Market\'te bulunan kişi kurucu ortak ve adresi doğrulanmadı; göndermeden önce kontrol edin. Bosfor Spor\'da kişi bulunamadı, elle eklenmesi gerekiyor.',
    picks: [
      { ref: 'c1', reason: 'İkinci deposunu yeni açtı; iki depo arasında stok ve sevkiyat yönetimi tam bizim çözdüğümüz sorun.' },
      { ref: 'c4', reason: 'İade oranı yüksek bir kategoride kendi deposundan satış yapıyor ve depo ekibini büyütüyor.' },
      { ref: 'c2', reason: 'Abonelik kutularında toplama hatası maliyetli; ölçek küçük ama ihtiyaç net. Kişi kurucu ortak, unvan hedefle birebir uyuşmuyor.' },
      { ref: 'c5', reason: 'Çok kanallı satışta tek depo stok farkı yaratır; uygun bir aday ama kişi bulunamadı, elle eklenmeli.' }] } }] }
];
const ROUND_1_EN = [
  firm({ name: 'Trendline Giyim', domain: 'trendline.example', sector: 'Textiles / e-commerce', employee_estimate: '150-300', why_fit: 'Ships thousands of orders a day from its own warehouse.', signal: 'Announced last month that it opened a second warehouse in Tuzla.' }),
  firm({ name: 'Kutu Kutu Market', domain: 'kutukutu.example', sector: 'E-commerce', employee_estimate: '50-100', why_fit: 'Runs its own picking line for subscription boxes.' }),
  firm({ name: 'Atölye Nil', domain: '', sector: 'Textiles', employee_estimate: '10-20', why_fit: 'A small boutique workshop.', source_url: 'https://blog.example/butik-atolyeler' })
];
const ROUND_2_EN = [
  firm({ name: 'Marmara Ev Tekstili', domain: 'marmaraev.example', sector: 'Home textiles', employee_estimate: '200-400', why_fit: 'Fulfils marketplace orders from its own warehouse; a category with a high return rate.', signal: 'Posted job ads to build a new warehouse management team.' }),
  firm({ name: 'Bosfor Spor', domain: 'bosforspor.example', sector: 'Sportswear / e-commerce', employee_estimate: '80-150', why_fit: 'Sells across several channels, with stock in a single warehouse.' })
];
const AGENT_PEOPLE_EN = {
  'trendline.example': { emails: [who('Selin', 'Aydemir', 'trendline.example', 'Operations Manager'), who('Kaan', 'Erol', 'trendline.example', 'Marketing Specialist')] },
  'kutukutu.example': { emails: [who('Bora', 'Tunc', 'kutukutu.example', 'Co-founder', 'accept_all')] },
  'marmaraev.example': { emails: [who('Deniz', 'Korkmaz', 'marmaraev.example', 'Logistics and Operations Manager')] },
  'bosforspor.example': { emails: [] }
};
const AGENT_SCRIPT_EN = [
  { text: 'The goal is mid-sized companies that run their own warehouse. I will start by researching e-commerce and textile companies that manage their warehouse in-house.',
    tools: [{ name: 'research_companies', input: { focus: 'companies that run their own warehouse and have a high daily order volume', count: 6 } }] },
  { text: 'Three companies came back. Atölye Nil is a boutique of 10-20 people with no domain; it is below the target size, so I am dropping it. For the other two I am looking for the person on the operations side.',
    tools: [{ name: 'find_contacts', input: { companies: ['c1', 'c2'], titles: 'Operations Manager, Warehouse Manager' } }] },
  { text: 'Two suitable companies is short of the target. The first search returned mostly apparel; this time I am looking at home textiles and sportswear, where returns and stock load are high.',
    tools: [{ name: 'research_companies', input: { focus: 'home textiles and sportswear; companies that sell on marketplaces and keep stock in a single warehouse', count: 5 } }] },
  { text: 'Two new companies, both the right size. I am looking for contacts with operations and logistics titles.',
    tools: [{ name: 'find_contacts', input: { companies: ['c4', 'c5'], titles: 'Operations Manager, Logistics Manager' } }] },
  { tools: [{ name: 'finish', input: {
    summary: 'I found five companies in two researches and recommend four. I dropped Atölye Nil because it is below the target size. Trendline and Marmara Ev Tekstili have contacts with the target title and verified addresses. The contact found at Kutu Kutu Market is a co-founder and the address is not verified; check before sending. No contact was found at Bosfor Spor; one has to be added manually.',
    picks: [
      { ref: 'c1', reason: 'It has just opened a second warehouse; managing stock and shipping across two warehouses is exactly the problem we solve.' },
      { ref: 'c4', reason: 'It sells from its own warehouse in a category with a high return rate and is growing its warehouse team.' },
      { ref: 'c2', reason: 'Picking errors are costly in subscription boxes; the scale is small but the need is clear. The contact is a co-founder, so the title does not match the target exactly.' },
      { ref: 'c5', reason: 'In multi-channel sales a single warehouse creates stock differences; a good candidate, but no contact was found and one must be added manually.' }] } }] }
];
const ROUND_1 = pick(ROUND_1_TR, ROUND_1_EN), ROUND_2 = pick(ROUND_2_TR, ROUND_2_EN);
const AGENT_PEOPLE = pick(AGENT_PEOPLE_TR, AGENT_PEOPLE_EN), AGENT_SCRIPT = pick(AGENT_SCRIPT_TR, AGENT_SCRIPT_EN);

async function recordAgentRun(company, icp) {
  const s = await startServer({ env: { ANTHROPIC_API_KEY: 'yalnizca-sahte-servis', HUNTER_API_KEY: 'yalnizca-sahte-servis' } });
  try {
    const c = s.client();
    await c.put('/api/state/company', { value: company });
    await s.world('set', 'hunter.domains', AGENT_PEOPLE);
    await s.world('set', 'ai.agent', AGENT_SCRIPT);
    const research = (companies) => s.world('set', 'ai.research', { pauseFirst: false, results: [{ url: 'https://sektor-rehberi.example/depolar' }], text: pick('Araştırma metni.', 'Research text.'), companies });
    await research(ROUND_1);
    const id = (await c.post('/api/agent/runs', { profile_id: 'main', goal: AGENT_GOAL, target: 5, icp })).data.run.id;
    let run;
    for (let i = 0; i < 8; i++) {
      if (i === 2) await research(ROUND_2);
      run = (await c.post(`/api/agent/runs/${id}/step`)).data.run;
      if (run.status !== 'running') break;
    }
    if (run.status !== 'done' || run.result.leads.length !== 4) throw new Error(`Ajan çalıştırması beklenen gibi bitmedi: ${JSON.stringify(run).slice(0, 600)}`);
    return s.db().prepare('SELECT * FROM agent_runs WHERE id = ?').all(id).map((r) => ({ ...r }));
  } finally { await s.stop(); }
}

(async () => {
  const s = await startServer();
  try {
    const c = s.client();
    await c.put('/api/state/company', { value: COMPANY });
    const ui = loadClient({ request: c, confirm: () => true });
    await ui.store.sync();
    const app = ui.app;
    app.init();
    await app.loadAccount();
    await app.checkAiStatus();
    await settle();

    // Lead bulma → çakışma kontrolü → mail üretimi → onay → gönderim → yanıtlar.
    ui.store.saveExistingCustomers([{ company_name: 'Mega Ambalaj', domain: '' }]);
    app._addCampaign(CAMPAIGN.name, CAMPAIGN.icp);
    app.generateSampleLeads();
    app.runDomainCheck();
    await app.generateEmails();
    const ready = ui.store.getLeads().filter((l) => l.status === 'email_ready');
    app.selectedEmailIds = new Set(ready.slice(0, Math.max(1, ready.length - 2)).map((l) => l.id)); // ikisi onay bekler durumda kalsın
    app.bulkApprove();
    await app.sendEmails();
    await settle();
    await app.simulateResponses();
    await settle(400);

    // Aday havuzu: sentetik adaylar, satış ekibinin örnek kararları ve karşılaştırma tabanı.
    const pool = (await c.post('/api/potential/demo', { seed: 7 })).data;
    const decide = async (row, verdict, seconds, reason) => c.post('/api/potential/feedback', { id: row.id, verdict, seconds, reason });
    const reasons = ['Çok küçük', 'Rakiple sözleşmeli', 'Hedef kitle değil', 'Kapanmış ya da bulunamadı'];
    const pick = (priority, n) => pool.rows.filter((r) => r.priority === priority).slice(0, n);
    let i = 0;
    for (const row of pick('A', 14)) { const ok = i % 5 !== 4; await decide(row, ok ? 'worth' : 'not_worth', 35 + (i * 7) % 50, ok ? null : reasons[i % reasons.length]); i++; }
    for (const row of pick('B', 12)) { const ok = i % 2 === 0; await decide(row, ok ? 'worth' : 'not_worth', 40 + (i * 11) % 60, ok ? null : reasons[i % reasons.length]); i++; }
    for (const row of pick('C', 12)) { const ok = i % 4 === 0; await decide(row, ok ? 'worth' : 'not_worth', 25 + (i * 5) % 40, ok ? null : reasons[i % reasons.length]); i++; }
    await c.put('/api/potential/baseline', { acceptance_percent: 30, minutes_per_prospect: 12 });
    await settle(300);

    const db = s.db();
    const out = { generated_at: new Date().toISOString(), lang: LANG, note: 'Örnek veri: şirket, kişiler ve işletmeler uydurmadır. scripts/build-demo-seed.js ile üretilir; elle düzenlemeyin.' };
    const SKIP = { app_state: new Set(['deliverability']) };
    for (const table of demo.TABLES) {
      out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY ${table === 'app_state' ? 'key' : 'id'}`).all()
        .filter((r) => !(SKIP[table] && SKIP[table].has(r.key))).map((r) => ({ ...r }));
    }
    // Ajan çalıştırması ayrı bir sunucuda kaydedilir (orada sahte model açıktır; buradaki mailler şablonla kalsın diye).
    const campaign = ui.store.getCampaigns()[0];
    out.agent_runs = (await recordAgentRun(COMPANY, campaign.icp)).map((r) => ({ ...r, campaign_id: campaign.id }));
    const file = demo.seedFile(LANG);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
    const leads = ui.store.getLeads();
    const count = (st) => leads.filter((l) => l.status === st).length;
    console.log(`demo/${path.basename(file)} yazıldı (${Math.round(fs.statSync(file).size / 1024)} KB)`);
    console.log(`leadler: ${leads.length} (yanıtlandı ${count('replied')}, gönderildi ${count('sent')}, açıldı ${count('opened')}, ulaşmadı ${count('bounced')}, mail hazır ${count('email_ready')}, aday ${count('candidate')})`);
    for (const table of demo.TABLES) console.log(`${table}: ${out[table].length} satır`);
    console.log('app_state anahtarları:', out.app_state.map((r) => r.key).join(', '));
  } finally { await s.stop(); }
})().catch((e) => { console.error(e); process.exit(1); });
