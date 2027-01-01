// Tarayıcı betiğindeki iş kuralları: yanıt sınıflandırma, skor, Türkçe ek uyumu, hitap/imza/alt bilgi, CSV.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadClient } = require('./helpers/client');

// Betik ayrı bir bağlamda çalıştığı için döndürdüğü diziler bu dosyanın Array'iyle birebir aynı tür değildir.
const plain = (v) => JSON.parse(JSON.stringify(v));

const COMPANY = { name: 'Acme Yazılım', legal_name: 'Acme Yazılım A.Ş.', offering: 'Stok yönetimi yazılımı', sender_name: 'Çağrı Öztürk', sender_title: 'Satış Müdürü',
  address: 'Örnek Mah. 1, İstanbul', phone: '0212 000 00 00', website: 'acme.example', registry_no: '0123456789000017', optout_text: 'Listeden çıkmak için "Listeden çıkar" yazmanız yeterli.' };

describe('kural tabanlı yanıt sınıflandırma', () => {
  let ui, classify;
  before(() => { ui = loadClient(); ui.store.saveCompany(COMPANY); classify = (t) => ui.get('classifyReply')(t).category; });

  const cases = [
    ['Lütfen beni listeden çıkarın.', 'unsubscribe'],
    ['BİR DAHA MAİL ATMAYIN', 'unsubscribe'],
    ['Merhaba, 20 Kasım\'a kadar ofis dışındayım.', 'ooo'],
    ['Bu konu benim sorumluluğumda değil, ilgili arkadaşıma iletiyorum.', 'wrong_person'],
    ['Teşekkürler ama ilgilenmiyoruz.', 'not_interested'],
    ['Mevcut firmamızdan memnunuz.', 'not_interested'],
    ['Önümüzdeki çeyrekte bütçe açılınca dönelim.', 'later'],
    ['Perşembe günü görüşelim.', 'interested'],
    ['İlgimizi çekti, beni arayın.', 'interested'],
    ['Fiyat teklifi gönderebilir misiniz?', 'info'],
    ['Tamam.', 'unknown']
  ];
  for (const [text, expected] of cases) it(`"${text}" → ${expected}`, () => assert.equal(classify(text), expected));

  it('"listeden çıkar" başka her ifadeden önce gelir', () => {
    assert.equal(classify('Ürün ilgimizi çekti ama lütfen bizi listenizden çıkarın.'), 'unsubscribe');
  });

  it('olumsuz ifade, içindeki olumlu kökten önce yakalanır', () => {
    assert.equal(classify('Şu an bir görüşme düşünmüyoruz.'), 'not_interested');
  });

  it('yanıtta alıntılanan kendi alt bilgimiz ret talebi sayılmaz', () => {
    const quoted = `Perşembe görüşelim.\n\n> İlk mail\n> —\n> ${COMPANY.optout_text}`;
    assert.equal(classify(quoted), 'unsubscribe', 'ayıklanmadan önce yanlış sınıflanırdı');
    assert.equal(classify(ui.get('stripOwnFooter')(quoted)), 'interested');
  });
});

describe('yanıtın leade işlenmesi', () => {
  let ui, record;
  const newLead = (over = {}) => ({ id: 1, campaign_id: 1, company_name: 'Örnek A.Ş.', company_domain: 'ornek.example', contact_name: 'Ayşe', email: 'ayse@ornek.example', status: 'sent', city: 'İstanbul', ...over });
  before(() => {
    ui = loadClient();
    ui.store.saveCompany(COMPANY);
    record = (lead, text, source, ai) => ui.app._recordReply(lead, text, source, [], [lead], undefined, ai);
  });

  it('kural "listeden çık" dediyse Claude\'un sınıfı, gerekçesi ve taslağı kullanılmaz', () => {
    const lead = newLead();
    const out = record(lead, 'Lütfen listeden çıkarın', 'manual', { category: 'interested', reason: 'yanlış', draft_paragraphs: ['Harika!'] });
    assert.deepEqual([out.category, lead.reply.category, lead.reply.engine, lead.reply.reason, lead.reply.ai_draft, lead.do_not_contact], ['unsubscribe', 'unsubscribe', 'rules', '', null, true]);
  });

  it('Claude sınıfı kuraldan önce gelir; gerekçe ve taslak saklanır', () => {
    const lead = newLead();
    record(lead, 'Tatilden yeni döndüm, konuyu konuşabiliriz.', 'manual', { category: 'interested', reason: 'Konuşmak istiyor.', draft_paragraphs: ['Teşekkürler.'] });
    assert.deepEqual([lead.status, lead.reply.category, lead.reply.engine, lead.reply.priority, lead.reply.ai_draft], ['replied', 'interested', 'ai', 'Sıcak', ['Teşekkürler.']]);
  });

  it('otomatik yanıt gerçek yanıt sayılmaz, lead "gönderildi" kalır', () => {
    const lead = newLead();
    const out = record(lead, 'Otomatik yanıt: yıllık izindeyim.', 'manual', null);
    assert.deepEqual([out.counted, lead.status, Boolean(lead.reply), lead.auto_reply.text], [false, 'sent', false, 'Otomatik yanıt: yıllık izindeyim.']);
  });

  it('simülasyon yanıtındaki "listeden çık" ret listesine yazılmaz', () => {
    const lead = newLead();
    record(lead, 'Listeden çıkarın', 'simulation', null);
    const queued = JSON.parse(ui.storage.alg_history_queue).filter((e) => e.event_type === 'opt_out' && e.source === 'simulation');
    assert.equal(queued.length, 0);
    assert.equal(lead.do_not_contact, true, 'yalnızca bu lead işaretlenir');
  });

  it('temsilci tanımlı değilse yanıt gönderen kişiye atanır', () => {
    const lead = newLead();
    record(lead, 'Görüşelim', 'manual', null);
    assert.equal(lead.assigned_rep, 'Çağrı Öztürk');
  });
});

describe('temsilci ataması', () => {
  let assign;
  const reps = [{ name: 'Ege', region: 'İzmir, Ege' }, { name: 'Ana', region: 'İstanbul Anadolu' }, { name: 'Avr', region: 'İstanbul Avrupa' }];
  before(() => { const ui = loadClient(); ui.store.saveCompany(COMPANY); assign = ui.get('assignRep'); });

  it('bölge adı leadin şehrinde geçiyorsa o temsilci', () => {
    assert.equal(assign({ id: 1, city: 'İzmir', address: 'Bornova' }, reps, []).name, 'Ege');
  });
  it('İstanbul ilçesine göre yaka temsilcisi', () => {
    assert.equal(assign({ id: 1, city: '', address: 'Kadıköy' }, reps.slice(1), []).name, 'Ana');
    assert.equal(assign({ id: 1, city: '', address: 'Maslak, Sarıyer' }, reps.slice(1), []).name, 'Avr');
  });
  it('bölge bilinmiyorsa en az yüklü temsilci', () => {
    const all = [{ id: 2, assigned_rep: 'Ege' }, { id: 3, assigned_rep: 'Ege' }, { id: 4, assigned_rep: 'Ana' }];
    assert.equal(assign({ id: 1, city: 'Trabzon' }, reps, all).name, 'Avr');
  });
});

describe('Türkçe ek uyumu', () => {
  let suffix, fix, forCode;
  before(() => { const ui = loadClient(); suffix = ui.get('trSuffix'); fix = ui.get('fixSuffixes'); forCode = ui.get('trSuffixFor'); });

  const cases = [
    ['Derimod', 'loc', "Derimod'da"], ['Süvari', 'loc', "Süvari'de"], ['ALFEMO', 'loc', "ALFEMO'da"], ['Migros', 'loc', "Migros'ta"],
    ['Logistics', 'gen', "Logistics'in"], ['Ülker', 'gen', "Ülker'in"], ['Koton', 'gen', "Koton'un"], ['Arçelik', 'dat', "Arçelik'e"], ['Yemeksepeti', 'dat', "Yemeksepeti'ye"],
    ['Vestel', 'abl', "Vestel'den"], ['Migros', 'abl', "Migros'tan"],
    ['Modazen Tekstil A.Ş.', 'gen', "Modazen Tekstil A.Ş.'nin"], ['Modazen Tekstil A.Ş.', 'loc', "Modazen Tekstil A.Ş.'de"],
    ['DigiTrend E-Ticaret Ltd.', 'gen', "DigiTrend E-Ticaret Ltd.'in"], ['Örnek Ltd. Şti.', 'gen', "Örnek Ltd. Şti.'nin"],
    // Son seslisi kalın olduğu hâlde ince ek alan adlar ve alıntı sözcükler.
    ['Kemal Petrol', 'dat', "Kemal Petrol'e"], ['Kemal Petrol', 'gen', "Kemal Petrol'ün"], ['Ege Metal', 'loc', "Ege Metal'de"],
    ['Acme Global', 'abl', "Acme Global'den"], ['Nova Dijital', 'dat', "Nova Dijital'e"], ['Kemal', 'dat', "Kemal'e"],
    // Büyük harfle yazılmış ad "AŞ" ile bitse de sözcük gibi okunur; yalnızca ayrı yazılmış kısaltma "a-şe" okunur.
    ['BOTAŞ', 'dat', "BOTAŞ'a"], ['BOTAŞ', 'gen', "BOTAŞ'ın"], ['Lojistik AKTAŞ', 'loc', "Lojistik AKTAŞ'ta"], ['ULAŞ', 'abl', "ULAŞ'tan"],
    ['Koç Holding AŞ', 'gen', "Koç Holding AŞ'nin"], ['Örnek A. Ş.', 'dat', "Örnek A. Ş.'ye"],
    // Seslisi olmayan kısa kısaltma harf harf okunur.
    ['THY', 'dat', "THY'ye"], ['BMC', 'gen', "BMC'nin"]
  ];
  for (const [name, kind, expected] of cases) it(expected, () => assert.equal(suffix(name, kind), expected));

  it('şablondaki sabit ek firma adına göre düzeltilir, başka kelimelere dokunulmaz', () => {
    assert.equal(fix("Derimod'de büyüme var. Derimod'nin ekibi. Ankara'de değil.", 'Derimod'), "Derimod'da büyüme var. Derimod'un ekibi. Ankara'de değil.");
    assert.equal(fix("Kemal Petrol'da büyüme var. Kemal Petrol'nin ekibi, BOTAŞ'ye değil.", 'Kemal Petrol'), "Kemal Petrol'de büyüme var. Kemal Petrol'ün ekibi, BOTAŞ'ye değil.");
    assert.equal(fix("BOTAŞ'ye yazdık; BOTAŞ'nin ekibi.", 'BOTAŞ'), "BOTAŞ'a yazdık; BOTAŞ'ın ekibi.");
  });

  it('mailin konusunda ve gövdesinde firma adına gelen ek düzeltilmiş çıkar', () => {
    const mail = loadClient().get('wrapEmail')({ company_name: 'Kemal Petrol', contact_name: 'Ayşe', contact_surname: 'Yılmaz' },
      "Kemal Petrol'da stok takibi", ["Kemal Petrol'nin depo ekibi için yazıyorum.", "Kemal Petrol'a uygun bir örnek paylaşabilirim."]);
    assert.equal(mail.subject, "Kemal Petrol'de stok takibi");
    assert.match(mail.body, /Kemal Petrol'ün depo ekibi için yazıyorum\.\n\nKemal Petrol'e uygun bir örnek paylaşabilirim\./);
  });

  it('şablon mailler ve asistan aynı adı aynı ekle çeker (tek kural)', () => {
    const written = { loc: 'de', abl: 'den', gen: 'in', dat: 'e' }; // modelin koda yazdığı ek; türü buradan tanınır
    for (const name of ['Kemal Petrol', 'Ege Metal', 'BOTAŞ', 'Lojistik AKTAŞ', 'THY', 'Modazen Tekstil A.Ş.', 'Örnek Ltd. Şti.', 'DigiTrend E-Ticaret Ltd.', 'Migros', 'Yemeksepeti', 'Koton']) {
      for (const [kind, typed] of Object.entries(written)) assert.equal(`${name}'${forCode(name, typed)}`, suffix(name, kind), `${name} / ${kind}`);
    }
  });
});

describe('hitap, imza, alt bilgi ve takip mailleri', () => {
  let ui;
  const lead = { company_name: 'Derimod', contact_name: 'Ayşe', contact_surname: 'Yılmaz', email: 'ayse@derimod.example' };
  before(() => { ui = loadClient(); ui.store.saveCompany(COMPANY); });

  it('resmî tonda "Sayın Ad Soyad," ve imza eklenir; ad yoksa "Sayın Yetkili,"', () => {
    const { body } = ui.get('wrapEmail')(lead, 'Konu', ['Bir.', 'İki?']);
    assert.equal(body, 'Sayın Ayşe Yılmaz,\n\nBir.\n\nİki?\n\nSaygılarımla,\nÇağrı Öztürk\nSatış Müdürü\nAcme Yazılım');
    assert.match(ui.get('wrapEmail')({ company_name: 'X' }, 'K', ['P']).body, /^Sayın Yetkili,/);
  });

  it('samimi tonda "Merhaba Ad," kullanılır', () => {
    const casual = loadClient();
    casual.store.saveCompany({ ...COMPANY, tone: 'samimi' });
    const { body } = casual.get('wrapEmail')(lead, 'Konu', ['Bir.']);
    assert.match(body, /^Merhaba Ayşe,\n\nBir\.\n\nİyi çalışmalar,/);
  });

  it('alt bilgi kimliği ve ret metnini içerir; ikinci kez eklenmez', () => {
    const withFooter = ui.get('withFooter');
    const once = withFooter('Metin');
    assert.equal(once, `Metin\n\n—\nAcme Yazılım A.Ş. · Örnek Mah. 1, İstanbul · 0212 000 00 00 · acme.example\nMERSİS / VKN: 0123456789000017\n${COMPANY.optout_text}`);
    assert.equal(withFooter(once), once);
  });

  it('takipler 3. ve 7. güne, "Re:" konusuyla ve hitapla hazırlanır; en fazla iki tane', () => {
    const fu = ui.get('wrapFollowups')(lead, 'Re: Derimod için öneri', [['Takip bir.'], ['Takip iki.'], ['Fazla.']]);
    assert.deepEqual(fu.map((f) => [f.step, f.day, f.subject]), [[1, 3, 'Re: Derimod için öneri'], [2, 7, 'Re: Derimod için öneri']]);
    assert.match(fu[0].body, /^Sayın Ayşe Yılmaz,\n\nTakip bir\.\n\nSaygılarımla,/);
  });

  it('şablon mail eksik veriyle de "undefined"/"null" içermez ve iki takip üretir', () => {
    const email = ui.get('buildEmail')({ company_name: 'Derimod', contact_name: 'Ayşe' }, { code: 'custom', painText: '', carrier: '', variant: 0 });
    const all = [email.subject, email.body, ...email.followups.map((f) => f.body)].join('\n');
    assert.ok(!/undefined|null|NaN/.test(all), all);
    assert.equal(email.followups.length, 2);
    assert.ok(email.subject.length > 0 && email.body.includes('Acme Yazılım'));
  });
});

describe('lead uyum skoru', () => {
  let score;
  const icp = { sector: 'lojistik, e-ticaret', employee_min: 50, employee_max: 500, target_titles: 'Operasyon Müdürü', location: 'İstanbul', excluded_sectors: 'gıda' };
  const lead = { sector: 'logistics & supply chain', employee_count: 120, title: 'Operasyon Müdürü', city: 'İstanbul', email: 'a@b.example', email_verified: 'valid' };
  before(() => { const ui = loadClient(); ui.store.saveCompany(COMPANY); score = (l, i = icp) => ui.get('scoreLead')(l, i); });

  it('ICP ile tam uyumlu lead 100 alır; İngilizce sektör adı Türkçe ICP ile eşleşir', () => {
    const r = score(lead);
    assert.equal(r.score, 100);
    assert.ok(r.items.every((i) => i.ok && i.note));
  });

  it('verisi olmayan ölçüt puanı düşürmez', () => {
    assert.equal(score({ ...lead, employee_count: null }).score, 100);
  });

  it('her eksik uyum skoru düşürür ve gerekçesi yazılır', () => {
    const worse = score({ ...lead, title: 'Stajyer', email_verified: 'pending', city: 'Ankara' });
    assert.ok(worse.score < 60, String(worse.score));
    assert.deepEqual(plain(worse.items.filter((i) => !i.ok).map((i) => i.label).sort()), ['E-posta', 'Lokasyon', 'Unvan']);
    assert.ok(score({ ...lead, employee_count: 5000 }).score < score({ ...lead, employee_count: 700 }).score);
  });

  it('dışlanan sektördeki lead diğer ölçütler tam olsa da 20 ile sınırlanır', () => {
    const r = score({ ...lead, sector: 'Food & Beverages' }, { ...icp, sector: 'food' });
    assert.deepEqual([r.score, r.excluded], [20, true]);
  });

  it('sinyal yalnızca Apollo verisi varsa puanlanır; yeni görev büyümeden değerlidir', () => {
    const sig = (type) => score({ ...lead, title: 'Uzman', signals: {}, hook: type && { type, evidence: 'kanıt' } }).score;
    assert.ok(sig('new_role') > sig('growth') && sig('growth') > sig(null));
  });
});

describe('firma eşleştirme ve anahtarlar', () => {
  let ui;
  before(() => { ui = loadClient(); ui.store.saveCompany(COMPANY); });

  it('firma anahtarı domain\'e, yoksa sadeleştirilmiş ada dayanır', () => {
    const key = ui.get('companyKey');
    assert.equal(key({ company_domain: 'https://www.Firma.com/tr/hakkinda' }), 'd:firma.com');
    assert.equal(key({ company_name: 'Koton Mağazacılık A.Ş.' }), key({ company_name: 'koton mağazacılık' }));
  });

  it('kişi anahtarı önce e-posta, sonra Apollo kimliği, sonra LinkedIn, en son addır', () => {
    const key = ui.get('contactKey');
    assert.equal(key({ email: ' Ali@Firma.com ', apollo_person_id: 'p1' }), 'e:ali@firma.com');
    assert.equal(key({ apollo_person_id: 'p1', linkedin_url: 'x' }), 'a:p1');
    assert.equal(key({ contact_name: 'Çağrı', contact_surname: 'Öz' }), 'n:cagri oz');
  });

  it('mevcut müşteri çakışması: yazım farkı ve iştirak yakalanır, kısa önek yakalanmaz', () => {
    const conflicts = ui.get('leadConflicts');
    const customers = [{ company_name: 'Koton', domain: 'www.koton.com' }, { company_name: 'Örnek Holding' }, { company_name: 'Ak' }];
    assert.equal(conflicts({ company_name: 'Koton Mağazacılık Tekstil San. ve Tic. A.Ş.' }, customers), true);
    assert.equal(conflicts({ company_name: 'Bambaşka', company_domain: 'https://koton.com/' }, customers), true);
    assert.equal(conflicts({ company_name: 'Örnek Holding Teknoloji' }, customers), true);
    assert.equal(conflicts({ company_name: 'Akbank' }, customers), false);
    assert.equal(conflicts({ company_name: 'Kotonsu Tekstil' }, customers), false);
  });
});

describe('CSV ayrıştırma', () => {
  let parse;
  before(() => { parse = loadClient().get('parseCsv'); });

  it('tırnaklı alan, alan içi virgül, çift tırnak ve CRLF', () => {
    assert.deepEqual(plain(parse('Firma,Kişi\r\n"Örnek, A.Ş.","Ali ""Hoca"" Veli"\r\n\r\nSon,Satır')), [['Firma', 'Kişi'], ['Örnek, A.Ş.', 'Ali "Hoca" Veli'], ['Son', 'Satır']]);
  });

  it('Excel\'in Türkçe ayarındaki noktalı virgül ayracı algılanır', () => {
    assert.deepEqual(plain(parse('Firma;E-posta\nÖrnek A.Ş.;a@b.example')), [['Firma', 'E-posta'], ['Örnek A.Ş.', 'a@b.example']]);
  });
});
