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
  rep_rule: 'region', followup_days: '3, 7', goal_target: '10', goal_metric: 'positive',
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
  rep_rule: 'region', followup_days: '3, 7', goal_target: '10', goal_metric: 'positive',
  legal_name: 'Lojiq Yazılım A.Ş.', address: 'Örnek Mah. Demo Cad. No: 1, İstanbul', phone: '', optout_text: '', unsubscribe_label: ''
};
const COMPANY = pick(COMPANY_TR, COMPANY_EN);
const CAMPAIGN = pick(
  { name: 'Depo yönetimi — İstanbul', icp: { sector: 'tekstil, e-ticaret, lojistik', target_titles: 'Operasyon Müdürü', location: 'İstanbul', pain_points: 'stok sayım farkları, geciken sevkiyatlar' } },
  { name: 'Warehouse management — Istanbul', icp: { sector: 'textiles, e-commerce, logistics', target_titles: 'Operations Manager', location: 'Istanbul', pain_points: 'stock count differences, delayed shipments' } });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

// Panodaki huni ve "ne işe yarıyor" kırılımı sekiz leadle boş kalır; bu yüzden kampanyaya aşağıdaki uydurma leadler de
// eklenir. Bir kısmı kanca taşır (kullanıcı notu ya da örnek sinyal). Yanıtları kimin vereceği aşağıda yazılıdır
// (REPLIES): kancalı maillerin daha çok yanıt aldığı bir örnek kurgulanmıştır, bir ölçüm sonucu değildir; uygulama bu
// değerleri ekranda "simülasyon" diye işaretler.
// [firma, alan adı, sektör TR, sektör EN, çalışan, şehir, semt, ad, soyad, unvan TR, unvan EN, kanca türü, kanca TR, kanca EN]
const EXTRA = [
  ['Lale Giyim', 'lalegiyim.example', 'Tekstil', 'Textiles', 220, 'İstanbul', 'Tuzla', 'Nehir', 'Tan', 'Operasyon Müdürü', 'Operations Manager', 'custom', 'Geçen ay Tuzla\'da ikinci deposunu açtı', 'Opened a second warehouse in Tuzla last month'],
  ['Boğaziçi Ev Tekstili', 'bogaziciev.example', 'Tekstil', 'Textiles', 310, 'İstanbul', 'Esenyurt', 'Alp', 'Güneş', 'Lojistik Müdürü', 'Logistics Manager', 'custom', 'Depo ekibi için altı yeni ilan açtı', 'Posted six new openings for its warehouse team'],
  ['Paket Paket Market', 'paketpaket.example', 'E-Ticaret', 'E-commerce', 70, 'İstanbul', 'Ümraniye', 'Ozan', 'Kılıç', 'Genel Müdür', 'General Manager', 'custom', 'Lojistik fuarında standınızda tanıştık', 'We met at your stand at the logistics fair'],
  ['Haliç Spor', 'halicspor.example', 'E-Ticaret', 'E-commerce', 110, 'İstanbul', 'Kağıthane', 'Ece', 'Güler', 'Operasyon Müdürü', 'Operations Manager', 'custom', 'Üçüncü pazaryerinde satışa başladı', 'Started selling on a third marketplace'],
  ['Hızır Lojistik', 'hizirlojistik.example', 'Lojistik', 'Logistics', 260, 'Kocaeli', 'Gebze', 'Okan', 'Yavuz', 'Depo Müdürü', 'Warehouse Manager', 'custom', 'Gebze\'de yeni aktarma merkezi kurdu', 'Set up a new cross-dock centre in Gebze'],
  ['Pamukova Tekstil', 'pamukova.example', 'Tekstil', 'Textiles', 180, 'Bursa', 'Nilüfer', 'Gizem', 'Aksoy', 'Operasyon Müdürü', 'Operations Manager', 'custom', 'Avrupa\'ya doğrudan sevkiyata geçtiğini duyurdu', 'Announced a move to direct shipping to Europe'],
  ['Sepetim Online', 'sepetimonline.example', 'E-Ticaret', 'E-commerce', 95, 'İstanbul', 'Ataşehir', 'Kerem', 'Doğan', 'Operasyon Müdürü', 'Operations Manager', 'growth', 'Son bir yılda çalışan sayısı %30 arttı', 'Headcount grew 30% in the last year'],
  ['Atlas Kargo Depolama', 'atlasdepo.example', 'Lojistik', 'Logistics', 420, 'İstanbul', 'Hadımköy', 'Tuba', 'Erdem', 'Depo Müdürü', 'Warehouse Manager', 'growth', 'Son bir yılda çalışan sayısı %22 arttı', 'Headcount grew 22% in the last year'],
  ['Moda Vadisi', 'modavadisi.example', 'Tekstil', 'Textiles', 140, 'İstanbul', 'Zeytinburnu', 'Cem', 'Polat', 'Lojistik Müdürü', 'Logistics Manager', 'growth', 'Son bir yılda çalışan sayısı %18 arttı', 'Headcount grew 18% in the last year'],
  ['Taze Sepet Gıda', 'tazesepet.example', 'Gıda', 'Food', 160, 'İzmir', 'Çiğli', 'Sibel', 'Uçar', 'Operasyon Müdürü', 'Operations Manager', 'growth', 'Son bir yılda çalışan sayısı %25 arttı', 'Headcount grew 25% in the last year'],
  ['Nokta Perakende', 'noktaperakende.example', 'Perakende', 'Retail', 540, 'Ankara', 'Yenimahalle', 'Volkan', 'Şen', 'Lojistik Müdürü', 'Logistics Manager', 'new_role', 'Üç ay önce bu göreve başladı', 'Started in this role three months ago'],
  ['Lidya Home', 'lidyahome.example', 'E-Ticaret', 'E-commerce', 85, 'İzmir', 'Bornova', 'Aslı', 'Kurt', 'Operasyon Müdürü', 'Operations Manager', 'new_role', 'İki ay önce bu göreve başladı', 'Started in this role two months ago'],
  ['Kervan Dağıtım', 'kervandagitim.example', 'Lojistik', 'Logistics', 230, 'Bursa', 'Osmangazi', 'Murat', 'Bayram', 'Depo Müdürü', 'Warehouse Manager', 'new_role', 'Dört ay önce bu göreve başladı', 'Started in this role four months ago'],
  ['İpek Yolu Tekstil', 'ipekyolu.example', 'Tekstil', 'Textiles', 200, 'Denizli', 'Merkezefendi', 'Hande', 'Öz', 'Satın Alma Müdürü', 'Procurement Manager'],
  ['Baharat Dünyası', 'baharatdunyasi.example', 'Gıda', 'Food', 60, 'Gaziantep', 'Şehitkamil', 'Yusuf', 'Kaplan', 'Genel Müdür', 'General Manager'],
  ['Tekno Sepet', 'teknosepet.example', 'E-Ticaret', 'E-commerce', 130, 'İstanbul', 'Maltepe', 'Pelin', 'Soylu', 'Operasyon Müdürü', 'Operations Manager'],
  ['Akdeniz Soğuk Zincir', 'akdenizsogukzincir.example', 'Lojistik', 'Logistics', 190, 'Antalya', 'Kepez', 'Barış', 'Tekin', 'Lojistik Müdürü', 'Logistics Manager'],
  ['Minik Adımlar', 'minikadimlar.example', 'E-Ticaret', 'E-commerce', 40, 'İstanbul', 'Kadıköy', 'Nazlı', 'Er', 'Genel Müdür', 'General Manager'],
  ['Güneş Konfeksiyon', 'guneskonfeksiyon.example', 'Tekstil', 'Textiles', 280, 'İstanbul', 'Bağcılar', 'Tolga', 'Acar', 'Operasyon Müdürü', 'Operations Manager'],
  ['Çınar Market Zinciri', 'cinarmarket.example', 'Perakende', 'Retail', 650, 'Konya', 'Selçuklu', 'Meltem', 'Yıldız', 'Satın Alma Müdürü', 'Procurement Manager'],
  ['Yelken Outdoor', 'yelkenoutdoor.example', 'E-Ticaret', 'E-commerce', 55, 'İzmir', 'Karşıyaka', 'Onur', 'Bulut', 'Operasyon Müdürü', 'Operations Manager'],
  ['Demirkapı Nakliyat', 'demirkapi.example', 'Lojistik', 'Logistics', 310, 'İstanbul', 'Pendik', 'Sevgi', 'Aslan', 'Depo Müdürü', 'Warehouse Manager'],
  ['Anka Triko', 'ankatriko.example', 'Tekstil', 'Textiles', 90, 'İstanbul', 'Güngören', 'Rıza', 'Demirtaş', 'Genel Müdür', 'General Manager'],
  ['Bereket Kuruyemiş', 'bereketkuruyemis.example', 'Gıda', 'Food', 75, 'Malatya', 'Yeşilyurt', 'Elçin', 'Sarı', 'Operasyon Müdürü', 'Operations Manager'],
  ['Renkli Kırtasiye', 'renklikirtasiye.example', 'Perakende', 'Retail', 120, 'Ankara', 'Çankaya', 'Umut', 'Keskin', 'Lojistik Müdürü', 'Logistics Manager'],
  ['Petek Kozmetik', 'petekkozmetik.example', 'E-Ticaret', 'E-commerce', 100, 'İstanbul', 'Beylikdüzü', 'İrem', 'Çakır', 'Operasyon Müdürü', 'Operations Manager'],
  ['Kuzey Yıldızı Denim', 'kuzeyyildizi.example', 'Tekstil', 'Textiles', 350, 'Tekirdağ', 'Çorlu', 'Sinan', 'Öztürk', 'Lojistik Müdürü', 'Logistics Manager'],
  ['Vadi Organik', 'vadiorganik.example', 'Gıda', 'Food', 45, 'Muğla', 'Menteşe', 'Derya', 'Ateş', 'Genel Müdür', 'General Manager']
];
const ascii = (t) => t.toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ç/g, 'c');
const HOOK_SOURCE = { custom: pick('Sizin notunuz', 'Your note'), growth: pick('Örnek şirket verisi', 'Sample company data'), new_role: pick('Örnek iş geçmişi', 'Sample work history') };
const extraLead = ([company_name, company_domain, sTr, sEn, employee_count, city, address, contact_name, contact_surname, tTr, tEn, hookType, hTr, hEn]) => ({
  company_name, company_domain, sector: pick(sTr, sEn), employee_count, city, address, contact_name, contact_surname, title: pick(tTr, tEn),
  email: `${ascii(contact_name)}.${ascii(contact_surname)}@${company_domain}`, source_channel: pick('Örnek veri', 'Sample data'), email_verified: 'valid',
  ...(hookType ? { hook: { type: hookType, strength: hookType === 'growth' ? 2 : 3, source: HOOK_SOURCE[hookType], retrieved_at: '2026-12-01', evidence: pick('Örnek veri', 'Sample data'), text: pick(hTr, hEn) } } : {})
});
// Yanıt verenler: [firma, yanıt sınıfı, yanıt bankasındaki sıra].
const REPLIES = [
  ['Lale Giyim', 'interested', 0], ['Hızır Lojistik', 'info', 0], ['Haliç Spor', 'later', 0], ['Sepetim Online', 'interested', 1],
  ['Moda Vadisi', 'info', 1], ['Çınar Market Zinciri', 'not_interested', 1], ['Anadolu Makine San. A.Ş.', 'wrong_person', 0]
];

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

// Asistanın örnek sohbeti (Asistan sayfasındaki hazır sorular). Demo model çağırmadığı için bu da bir canlandırmadır:
// asistanın gerçek kodu çalışır (araçlar örnek veriyi okur, soru maskelenir, sayılar denetlenir, uygun olmayan fırsat
// önerisi reddedilir), ama hangi aracın çağrılacağı ve yanıt metinleri aşağıda yazılıdır. Yanıtlardaki her sayı araç
// sonucundan alınır: sunucunun sayı denetimi bir sayıyı doğrulayamazsa üretim durur.
const num = (v) => String(v).replace('.', pick(',', '.'));
const percent = (v) => pick(`%${num(v)}`, `${num(v)}%`);
const SIM_NOTE = pick('**Not:** bu sayılar simülasyon gönderimlerinden gelir; gerçek bir kampanya sonucu değildir.',
  '**Note:** these numbers come from simulated sends; they are not a real campaign result.');
const GOAL_WORDS = (g) => pick({
  reached: 'Hedefe ulaşıldı.', early: 'Çeyrek yeni başladı; tahmin için erken.', unknown: 'Hedef sayılamıyor.',
  on_track: `Bu hızla çeyrek sonunda yaklaşık ${g.projected_at_quarter_end} bekleniyor: hedef tutuyor.`,
  behind: `Bu hızla çeyrek sonunda yaklaşık ${g.projected_at_quarter_end} bekleniyor: hedefin gerisinde.`
}, {
  reached: 'The goal has been reached.', early: 'The quarter has just started; it is too early to project.', unknown: 'The goal cannot be counted.',
  on_track: `At this pace about ${g.projected_at_quarter_end} are expected by the end of the quarter: on track.`,
  behind: `At this pace about ${g.projected_at_quarter_end} are expected by the end of the quarter: behind the goal.`
})[g.status];
const ASSISTANT_SCRIPT = [
  { tools: [['campaign_overview'], ['weekly_digest']],
    answer: (e) => {
      const o = e.campaign_overview, g = e.weekly_digest.goal;
      const leads = o.funnel.find((x) => x.stage === 'leads').count;
      return [pick(
        `Kampanyada ${leads} lead var. ${o.sent} mail gönderildi, ${o.delivered} tanesi ulaştı; ${o.replied} yanıt geldi ve bunların ${o.positive} tanesi olumlu (ulaşan maillerde yanıt oranı ${percent(o.reply_rate_pct)}). ${o.waiting_approval} mail onay bekliyor.`,
        `The campaign has ${leads} leads. ${o.sent} emails were sent and ${o.delivered} were delivered; ${o.replied} replies came in, ${o.positive} of them positive (a reply rate of ${percent(o.reply_rate_pct)} on delivered emails). ${o.waiting_approval} emails are awaiting approval.`),
      pick(`Çeyrek hedefi ${g.target} olumlu yanıt; şu an ${g.actual} (hedefe oran ${percent(g.pct)}). ${GOAL_WORDS(g)}`,
        `The quarterly goal is ${g.target} positive replies; right now there are ${g.actual} (${percent(g.pct)} of the goal). ${GOAL_WORDS(g)}`),
      SIM_NOTE].join('\n\n');
    } },
  { tools: [['call_list', { limit: 5 }]],
    answer: (e) => {
      const c = e.call_list;
      const rows = c.rows.map((x) => `- [[${x.person}]] ([[${x.company}]])`);
      return [pick(`Arama listesinde ${c.to_call} kişi var: mail dizisi bitmiş ve yanıt vermemiş kişiler. Günü gelen geri arama ${c.callbacks_due ? `${c.callbacks_due} tane` : 'yok'}. İlk sıradakiler:`,
        `There are ${c.to_call} contacts on the call list: people whose email sequence has ended without a reply. ${c.callbacks_due ? `${c.callbacks_due} callbacks are due` : 'No callbacks are due'}. First in line:`),
      rows.join('\n'),
      c.rows.some((x) => x.has_phone) ? '' : pick('Bu kişilerin telefon numarası kayıtlı değil; numarayı Arama Listesi kartından girebilirsiniz.',
        'These contacts have no phone number on file; you can enter it on the Call List card.'),
      pick('**Not:** gönderimler simülasyon olduğu için takipler hiç gönderilmedi; simülasyonda gönderilmiş her yanıtsız kişi listeye girer.',
        '**Note:** because the sends are simulated, no follow-ups were actually sent; in simulation every contact who was sent an email and did not reply is listed.')].filter(Boolean).join('\n\n');
    } },
  { tools: [['list_replies', { category: 'positive' }]],
    then: (e) => [['propose_deal', { person: e.list_replies.rows[0].person, reason: pick('Olumlu yanıt verdi.', 'Replied positively.') }]],
    answer: (e) => pick(
      `Fırsat öneremiyorum. Olumlu yanıt veren ${e.list_replies.total} kişinin gönderimleri simülasyon ve bu demoda CRM bağlı değil; uygulama gerçek olmayan veriyle CRM'de fırsat açılmasına izin vermiyor. Denediğim öneriyi uygulama reddetti (hemen aşağıda görünüyor).\n\nGerçek kurulumda her kişi için bu ekranda bir öneri kartı çıkar; fırsatı ancak siz karttaki düğmeye basarsanız uygulama açar.`,
      `I cannot propose deals. The sends to the ${e.list_replies.total} contacts who replied positively are simulated and no CRM is connected in this demo; the app does not allow a deal to be opened in the CRM from data that is not real. The app refused the proposal I tried (shown just below).\n\nIn a real setup a proposal card appears on this screen for each contact; the app opens the deal only if you press the button on the card.`) }
];

async function recordAssistantChat(tables, campaignId, questions) {
  const s = await startServer({ env: { ANTHROPIC_API_KEY: 'yalnizca-sahte-servis' } });
  try {
    const db = s.db();
    for (const table of ['app_state', 'campaigns', 'leads', 'interaction_history']) {
      for (const row of tables[table]) {
        const cols = Object.keys(row).filter((c) => /^[a-z_]+$/.test(c));
        db.prepare(`INSERT ${table === 'app_state' ? 'OR REPLACE ' : ''}INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
      }
    }
    const c = s.client();
    const ok = (r, what) => { if (r.status !== 200) throw new Error(`Asistan kaydı (${what}): ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`); return r.data.chat; };
    const call = (list) => ({ tools: list.map(([name, input]) => ({ name, input: input || {} })) });
    let chat = null;
    const step = async (turn) => { await s.world('set', 'ai.assistant', [turn]); chat = ok(await c.post(`/api/assistant/chats/${chat.id}/step`), 'adım'); };
    const evidence = () => Object.fromEntries(JSON.parse(db.prepare('SELECT state FROM assistant_chats WHERE id = ?').get(chat.id).state).q.evidence.map((x) => [x.tool, x.result]));
    for (const [i, q] of ASSISTANT_SCRIPT.entries()) {
      chat = ok(chat ? await c.post(`/api/assistant/chats/${chat.id}/message`, { text: questions[i] })
        : await c.post('/api/assistant/chats', { profile_id: 'main', campaign_id: campaignId, text: questions[i] }), 'soru');
      await step(call(q.tools));
      if (q.then) await step(call(q.then(evidence())));
      await step({ text: q.answer(evidence()) });
      const turn = chat.turns[chat.turns.length - 1];
      if (chat.status !== 'idle' || turn.role !== 'assistant' || turn.error || !turn.text || !turn.sim || turn.proposals.length) {
        throw new Error(`Asistan kaydı beklenen gibi bitmedi (soru ${i + 1}): ${JSON.stringify({ ...turn, evidence: undefined }).slice(0, 600)}`);
      }
    }
    const answers = chat.turns.filter((t) => t.role === 'assistant');
    const rejected = answers[answers.length - 1].rejected;
    if (chat.turns.length !== 2 * ASSISTANT_SCRIPT.length || rejected.length !== 1 || rejected[0].why !== 'simulated') throw new Error(`Asistan kaydı: beklenen ret yok ${JSON.stringify(rejected)}`);
    const hidden = chat.turns.filter((t) => t.role === 'user' && t.masked.length).map((t) => `${t.text} → ${JSON.stringify(t.masked)}`);
    if (hidden.length) throw new Error(`Asistan kaydı: hazır sorularda gizlenecek ad olmamalı: ${hidden.join(' | ')}`);
    return db.prepare('SELECT * FROM assistant_chats WHERE id = ?').all(chat.id).map((r) => ({ ...r }));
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
    ui.store.saveICP(CAMPAIGN.icp); // arayüzdeki akış gibi: ICP formu (ve turun ICP adımı) kampanyanın hedefiyle dolu gelir
    app._addCampaign(CAMPAIGN.name, CAMPAIGN.icp);
    app.generateSampleLeads();
    {
      // Örnek veri her üretimde aynı çıksın diye tarayıcı betiğinin rastgeleliği sabit tohumla çalışır.
      let x = Number(process.env.DEMO_RANDOM_SEED || 42);
      ui.get('Math').random = () => (x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296;
      const all = ui.store.getLeads();
      const base = all[0];
      let id = ui.store.nextId(all);
      ui.store.saveLeads([...all, ...EXTRA.map(extraLead).map((l) => ({ ...base, ...l, hook: l.hook || null, id: (ui.store._lastId = id++) }))]);
    }
    app.runDomainCheck();
    await app.generateEmails();
    const ready = ui.store.getLeads().filter((l) => l.status === 'email_ready');
    app.selectedEmailIds = new Set(ready.slice(0, Math.max(1, ready.length - 2)).map((l) => l.id)); // ikisi onay bekler durumda kalsın
    app.bulkApprove();
    await app.sendEmails();
    await settle();
    {
      // Kurgulanan yanıtlar (bkz. REPLIES). Metin uygulamanın simülasyon bankasından gelir ve gerçek sınıflandırıcıdan geçer.
      const all = ui.store.getLeads();
      const prof = ui.get('activeProfile')();
      const CL = ui.get('CL');
      for (const [name, category, i] of REPLIES) {
        const l = all.find((x) => x.company_name === name);
        if (!l || !['sent', 'opened'].includes(l.status)) throw new Error(`Yanıt kurgulanamadı: ${name} (${l && l.status})`);
        const text = prof.replyBank[category][i](l.contact_name);
        const shownText = CL(text);
        const got = app._recordReply(l, text, 'simulation', ui.store.getSalesReps(), all, undefined, null, shownText === text ? {} : { shownText });
        if (got.category !== category) throw new Error(`${name}: beklenen sınıf ${category}, çıkan ${got.category}`);
      }
      ui.store.saveLeads(all);
      app.updateStep(6, 'done');
      app.refreshAll();
      await settle(400);
    }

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
    // Asistanın hazır soruları arayüzdeki listeden alınır (İngilizce veride sözlükteki karşılıklarıyla sorulur).
    const dict = require('../public/i18n-en.js');
    const questions = app.ASSISTANT_STARTERS.map((q) => { const t = LANG === 'en' ? dict[q] : q; if (!t) throw new Error(`Hazır sorunun çevirisi yok: ${q}`); return t; });
    if (questions.length !== ASSISTANT_SCRIPT.length) throw new Error('Hazır soru sayısı ile kayıtlı yanıt sayısı tutmuyor');
    out.assistant_chats = await recordAssistantChat(out, campaign.id, questions);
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
