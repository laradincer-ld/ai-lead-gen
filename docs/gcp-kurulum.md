# Kendi GCP projende ve Gmail'inle kurulum

Bu rehber uygulamayı kişisel bir GCP projesinde Cloud Run + Cloud SQL (PostgreSQL) üzerinde çalıştırır ve kişisel Gmail hesabından gerçek mail gönderip yanıtları okumasını sağlar.

**Senin yapman gerekenler:** gcloud kurulumu ve girişi, proje ve faturalandırma, OAuth onay ekranı ve istemcisi. Bunlar hesap, ödeme ve onay adımları olduğu için senin tarafından yapılmalı. Geri kalan komutları birlikte çalıştırabiliriz.

Komutlardaki `PROJE_ID`, `YAPILANDIRMA` (gcloud yapılandırmasının adı), `CLIENT_ID` ve adres gibi değerleri kendi değerlerinle değiştir. Örneklerde bölge `europe-west1`.

Hangi anahtarın neyi açtığı ve hangisinin ücretli olduğu sondaki [Ortam değişkenleri](#ortam-değişkenleri) bölümündedir. Kısaca: Claude anahtarı (`ANTHROPIC_API_KEY`) olmadan uygulama çalışır ama mailler şablonla üretilir; asistan, kampanya ajanı ve firma araştırması kapalı kalır.

---

## 1. Google Cloud CLI (gcloud)

1. https://cloud.google.com/sdk/docs/install adresindeki macOS adımlarıyla kur.
2. Terminalde giriş yap ve varsayılan ayarları seç:

```bash
gcloud init
```

`gcloud init` bir yapılandırma oluşturur (adı çoğunlukla `default`). 5. ve 10. adımdaki betikler yapılandırmanın adını ilk argüman olarak ister; adını `gcloud config configurations list` ile görebilirsin. Başka projelerle karışmasın istersen bu proje için ayrı bir yapılandırma aç: `gcloud config configurations create YAPILANDIRMA`.

Docker gerekmez; Cloud Run kodu kaynaktan kendisi derler.

## 2. Proje ve faturalandırma

```bash
gcloud projects create PROJE_ID --name="AI Lead Gen"
gcloud config set project PROJE_ID
```

Ardından https://console.cloud.google.com/billing adresinden projeye bir faturalandırma hesabı bağla. Cloud SQL ücretlidir; en küçük paylaşımlı makinenin güncel fiyatını konsoldan kontrol et. Bütçe uyarısı (Billing → Budgets & alerts) kurmanı öneririm.

Gerekli API'leri aç:

```bash
gcloud services enable run.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com gmail.googleapis.com
```

## 3. Veritabanı (Cloud SQL, PostgreSQL)

```bash
gcloud sql instances create leadgen-db --database-version=POSTGRES_16 --edition=ENTERPRISE --tier=db-f1-micro --region=europe-west1
```

Kurulum birkaç dakika sürer. `leadgen` veritabanını, `leadgen` kullanıcısını ve şifresini 5. adımdaki betik oluşturur; tabloları uygulama ilk açılışta kendisi oluşturur.

## 4. Google ile giriş ve Gmail izni (OAuth)

Konsolda **Google Auth Platform** (APIs & Services → OAuth consent screen):

1. **Branding:** Uygulama adı ve destek e-postası (kendi Gmail'in).
2. **Audience:** User type **External**. Test users'a kendi Gmail adresini ekle.
3. **Data Access:** Şu iki kapsamı ekle: `.../auth/gmail.send` ve `.../auth/gmail.readonly`.
4. **Clients → Create client → Web application.** Authorized redirect URIs:
   - `http://localhost:3000/auth/callback` (yerelde denemek için)
   - Cloud Run adresi belli olunca (6. adım) `https://...run.app/auth/callback`
5. Client ID ve Client secret değerlerini not al.

**7 günlük oturum sınırı:** Uygulama "Testing" durumundayken Google, Gmail bağlantısını 7 günde bir düşürür. Bunu önlemek için Audience sayfasında **Publish app** ile "In production" durumuna al. Uygulama Google tarafından doğrulanmadığı için Gmail'i bağlarken "Google bu uygulamayı doğrulamadı" uyarısı görürsün; kendi kullanımın için "Gelişmiş → devam et" ile geçebilirsin. Başkalarına açacaksan Google doğrulaması gerekir.

## 5. Gizli değerler (Secret Manager)

Hazır betik gizli değerleri Secret Manager'a koyar, veritabanını ve kullanıcısını oluşturur, Cloud Run'ın hizmet hesabına gereken iki izni verir. Önce proje klasöründeki `.env` dosyasına kullanacağın anahtarları yaz (`cp .env.example .env`; dosya git'e girmez):

| `.env` satırı | Ne açar | Gerekli mi |
| --- | --- | --- |
| `GOOGLE_CLIENT_SECRET` | Google ile giriş ve Gmail (4. adımdaki istemcinin gizli değeri) | Evet |
| `ANTHROPIC_API_KEY` | Claude: kişiye özel mail, yanıt sınıflandırma, CSV sütun eşleştirme, firma araştırması, kampanya ajanı, asistan | Hayır, ama yoksa mailler şablonla üretilir; ajan, asistan ve araştırma çalışmaz. Ücretli |
| `HUNTER_API_KEY` | Alan adından kişi ve e-posta bulma, adres doğrulama; ajanın kişi araması | Hayır. Ücretsiz planı sınırlı |
| `HUBSPOT_ACCESS_TOKEN` | CRM: mevcut müşterileri çekme, not ve fırsat yazma, haftalık özetin CRM bölümü | Hayır |
| `APOLLO_API_KEY` | Apollo kişi araması ve sinyal eşleştirmesi | Hayır. Ücretli plan ister (ücretsiz planda iki uç da kapalı) |
| `LUSHA_API_KEY` | Lusha kişi araması ve e-posta yedeği | Hayır. Ücretli |

Sonra:

```bash
bash scripts/gcp-secrets.sh YAPILANDIRMA PROJE_ID
```

Betiğin yaptıkları:

- `PGPASSWORD` ve `SESSION_SECRET` değerlerini rastgele üretir; `.env`'de yazsa bile oradan almaz.
- Yukarıdaki altı satırı `.env`'den okur ve aynı adla birer gizli değer oluşturur. `.env`'de boş olan atlanır ("atlandı" yazar). Zaten var olan gizli değere dokunmaz, yeni sürüm eklemez. Değerleri ekrana yazdırmaz.
- Cloud SQL örneğinde (varsayılan `leadgen-db`; başka adsa `INSTANCE=ad bash scripts/...`) `leadgen` veritabanını ve `leadgen` kullanıcısını oluşturur, kullanıcının şifresini `PGPASSWORD` yapar. Örnek hazır olmalıdır (3. adım).
- Cloud Run'ın varsayılan hizmet hesabına `roles/secretmanager.secretAccessor` ve `roles/cloudsql.client` izinlerini verir.

İkinci argüman verilmezse proje kimliği `GOOGLE_CLOUD_PROJECT` ortam değişkeninden okunur. `CRON_SECRET` bu betikte yoktur; onu 10. adımdaki betik üretir.

Sonradan bir anahtar eklemek ya da değiştirmek için (betik var olana dokunmadığı için elle):

```bash
printf %s 'YENI_DEGER' | gcloud secrets create HUNTER_API_KEY --data-file=-        # ilk kez
printf %s 'YENI_DEGER' | gcloud secrets versions add HUNTER_API_KEY --data-file=-  # var olanı değiştirmek
gcloud run services update leadgen --region europe-west1 --update-secrets HUNTER_API_KEY=HUNTER_API_KEY:latest
```

## 6. Cloud Run'a yükleme

Proje klasöründe:

```bash
gcloud run deploy leadgen --source . --region europe-west1 --allow-unauthenticated --max-instances 1 \
  --add-cloudsql-instances PROJE_ID:europe-west1:leadgen-db \
  --set-env-vars "PGHOST=/cloudsql/PROJE_ID:europe-west1:leadgen-db,PGUSER=leadgen,PGDATABASE=leadgen,GOOGLE_CLIENT_ID=CLIENT_ID,ALLOWED_EMAILS=senin@gmail.com,DAILY_SEND_LIMIT=30,MAIL_REDIRECT_TO=test-adresin@ornek.com" \
  --set-secrets "PGPASSWORD=PGPASSWORD:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest,SESSION_SECRET=SESSION_SECRET:latest,ANTHROPIC_API_KEY=ANTHROPIC_API_KEY:latest"
```

- `--set-secrets` listesine yalnızca 5. adımda gerçekten oluşan gizli değerleri yaz: olmayan bir gizli değere bağlanan yükleme başarısız olur. Kullandıkların için aynı biçimde ekle: `HUNTER_API_KEY=HUNTER_API_KEY:latest`, `HUBSPOT_ACCESS_TOKEN=HUBSPOT_ACCESS_TOKEN:latest`, `APOLLO_API_KEY=APOLLO_API_KEY:latest`, `LUSHA_API_KEY=LUSHA_API_KEY:latest`. Claude anahtarın yoksa `ANTHROPIC_API_KEY` parçasını çıkar.
- HubSpot'ta satış hattın özelleştirilmişse `--set-env-vars` listesine `HUBSPOT_PIPELINE` (hattın kimliği; varsayılan `default`) ve gerekirse `HUBSPOT_DEAL_STAGE` (fırsatın açılacağı aşamanın kimliği) ekle. İkisi de gizli değer değildir. `HUBSPOT_DEAL_STAGE` boşsa `appointmentscheduled`, o aşama hatta yoksa hattın ilk açık aşaması kullanılır.
- `--allow-unauthenticated`: Sayfaya herkes ulaşabilir ama uygulama yalnızca `ALLOWED_EMAILS` listesindeki Google hesabına giriş izni verir.
- Cloud Run'da `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAILS` ya da en az 32 karakterlik `SESSION_SECRET` eksikse sunucu açılmaz ve nedenini günlüğe yazar (yanlışlıkla herkese açık kalmasın diye).
- `MAIL_REDIRECT_TO`: İlk denemelerde açık bırak; tüm mailler alıcılar yerine bu adrese gider. Gerçek gönderime hazır olunca kaldır (8. adım).
- `--max-instances 1`: bazı korumalar (ör. az önce açılan CRM firmasını hatırlama) tek sunucu sürecinde geçerlidir.

Komut sonunda verilen `https://leadgen-...run.app` adresini al ve:

1. OAuth istemcisine `https://leadgen-...run.app/auth/callback` yönlendirme URI'sini ekle (4. adım).
2. Uygulamaya kendi adresini bildir:

```bash
gcloud run services update leadgen --region europe-west1 --update-env-vars APP_BASE_URL=https://leadgen-...run.app
```

`APP_BASE_URL` giriş yönlendirmesi ve maillerdeki "listeden çık" bağlantısı için gerekir; boşken çıkış bağlantısı üretilemez ve ret metni yanıtlayarak çıkmayı anlatır.

## 7. İlk giriş ve Gmail bağlantısı

1. Cloud Run adresini aç, **Google ile giriş yap**.
2. **Gmail'i bağla** bağlantısına tıkla → izin ekranında iki Gmail iznini de onayla.
3. Bir maili onaylayıp gönder. Test modunda mail `MAIL_REDIRECT_TO` adresine gelir.
4. O adresten maile yanıt ver, sonra **Yanıt Yönetimi → Şimdi kontrol et**. Yanıt sınıflandırılıp temsilciye yönlendirilir ve Firma Geçmişi'ne yazılır.

`MAIL_REDIRECT_TO` olarak kendi Gmail adresini yazma: uygulama kendi adresinden gelen mesajları yanıt saymaz.

## 8. Gerçek gönderime geçiş

```bash
gcloud run services update leadgen --region europe-west1 --remove-env-vars MAIL_REDIRECT_TO
```

Kişisel Gmail ile soğuk mailde düşük hacimde kal (varsayılan sınır son 24 saatte 30 mail). Alıcılar spam işaretlerse ana adresinin itibarı etkilenir. Ölçek büyüyünce ayrı bir gönderim domainine geçilmeli.

## 9. (İsteğe bağlı) Yerel verileri taşıma

Yereldeki kampanyaları ve Firma Geçmişi'ni Cloud SQL'e taşımak için [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy) ile bağlanıp:

```bash
PGHOST=127.0.0.1 PGUSER=leadgen PGPASSWORD="$(gcloud secrets versions access latest --secret=PGPASSWORD)" PGDATABASE=leadgen npm run migrate:pg
```

Şifre 5. adımda rastgele üretildiği için Secret Manager'dan okunur. Betik kaynak olarak `data/leadgen.db` dosyasını okur (başka dosya için `DB_FILE`).

Betik tekrar çalıştırılabilir; aynı olaylar iki kez yazılmaz. Gmail bağlantısı taşınmaz, Cloud Run'da yeniden bağlanır.

## 10. Takip mailleri ve arka planda yanıt okuma (Cloud Scheduler)

Takip mailleri ve yanıt okuma, uygulama kapalıyken de saatte bir çalışır:

```bash
bash scripts/gcp-scheduler.sh YAPILANDIRMA PROJE_ID
```

Cloud Run hizmeti yüklenmiş olmalıdır (6. adım). Hizmetin adı `leadgen`, bölgesi `europe-west1` değilse `SERVICE=ad REGION=bolge bash scripts/...` biçiminde ver. Betik Cloud Scheduler API'sini açar, rastgele bir `CRON_SECRET` üretip Secret Manager'a koyar, Cloud Run hizmetine bağlar ve saatte bir `POST /api/cron/tick` çağıran `leadgen-tick` görevini oluşturur (varsa günceller) ve bir kez dener. Gizli değer görevde `X-Cron-Secret` başlığı olarak durur; projede Scheduler görevlerini görebilen herkes görebilir. Takipler yalnızca hafta içi 09:00–18:00 (Türkiye saati) arasında ve resmî tatil olmayan günlerde gider (`SEND_WINDOW=off` kapatır; ek günler `SEND_HOLIDAYS` ile verilir). Kurulmazsa yanıtlar yalnızca uygulama açıkken okunur, takipler de ancak o zaman gider.

## Güncelleme

Kodda değişiklik yaptıktan sonra yeniden yüklemek için:

```bash
gcloud run deploy leadgen --source . --region europe-west1
```

Ortam değişkenleri ve gizli değerler önceki sürümden korunur.

## Ortam değişkenleri

Kodun okuduğu bütün değişkenler. Açıklamalı boş şablon `.env.example` dosyasındadır. "Gizli" sütunundakiler Cloud Run'da `--set-secrets` ile, öbürleri `--set-env-vars` ile verilir.

Kimlik, giriş ve veritabanı:

| Değişken | Gizli | Ne işe yarar |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | | OAuth istemcisi. `GOOGLE_CLIENT_SECRET` ile birlikte girişi ve Gmail API'yi açar; boşsa giriş kapalıdır (yalnızca yerelde) |
| `GOOGLE_CLIENT_SECRET` | ✓ | OAuth istemcisinin gizli değeri |
| `SESSION_SECRET` | ✓ | Oturum çerezi, Gmail token şifrelemesi ve çıkış bağlantılarının imzası; en az 32 karakter. Değişirse eski maillerdeki çıkış bağlantıları geçersiz olur |
| `ALLOWED_EMAILS` | | Giriş yapabilecek Google hesapları (virgülle) |
| `APP_BASE_URL` | | Uygulamanın dış adresi (giriş yönlendirmesi, çıkış bağlantısı) |
| `ALLOW_OPEN` | | `1` ise Cloud Run'daki "giriş ayarları eksikse açılma" denetimi bilerek aşılır. Kullanma |
| `PGHOST`, `PGUSER`, `PGDATABASE` | | PostgreSQL bağlantısı (`PGHOST` tanımlıysa SQLite yerine PostgreSQL). Kullanıcı, şifre ve veritabanı adını `pg` kitaplığı okur |
| `PGPASSWORD` | ✓ | Veritabanı şifresi |
| `DATABASE_URL` | ✓ | `PG*` yerine tek satırlık bağlantı adresi |
| `DB_FILE` | | Yerelde SQLite dosyasının yolu (varsayılan `data/leadgen.db`) |
| `PORT`, `HOST` | | Dinlenen port (varsayılan 3000) ve adres. Cloud Run ikisini kendisi ayarlar |

Dış servis anahtarları (hepsi isteğe bağlı):

| Değişken | Gizli | Ne açar | Ücret |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | ✓ | Claude ile mail, yanıt sınıflandırma, CSV eşleştirme, araştırma, ajan, asistan, konuşma notu | Ücretli; web araması ayrıca ücretlenir |
| `ANTHROPIC_MODEL` | | Kullanılacak Claude modeli (varsayılanı `llm.js`'te) | |
| `LLM_PROVIDER` | | `anthropic` (varsayılan), `vertex_claude` ya da `gemini` | Vertex AI kullanımı ücretli |
| `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | | Vertex sağlayıcıları için proje ve bölge | |
| `GOOGLE_ACCESS_TOKEN` | ✓ | Vertex için hazır erişim belirteci (yoksa hizmet hesabı kimliği kullanılır); yerel deneme içindir | |
| `GEMINI_MODEL`, `VERTEX_FALLBACK_MODEL` | | Gemini model adı; Vertex'te Claude bir isteği reddederse denenecek model | |
| `HUNTER_API_KEY` | ✓ | Alan adından kişi bulma, e-posta bulma ve doğrulama | Ücretsiz planı sınırlı |
| `HUBSPOT_ACCESS_TOKEN` | ✓ | HubSpot CRM (özel uygulama belirteci ya da hizmet anahtarı) | Ücretsiz hesapla çalışır |
| `HUBSPOT_PIPELINE`, `HUBSPOT_DEAL_STAGE` | | Fırsatın açılacağı hat ve aşama | |
| `APOLLO_API_KEY` | ✓ | Apollo araması ve sinyal eşleştirmesi | Ücretli plan gerekir |
| `LUSHA_API_KEY` | ✓ | Lusha araması ve e-posta yedeği | Ücretli |

Gönderim ve sınırlar:

| Değişken | Varsayılan | Ne işe yarar |
| --- | --- | --- |
| `MAIL_REDIRECT_TO` | boş | Doluysa bütün mailler bu adrese gider (test modu) |
| `DAILY_SEND_LIMIT` | 30 | Kutu başına son 24 saatte en çok gönderim |
| `WARMUP` | açık | `off` ısınma sınırını kapatır |
| `BOUNCE_PAUSE_PERCENT` | 10 | Bounce freninin eşiği |
| `CONTACT_COOLDOWN_DAYS` | 30 | Aynı adrese ikinci ilk temas için bekleme |
| `SEND_WINDOW` | açık | `off` takiplerin hafta içi 09:00–18:00 penceresini ve resmî tatil denetimini kapatır |
| `SEND_HOLIDAYS` | boş | Takip gönderilmeyecek ek günler (idari izin, köprü günü): `YYYY-AA-GG` ya da `GG.AA.YYYY`. Birden çok günü noktalı virgülle ayır: `gcloud`'da virgül değişken ayırıcısıdır. Sabit resmî tatiller ve 2028'e kadar dinî bayram günleri kodda yazılıdır |
| `CRON_SECRET` | boş | Saatlik görevin anahtarı (gizli; 10. adımdaki betik kurar). Boşsa `/api/cron/tick` kapalıdır |
| `DAILY_AI_LIMIT` | 100 | Son 24 saatte Claude ile mail üretimi |
| `DAILY_RESEARCH_LIMIT` | 10 | Günlük firma araştırması |
| `AGENT_MAX_TURNS` | 10 | Kampanya ajanının çalıştırma başına tur sınırı |
| `ASSISTANT_MAX_TURNS`, `ASSISTANT_MAX_QUESTIONS`, `ASSISTANT_CHAT_TOKENS`, `ASSISTANT_DAILY_LIMIT` | 6, 30, 400000, 40 | Asistanın soru başına tur, sohbet başına soru ve token, günlük tur sınırları |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `TEST_SEND_TO` | boş | Gmail API bağlı değilken uygulama şifresiyle deneme gönderimi (yalnızca `TEST_SEND_TO`, yoksa `GMAIL_USER` adresine). Cloud Run kurulumunda gerekmez |

Arayüz ve demo:

| Değişken | Ne işe yarar |
| --- | --- |
| `UI_LANG` | `en` ise arayüz varsayılan olarak İngilizce açılır |
| `DEMO_MODE` | `1` ise girişsiz, salt okunur demo. Yukarıdaki anahtarlardan, Google kimliğinden ya da veritabanı ayarlarından biri tanımlıysa sunucu demo modunda açılmaz |
