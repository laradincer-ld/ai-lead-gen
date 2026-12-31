# AI Lead Gen: kullanım kılavuzu

Uygulamanın özelliklerini ekran ekran anlatan Türkçe kılavuz. Projenin genel tanıtımı ve kurulum için [README](../README.md).

## Hızlı Başlatma

Uygulama artık gerçek Apollo.io lead verisi çekebiliyor. Bunun için bir Node.js sunucusu gerekiyor (sadece statik dosya sunucusu — `python3 -m http.server` — ile Apollo özelliği çalışmaz, çünkü Apollo API anahtarı sunucu tarafında saklanmalı).

```bash
npm install
npm start
```

Tarayıcıda açın: **http://localhost:3000**

### Kendi GCP projende ve Gmail'inle çalıştırma

Cloud Run + Cloud SQL (PostgreSQL) üzerinde, Google ile girişli ve Gmail API'den gerçek gönderim yapan kurulum için: [docs/gcp-kurulum.md](gcp-kurulum.md). `GOOGLE_CLIENT_ID` ve veritabanı ayarları boşken uygulama yerelde eskisi gibi girişsiz ve SQLite ile çalışır.

### Apollo.io gerçek veri entegrasyonu

1. `.env.example` dosyasını `.env` olarak kopyalayın.
2. Apollo hesabınızdan (Settings → Integrations → API) bir API anahtarı alıp `.env` içine yazın:
   ```
   APOLLO_API_KEY=xxxxxxxxxxxxxxxx
   ```
3. Sunucuyu yeniden başlatın (`npm start`). "Lead Pipeline" sayfasındaki **Apollo: Bağlı** rozeti anahtarın tanındığını gösterir.
4. "Gerçek Veri Çek" butonu, o an tanımlı ICP'deki sektör/lokasyon/unvan filtrelerine göre Apollo'nun gerçek insan veritabanında arama yapar ve bulunan kişileri e-posta zenginleştirmesiyle birlikte lead pipeline'a ekler. **Her arama ve zenginleştirme Apollo kredisi harcar** — bu geri alınamaz, bu yüzden `per_page` alanını (varsayılan 10, maksimum 25) küçük tutmanız önerilir.
5. Apollo'da VKN (vergi kimlik no) verisi yoktur; mevcut müşteri çakışma kontrolü artık **şirket domaini** üzerinden yapılır ("Çakışma Kontrolü Çalıştır").

### Lusha e-posta yedeği (isteğe bağlı)

Anahtar [Lusha API Dashboard](https://dashboard.lusha.com/api/manage-api-keys) sayfasında üretilir. Bu sayfayı yalnızca API erişimi olan admin/manager kullanıcılar görebilir. `.env` içine `LUSHA_API_KEY=...` eklenirse, Apollo'nun e-posta bulamadığı veya geçersiz dediği kişiler aynı arama sırasında Lusha'nın `/v3/contacts/search-and-enrich` uç noktasına sorulur. Rozet **Apollo + Lusha: Bağlı** olur ve bu leadlerin yanında **Lusha** etiketi görünür. Lusha'nın güven notu A+/A olan adresler doğrulanmış, diğerleri "Bekliyor" sayılır. Lusha'ya yalnızca eksik e-postalar sorulduğu için ek kredi harcaması sınırlı kalır; harcanan Lusha kredisi sonuç notunda gösterilir. Lusha hata verirse arama Apollo sonuçlarıyla tamamlanır.

### Firma Geçmişi (silinmez etkileşim kaydı)

Onaylanan, gönderilen, açılan ve ulaşmayan mailler, gelen yanıtlar ve "kişi ayrıldı" işaretleri SQLite'taki `interaction_history` tablosuna firma bazında yazılır. Bu tablo:

- `app_state`'ten ayrıdır; "Tüm verileri sıfırla" ona dokunmaz.
- Veritabanı tetikleyicileriyle UPDATE/DELETE'e kapalıdır; düzeltme gerekirse yeni bir olay eklenir.
- Kişiye değil firmaya (domain, yoksa normalize edilmiş firma adı) bağlıdır. Kişi ayrılsa da firmanın geçmişi kalır ve aynı firmadan yeni bir lead çekildiğinde Lead Pipeline'da "📁 Geçmiş" bağlantısı görünür.

"Firma Geçmişi" sayfasında zaman çizelgesi, kişi bazlı **Ayrıldı** işareti ve CSV dışa aktarım (tüm firmalar veya tek firma) bulunur. Ayrıldı işaretli kişilere mail üretilmez ve gönderilmez. Özellik eklenmeden önce gönderilmiş mailler ilk açılışta otomatik aktarılır.

Apollo anahtarı olmadan da uygulama "Örnek Veri Çek" ile tamamen çalışır (demo/POC modu, sabit örnek veriyle).

## Özellikler

1. **ICP Tanımı** - Sektör, lokasyon, unvan ve acı noktası filtreleri
2. **Veri Çekme** - Apollo.io'dan gerçek lead verisi (canlı arama) veya örnek lead verileri (10 firma, İstanbul bazlı)
3. **Çakışma Kontrolü** - Şirket domaini üzerinden mevcut müşteri çakışma tespiti (5 mevcut müşteri)
4. **AI E-posta Üretimi** - 3 senaryo: Maliyet, Teslimat Hızı, İade Süreci
5. **İnsan Onayı** - Mail önizleme, düzenleme ve onay/red
6. **E-posta Gönderimi** - Simülasyonlu gönderim + açılma takibi
7. **Yanıt Yönetimi** - Otomatik satış temsilcisi yönlendirme
8. **Raporlama** - KPI dashboard + detaylı rapor + CSV export

## Şirket Profili ve AI mail üretimi

Her kurulum tek bir şirket içindir. İlk açılışta **Şirket Profili** ekranı gelir; şirket adı, ne sunduğunuz ve gönderen adı doldurulup kaydedilene kadar diğer sayfalar kilitlidir. Web sitesi alanının altındaki **Web sitesinden öner** düğmesi (Claude anahtarı gerekir, ücretlidir) sitenizi okuyup alanlar için öneri getirir; seçtikleriniz forma yazılır, siz kaydedene kadar profil değişmez ve kanıtlanmış bilgi adayları önceden seçili gelmez. Profilde logo, marka rengi, faydalar, kanıtlanmış bilgiler (rakam, referans, sertifika), maillerin çağrısı, üslup ve satış temsilcileri tanımlanır. Kayıt `app_state` tablosunda `company` anahtarıyla tutulur; `public/profiles.js` bu kaydı uygulamanın kullandığı profile çevirir.

- **AI ile mail (önerilir):** `.env` içine `ANTHROPIC_API_KEY` eklenirse mailler sunucuda Claude ile (varsayılan `claude-opus-5-5`, `ANTHROPIC_MODEL` ile değiştirilebilir) kişiye özel yazılır. Modele yalnızca firma, unvan, sektör, şehir, çalışan sayısı ve Apollo kancası gider; kişinin adı ve e-postası gönderilmez, hitap ve imza tarayıcıda eklenir. Model yalnızca Şirket Profili'ndeki bilgileri kullanacak şekilde yönlendirilir; rakam veya referans uydurmaması istenir, yine de her mail gönderilmeden önce insan onayından geçer.
- **Şablon modu:** Anahtar yoksa ya da AI hata verirse mailler profil bilgilerinden basit bir şablonla üretilir. Mail önizlemesinde hangi yöntemle yazıldığı görünür.
- Acı noktaları ICP'de serbest metin olarak yazılır; her satır leadlere sırayla dağıtılır ve o mailde vurgulanır.

## Lead kaynakları ve CRM

- **AI ile firma araştırması:** Lead Pipeline'daki "AI ile Firma Araştır" düğmesiyle Claude web'de arar ve ICP'nize uyan firmaları, neden uygun olduklarını ve kaynak bağlantısını listeler. Apollo ya da başka bir veri sağlayıcı gerektirmez. Kaynağı arama sonuçlarında gerçekten görülen firmalar "✓ aramada görüldü" olarak işaretlenir; diğerleri uyarıyla gelir ve siz seçmeden eklenmez. Araştırma firma düzeyindedir, kişi bilgisi toplamaz.
- **Kişi Bul:** Araştırmayla ya da CSV ile eklenmiş, kişisi olmayan firmaların alan adında Hunter ile kişi arar ve ICP'deki hedef unvana en uygun olanı seçer (alan adı başına bir Hunter isteği). İlk aramada hedef unvanda kimse çıkmazsa ve hedef unvanlar tek bir bölümü gösteriyorsa (ör. bilgi işlem) aynı alan adı o bölümle bir kez daha aranır; bu ikinci bir istektir. Unvanı tam uymayan kişi ⚠ ile işaretlenir.
- **Her biçimde CSV:** Apollo, LinkedIn Sales Navigator ya da başka bir araçtan dışa aktarılmış dosyalar sütun adları ne olursa olsun yüklenebilir; başlıklar tanınmazsa Claude sütunları eşleştirir (örnek satırlar maskelenerek gönderilir, kişilerin adı ve e-postası modele gitmez).

- **Apollo** (ana kaynak): ICP'ye göre karar verici arama ve zenginleştirme; e-posta bulunamazsa Lusha yedeği.
- **Lusha ile Ara** (`LUSHA_API_KEY`): ICP unvanları, konumu ve çalışan sayısıyla Lusha'da kişi arar (firma başına bir kişi), yalnızca e-postası olan kişilerin e-postasını açar. Pipeline'daki ve mevcut müşteri listesindeki firmalar atlanır.
- **CSV'den Yükle**: LinkedIn, fuar listesi ya da başka bir araçtan gelen liste. Başlıklar Türkçe veya İngilizce tanınır (firma, e-posta veya domain zorunlu; ad, soyad, unvan, sektör, şehir, linkedin, telefon isteğe bağlı). Virgül ve noktalı virgül desteklenir; tekrarlayan e-postalar atlanır, CSV e-postaları doğrulanmamış sayılır.
- **Hunter ile E-posta** (`HUNTER_API_KEY`): Kampanyadaki e-postası eksik leadler için domain + ad soyadla e-posta bulur, doğrulanmamış e-postaları doğrular (en fazla 25 lead; yalnızca Hunter'ın "valid" dediği doğrulanmış sayılır).
- **HubSpot CRM** (`HUBSPOT_ACCESS_TOKEN`: özel uygulama anahtarı ya da yeni hesaplarda hizmet anahtarı; fırsat, satış hattınızın ilk açık aşamasında açılır; başka bir aşama isterseniz `HUBSPOT_DEAL_STAGE` ile kimliğini verin): Gmail'den gönderilen her mail ve gerçek her yanıt HubSpot'a firma (domain) + kişi (e-posta) + not olarak yazılır; "ilgili" ve "bilgi istiyor" yanıtlarında fırsat (deal) açılır. Lead penceresindeki "HubSpot'a aktar" ile elle de aktarılabilir. Aynı olay iki kez yazılmaz. Simülasyon yanıtları aktarılmaz.

## Gönderen kimliği ve ret listesi

- **Alt bilgi:** Her mailin altına gönderim anında ticari unvan, adres, telefon, web sitesi, MERSİS/VKN ve ret (listeden çıkma) metni eklenir. Mail metninden silinemez; Şirket Profili → "Gönderen kimliği ve ret" bölümünden değişir. Mail önizlemesinde görünür. Hangi bilgilerin zorunlu olduğunu hukuk danışmanınızla teyit edin.
- **Sunucu kuralları (gerçek Gmail gönderimi):** Şirket Profili'nde adres ve ret metni yoksa, mailde ret satırı yoksa ya da alıcı ret listesindeyse mail gönderilmez.
- **Tek tıkla çıkış:** Her mailin sonunda alıcıya özel bir çıkış bağlantısı bulunur; bağlantı uzun bir adres olarak değil, Şirket Profili'nde belirlediğiniz kelimeye (varsayılan "Listeden çık", isterseniz "Unsubscribe") gömülü görünür; Gmail ve Yahoo ayrıca kendi "Abonelikten çık" düğmesini gösterir. Bağlantıya tıklayan kişi onay düğmesine basınca ret listesine girer ve bekleyen takipleri iptal olur. "Listeden çıkar" yazarak yanıtlamak da çalışmaya devam eder.
- **Ret listesi:** "Listeden çıkar" yanıtları (Gmail'den gelen ya da yapıştırılan), maildeki çıkış bağlantısı, Gmail'in "Aboneliği iptal et" düğmesiyle gelen talepler ve elle eklenen adresler listeye girer. Kayıtlar silinmez etkileşim geçmişinde (`opt_out` / `opt_out_revoked` olayları) tutulur; her kampanyada geçerlidir ve "Tüm verileri sıfırla" listeyi silmez. Yanlış sınıflandırılan bir yanıt ICP sayfasındaki listeden "Geri al" ile düzeltilebilir. Simülasyon yanıtları listeye yazılmaz.

## Gönderen itibarını koruma

- **Gönderim kutuları:** Kenar çubuğundaki "+ Kutu ekle" ile birden fazla Gmail hesabı gönderim kutusu olarak bağlanır (açılan Google ekranında eklenecek hesabı seçin; uygulamadaki oturumunuz değişmez). İlk mailler kutulara dağıtılır; aynı firmadaki kişilere aynı kutudan yazılır. Takip mailleri ve cevaplar konuşmanın başladığı kutudan gider, yanıtlar her kutudan okunur. Limit, ısınma ve bounce freni her kutu için ayrıdır; E-posta Kampanyası sayfasında kutu kutu görünür.
- **Isınma limiti:** Yeni bağlanan Gmail hesabı ilk 3 gün en fazla 10, ilk 7 gün en fazla 20 mail gönderir; sonra `DAILY_SEND_LIMIT` geçerli olur (kutu başına).
- **Bounce freni:** Son 14 günde en az 10 gönderimin %10'u ulaşmadıysa yeni gönderimler ve takipler durur. E-posta Kampanyası sayfasında uyarı çıkar; adresleri düzeltip "Listeyi düzelttim, devam et" ile açarsınız.
- **CRM'den mevcut müşteriler:** HubSpot bağlıysa ICP sayfasındaki "HubSpot'tan Müşterileri Çek" düğmesi, yaşam döngüsü "Müşteri" olan firmaları mevcut müşteri listesine ekler; çakışma kontrolü bu firmalara mail gitmesini engeller.
- **E-posta kontrolü:** Lead Pipeline'daki "E-postaları Kontrol Et", doğrulanmamış adreslerin alan adının e-posta alıp almadığına bakar (ücretsiz); almıyorsa adres geçersiz sayılır. Posta kutusu düzeyinde doğrulama için Hunter gerekir. Adresi kendiniz biliyorsanız "doğrulandı say" diyebilirsiniz.
- **Aynı kişiye tekrar yazmama:** Çakışma kontrolü, başka bir kampanyada zaten yazılmış kişiyi "Daha önce yazıldı" olarak eler. Sunucu da aynı adrese 30 gün içinde ikinci bir ilk temas maili göndermez (sıfırlama sonrası yeniden yüklenen listeler dahil).
- **Alan adı kayıtları:** E-posta Kampanyası sayfasındaki "Alan adı kayıtlarını kontrol et" bağlantısı gönderen alan adınızın SPF, DKIM ve DMARC kayıtlarına bakar ve eksik olanı nasıl ekleyeceğinizi söyler.

## Lead Zekâsı ve Yanıt Yönetimi

- **Uyum skoru (0-100):** Her lead kampanyasının ICP'sine göre puanlanır (sektör, çalışan sayısı, unvan, lokasyon, zamanlama sinyali, e-posta kalitesi). Pipeline'da skora tıklayınca her ölçütün gerekçesi görünür; liste skora göre sıralanır.
- **Kaynaklı kanca:** Apollo verisinden (yeni göreve başlama, çalışan artışı, lokasyon sayısı, e-ticaret faaliyeti) mailin açılışına bir cümle eklenir. Kanıt ve kaynak mail önizlemesinde gösterilir; veri yoksa kanca uydurulmaz. (İş ilanı kancası için Apollo API anahtarınızda `job_postings` yetkisi gerekir.)
- **Apollo dışı leadlerde kanca:** CSV ya da Lusha'dan gelen leadler "Apollo ile Kanca Ara" ile Apollo'da eşleştirilir; kişi doğrulanırsa aynı sinyallerden kanca üretilir (eşleşen kişi başına Apollo kredisi). Apollo kişiyi başka bir şirkette gösteriyorsa kanca yazılmaz, lead penceresinde uyarı çıkar. Ayrıca kendi bildiğiniz gerçek bir bilgiyi kanca yapabilirsiniz: CSV'ye `kanca` sütunu ekleyin ya da lead penceresinde "Kendi kancanı yaz"a tıklayın. Kendi kancanız mailde "Sizin notunuz" kaynağıyla görünür ve Apollo kancasının önüne geçer.
- **Yanıt sınıflandırma:** Gelen yanıt ilgili / bilgi istiyor / daha sonra / yanlış kişi / ilgilenmiyor / listeden çıkar / otomatik yanıt olarak etiketlenir, önceliklendirilir, bölgeye göre temsilciye atanır ve temsilci için cevap taslağı hazırlanır (AI müşteriye kendisi yanıt vermez). "Listeden çıkar" diyenler kara listeye alınır. Yanıt Yönetimi sayfasından gerçek bir yanıtı yapıştırarak da sınıflandırabilirsiniz.
- **Yanıt sınıflandırma (Claude):** `ANTHROPIC_API_KEY` varsa gerçek yanıtlar (Gmail'den okunan veya yapıştırılan) Claude ile sınıflandırılır; gerekçe ve temsilci için cevap taslağı yanıt penceresinde görünür. Taslakta fiyat/tarih uydurulmaz, köşeli parantezli yer tutucu bırakılır. "Listeden çıkar" ifadesi kurallarla yakalanırsa Claude ne derse desin ret sayılır. Claude kullanılamazsa (anahtar yok, hata, günlük sınır) kural tabanlı sınıflandırma devreye girer. Simülasyon yanıtları Claude'a gönderilmez.
- **Takip dizileri:** Claude ilk maille birlikte iki kısa takip maili yazar (varsayılan 3. ve 7. gün; Şirket Profili'ndeki "takip günleri" alanından ya da her mailin penceresinden değiştirilir). Mail penceresinde düzenlenir ve ilk maille birlikte onaylanır; istenirse kapatılır. Gmail'den gönderilen mailin takipleri aynı konuşmaya yanıt olarak, yalnızca hafta içi 09:00–18:00 (İstanbul) arasında gider. Yanıt, bounce, "listeden çıkar" veya "kişi şirketten ayrıldı" gelirse kalan takipler kendiliğinden iptal olur; mail penceresindeki "Takibi durdur" ile elle de durdurulur. Durum e-posta tablosunda görünür.
- **Ek dosyalar:** E-posta Kampanyası sayfasındaki "Dosya Ekle" ile sunum, vaka analizi gibi dosyalar yüklenir (PDF, PowerPoint, Word, Excel, görsel; dosya başına 5 MB). Her dosya için hangi maile ekleneceği seçilir: ilk mail, 1. takip ya da 2. takip. Yanıta cevap yazarken de dosya eklenebilir. İlk soğuk maile dosya eklemek spam filtrelerine takılma olasılığını artırır; takip mailine ya da cevaba eklemek daha güvenlidir.
- **Arka planda yanıt okuma:** Cloud Scheduler saatte bir yanıtları okur, Claude ile sınıflandırır, takipleri gönderir; uygulama kapalıyken de çalışır. Uygulama açıkken aynı iş 10 dakikada bir yapılır. Kurulum: `bash scripts/gcp-scheduler.sh <gcloud-yapilandirmasi> <proje-id>` (CRON_SECRET'ı Secret Manager'a koyar, Cloud Run'a bağlar, görevi oluşturur).
- **Yeni yanıt bildirimi:** Şirket Profili'ne bildirim e-postası yazarsanız, yeni bir gerçek yanıt geldiğinde o adrese sınıfı ve metniyle birlikte özet mail gider; uygulama kapalıyken de çalışır. Uygulama açıkken yanıtlar 3 dakikada bir ve sekmeye her dönüşte kendiliğinden kontrol edilir.
- **Temsilci dağıtımı:** Yanıtların temsilcilere bölgeye göre mi, sektöre göre mi, yoksa eşit mi dağıtılacağı Şirket Profili'nden seçilir.
- **CRM notları:** HubSpot bağlıysa firma geçmişindeki her gelişme (gönderilen mail, takip, gelen yanıt, gönderilen cevap, ulaşmayan mail, listeden çıkma, kişinin ayrılması) ilgili kişi ve firmaya not olarak düşer; sıcak yanıtta fırsat açılır.
- **Cevabı uygulamadan gönderme:** Yanıt penceresindeki taslağı düzenleyip "Gmail'den gönder" ile aynı konuşmaya yanıt olarak gönderirsiniz. Onayınız olmadan gitmez; alıcıyı sunucu belirler (konuşmanın asıl alıcısı), listeden çıkan kişiye gitmez. Gönderilen cevap firma geçmişine ve (bağlıysa) HubSpot'a yazılır.
- **Temsilciye devretme:** Yanıt penceresinde otomatik atanan temsilciyi listeden değiştirebilir, sonra "Temsilciye devret" ile müşteriye bir tanıştırma maili gönderebilirsiniz. Mail aynı konuşmadan gider, temsilci bilgidedir (CC); müşteri "tümünü yanıtla" dediğinde yanıt temsilciye de ulaşır. Temsilciye ayrıca kısa bir özet gider, bekleyen takipler iptal edilir. Devirden sonra müşteri yalnızca gönderim adresine yanıt verirse yanıt temsilciye kendiliğinden iletilir ve yanıt penceresinde devir kaydının altında görünür. Temsilcinin e-posta adresi Şirket Profili'ndeki listede dolu olmalıdır. Cevapta ya da tanıştırma metninde `[gün/saat]` gibi doldurulmamış bir yer tutucu varsa mail gönderilmez.
- **Hatırlatma:** "Daha sonra" diyen yanıtlarda Claude yanıttaki zamanı tarihe çevirir (yoksa 90 gün varsayılır); tarih yanıt penceresinden değiştirilebilir. Günü gelen hatırlatmalar Yanıt Yönetimi listesinin başına çıkar.
- **Arama listesi:** Yanıt Yönetimi sayfasındaki "Arama Listesi" kartı, takip mailleri bitmiş ve iki gün içinde yanıt vermemiş kişileri listeler. Uygulama kimseyi aramaz: aramayı temsilci yapar. Her satırda gönderilen mailin konusu, kullanılan kanca ve vurgulanan sorun durur; Claude açıksa "Konuşma notu yaz" kısa bir açılış cümlesi, iki-üç soru ve olası bir itirazın karşılığını hazırlar (kişi adı, e-posta ve telefon Claude'a gitmez). Telefon numarası "Numara ekle" ile girilir ya da CSV'deki "telefon" sütunundan gelir. Aramadan sonra sonucu seçip "Sonucu kaydet" dersiniz: toplantı alındı, görüşüldü (ilgileniyor / ilgilenmiyor), ulaşılamadı ya da tekrar aranacak (tarihle). Sonuç firma geçmişine yazılır ve HubSpot bağlıysa not olarak düşer; mail yanıt oranını ve huniyi değiştirmez. Ulaşılamayan ve tekrar aranacak kişiler listede kalır, günü gelen geri arama en üste çıkar. Telefonda "bir daha aramayın/yazmayın" diyen kişiyi ayrıca Ret Listesi'ne eklemeniz gerekir.
- **Yönlendirilen kişi:** "Bu konu bende değil, X'e yazın" yanıtlarında işaret edilen kişi çıkarılır ve tek tıkla aynı kampanyaya aday lead olarak eklenir. Eklenince çakışma kontrolünden geçer ve mail taslağı hemen hazırlanır; taslak yanıt penceresindeki "Mail taslağını aç ve onayla" düğmesinden ya da E-posta Kampanyası listesinden açılır, onaylanmadan gitmez. Açılış cümlesi yönlendirmenin kendisidir ("… bu konuda sizinle görüşmemi önerdi").
- **Gerçek ölçüm:** Gmail'den gerçek gönderim varsa Dashboard, Raporlar ve Kampanyalar yalnızca gerçek gönderimleri ve gerçek yanıtları sayar; açılma oranı yerine olumlu yanıt (ilgili + bilgi isteyen) gösterilir. Açılma takibi yoktur (piksel teslim edilebilirliği düşürür, Apple Mail'de güvenilir değildir). Gerçek gönderim yoksa değerler "simülasyon" olarak işaretlenir.
- **Kampanya hunisi ve "Ne işe yarıyor?":** Dashboard'daki huni, leadlerin hangi aşamaya kadar ilerlediğini ve her aşamanın bir öncekine oranını gösterir. Altındaki tablo yanıt oranını kancaya, sektöre, unvana, mail motoruna ya da gönderim kutusuna göre karşılaştırır. Ulaşan maili 5'ten az olan satırlar "Örnek küçük" diye işaretlenir; o satırlardaki orana göre karar vermeyin. Gmail bağlı değilken değerler simülasyondur ve öyle yazılır.
- **Yanıtlardan öğren:** ICP sayfasındaki "Yanıtlardan öneri çıkar" düğmesi, gönderdiğiniz maillerin sonuçlarını sektör ve unvana göre tablolar ve ICP için öneri çıkarır: ICP'de olmadığı hâlde olumlu yanıt veren gruplar için "ICP'ye ekle", ICP'de olduğu hâlde hiç olumlu yanıt vermeyenler için "ICP'den çıkar". Kampanya seçiliyse o kampanyanın kendi ICP'siyle karşılaştırılır. Ulaşan maili 5'ten az olan gruplar için öneri çıkmaz. Gerçek gönderim varsa Claude tabloyu yorumlar ve gerekçe yazar; simülasyon sonuçlarında yalnızca kural tabanlı öneri gösterilir. Öneriler önceden seçili gelmez; seçtikleriniz forma yazılır ve ICP ancak "ICP Kaydet" ile değişir.
- **Haftalık özet:** Dashboard'daki "Haftalık özet" kartı çeyrek hedefinize göre gidişatı ("4 / 10, bu hızla çeyrek sonunda yaklaşık 5"), son 7 günün ve çeyreğin gönderim ve yanıt sayılarını, HubSpot bağlıysa açık fırsatları, 14 gündür hareketsiz kalanları ve haftanın kazanılan/kaybedilenlerini gösterir; altında öneriler yer alır. Hedefi Şirket Profili'nden girersiniz: sayı, ölçüt (olumlu yanıt ya da toplantı) ve toplantı için HubSpot'taki aşamanın adı. Toplantı sayısı CRM'den okunur: bu çeyrekte açılmış ve o aşamaya ya da ilerisine gelmiş fırsatlar sayılır. "Haftalık özet maili"ni açarsanız aynı özet her pazartesi sabahı bildirim adresinize gelir; karttaki "Özeti şimdi mail gönder" düğmesi beklemeden yollar. Gerçek gönderim ya da CRM verisi yokken mail gönderilmez. HubSpot özel uygulamasında fırsatları okuma izni (`crm.objects.deals.read`) gerekir.
- **Rehberli tur:** Demoda ilk açılışta dokuz adımlık bir tur başlar; üstteki demo uyarısındaki "Turu başlat" düğmesiyle yeniden açılır.

## Güvenlik

- Giriş yalnızca `ALLOWED_EMAILS` listesindeki Google hesaplarına açıktır; liste her istekte kontrol edilir. Canlı ortamda giriş ayarları eksikse sunucu açılmaz.
- Dışarıdan gelen her metin (gelen mailler, CSV, Apollo, Claude çıktısı) ekrana etkisizleştirilerek basılır; e-posta adresleri dar bir desenle doğrulanır.
- Oturumu olmayan istekler işlenmeden reddedilir; başka sitelerden gelen yazma istekleri kabul edilmez; yanıtlar tarayıcı güvenlik başlıklarıyla gönderilir.
- API anahtarları yalnızca sunucudadır; Gmail izni veritabanında şifreli saklanır.

## Testler

```bash
npm test
```

Sunucu kuralları, giriş ve Gmail bağlantısı, takip dizileri, veri sağlayıcılar ve arayüzdeki iş kuralları sahte servislerle denenir; gerçek API'ye istek çıkmaz, kredi harcanmaz. PostgreSQL üzerinde de denemek için: `TEST_DATABASE_URL=postgres://kullanici@127.0.0.1:5432/postgres npm test`.

## Veri Saklama ve Sıfırlama

Kampanyalar ve leadler sunucuda kayıt kayıt saklanır; tarayıcı yalnızca değişen kaydı gönderir. İki pencere ya da iki kişi aynı anda çalışabilir: farklı leadlerdeki değişiklikler birbirini ezmez, aynı lead iki yerde değiştirilirse ilk kaydedilen kalır ve diğer pencere uyarılır. Eski sürümden kalan veriler ilk açılışta kendiliğinden yeni yapıya taşınır.


`npm start` ile çalışırken ICP, kampanyalar ve leadler sunucudaki SQLite veritabanında (`data/leadgen.db`) saklanır; tarayıcı verisi silinse bile sayfa açılışında geri yüklenir. Sol alttaki satır durumu gösterir. Sunucu yoksa (`python3 -m http.server`) veriler yalnızca o tarayıcıda tutulur.

Apollo'dan veri çekerken daha önce çekilmiş veya mevcut müşteri olan firmalar kredi harcanmadan atlanır, aynı ICP araması kaldığı sayfadan devam eder.

Sıfırlamak için Dashboard'daki **Tüm Verileri Sıfırla** butonu (hem tarayıcıyı hem sunucuyu temizler) veya konsolda `store.resetAll()`.
