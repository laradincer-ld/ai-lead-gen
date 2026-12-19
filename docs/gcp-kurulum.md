# Kendi GCP projende ve Gmail'inle kurulum

Bu rehber uygulamayı kişisel bir GCP projesinde Cloud Run + Cloud SQL (PostgreSQL) üzerinde çalıştırır ve kişisel Gmail hesabından gerçek mail gönderip yanıtları okumasını sağlar.

**Senin yapman gerekenler:** gcloud kurulumu ve girişi, proje ve faturalandırma, OAuth onay ekranı ve istemcisi. Bunlar hesap, ödeme ve onay adımları olduğu için senin tarafından yapılmalı. Geri kalan komutları birlikte çalıştırabiliriz.

Komutlardaki `PROJE_ID`, `BOLGE` ve şifre gibi değerleri kendi değerlerinle değiştir. Örneklerde bölge `europe-west1`.

---

## 1. Google Cloud CLI (gcloud)

1. https://cloud.google.com/sdk/docs/install adresindeki macOS adımlarıyla kur.
2. Terminalde giriş yap ve varsayılan ayarları seç:

```bash
gcloud init
```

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
gcloud sql databases create leadgen --instance=leadgen-db
gcloud sql users create leadgen --instance=leadgen-db --password='GUCLU_BIR_SIFRE'
```

Kurulum birkaç dakika sürer. Tabloları uygulama ilk açılışta kendisi oluşturur.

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

```bash
printf %s 'GUCLU_BIR_SIFRE'        | gcloud secrets create PGPASSWORD --data-file=-
printf %s 'GOOGLE_CLIENT_SECRET'   | gcloud secrets create GOOGLE_CLIENT_SECRET --data-file=-
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" | gcloud secrets create SESSION_SECRET --data-file=-
printf %s 'APOLLO_ANAHTARI'        | gcloud secrets create APOLLO_API_KEY --data-file=-
printf %s 'LUSHA_ANAHTARI'         | gcloud secrets create LUSHA_API_KEY --data-file=-
```

Cloud Run'ın varsayılan hizmet hesabına gizli değerleri okuma ve Cloud SQL'e bağlanma izni ver:

```bash
PROJE_NO=$(gcloud projects describe PROJE_ID --format='value(projectNumber)')
SA="${PROJE_NO}-compute@developer.gserviceaccount.com"
gcloud projects add-iam-policy-binding PROJE_ID --member="serviceAccount:${SA}" --role=roles/secretmanager.secretAccessor
gcloud projects add-iam-policy-binding PROJE_ID --member="serviceAccount:${SA}" --role=roles/cloudsql.client
```

## 6. Cloud Run'a yükleme

Proje klasöründe:

```bash
gcloud run deploy leadgen --source . --region europe-west1 --allow-unauthenticated --max-instances 1 \
  --add-cloudsql-instances PROJE_ID:europe-west1:leadgen-db \
  --set-env-vars "PGHOST=/cloudsql/PROJE_ID:europe-west1:leadgen-db,PGUSER=leadgen,PGDATABASE=leadgen,GOOGLE_CLIENT_ID=CLIENT_ID,ALLOWED_EMAILS=senin@gmail.com,DAILY_SEND_LIMIT=30,MAIL_REDIRECT_TO=test-adresin@ornek.com" \
  --set-secrets "PGPASSWORD=PGPASSWORD:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest,SESSION_SECRET=SESSION_SECRET:latest,APOLLO_API_KEY=APOLLO_API_KEY:latest,LUSHA_API_KEY=LUSHA_API_KEY:latest"
```

- `--allow-unauthenticated`: Sayfaya herkes ulaşabilir ama uygulama yalnızca `ALLOWED_EMAILS` listesindeki Google hesabına giriş izni verir.
- `MAIL_REDIRECT_TO`: İlk denemelerde açık bırak; tüm mailler alıcılar yerine bu adrese gider. Gerçek gönderime hazır olunca kaldır (8. adım).

Komut sonunda verilen `https://leadgen-...run.app` adresini al ve:

1. OAuth istemcisine `https://leadgen-...run.app/auth/callback` yönlendirme URI'sini ekle (4. adım).
2. Uygulamaya kendi adresini bildir:

```bash
gcloud run services update leadgen --region europe-west1 --update-env-vars APP_BASE_URL=https://leadgen-...run.app
```

## 7. İlk giriş ve Gmail bağlantısı

1. Cloud Run adresini aç, **Google ile giriş yap**.
2. Kenar çubuğunda **Gmail'i bağla** → izin ekranında iki Gmail iznini de onayla.
3. Bir maili onaylayıp gönder. Test modunda mail `MAIL_REDIRECT_TO` adresine gelir.
4. O adresten maile yanıt ver, sonra **Yanıt Yönetimi → Gmail'den yanıtları kontrol et**. Yanıt sınıflandırılıp temsilciye yönlendirilir ve Firma Geçmişi'ne yazılır.

`MAIL_REDIRECT_TO` olarak kendi Gmail adresini yazma: uygulama kendi adresinden gelen mesajları yanıt saymaz.

## 8. Gerçek gönderime geçiş

```bash
gcloud run services update leadgen --region europe-west1 --remove-env-vars MAIL_REDIRECT_TO
```

Kişisel Gmail ile soğuk mailde düşük hacimde kal (varsayılan sınır son 24 saatte 30 mail). Alıcılar spam işaretlerse ana adresinin itibarı etkilenir. Ölçek büyüyünce ayrı bir gönderim domainine geçilmeli.

## 9. (İsteğe bağlı) Yerel verileri taşıma

Yereldeki kampanyaları ve Firma Geçmişi'ni Cloud SQL'e taşımak için [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy) ile bağlanıp:

```bash
PGHOST=127.0.0.1 PGUSER=leadgen PGPASSWORD='GUCLU_BIR_SIFRE' PGDATABASE=leadgen npm run migrate:pg
```

Betik tekrar çalıştırılabilir; aynı olaylar iki kez yazılmaz. Gmail bağlantısı taşınmaz, Cloud Run'da yeniden bağlanır.

## 10. Takip mailleri ve arka planda yanıt okuma (Cloud Scheduler)

Takip mailleri ve yanıt okuma, uygulama kapalıyken de saatte bir çalışır:

```bash
bash scripts/gcp-scheduler.sh <gcloud-yapilandirmasi> <proje-id>
```

Betik rastgele bir `CRON_SECRET` üretip Secret Manager'a koyar, Cloud Run hizmetine bağlar ve saatte bir `POST /api/cron/tick` çağıran `leadgen-tick` görevini oluşturur. Gizli değer görevde `X-Cron-Secret` başlığı olarak durur. Kurulmazsa yanıtlar yalnızca uygulama açıkken okunur, takipler de ancak o zaman gider.

## Güncelleme

Kodda değişiklik yaptıktan sonra yeniden yüklemek için:

```bash
gcloud run deploy leadgen --source . --region europe-west1
```

Ortam değişkenleri ve gizli değerler önceki sürümden korunur.
