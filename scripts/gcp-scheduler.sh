#!/usr/bin/env bash
# Takip mailleri ve arka planda yanıt okuma için Cloud Scheduler görevini kurar:
#  1. Rastgele bir CRON_SECRET üretip Secret Manager'a koyar (varsa dokunmaz).
#  2. Cloud Run hizmetine CRON_SECRET'ı ortam değişkeni olarak bağlar.
#  3. Saatte bir POST /api/cron/tick çağıran Scheduler görevini oluşturur ya da günceller.
# Gizli değer ekrana yazdırılmaz. Görev ayarında X-Cron-Secret başlığı olarak durduğu için
# projede Scheduler görevlerini görebilen herkes görebilir; projeye yalnızca siz erişiyorsanız sorun değil.
#   Kullanım: bash scripts/gcp-scheduler.sh <gcloud-yapilandirmasi> <proje-id>
set -euo pipefail
CONF="${1:-ai-lead-gen}"
PROJECT="${2:-${GOOGLE_CLOUD_PROJECT:?Proje kimliği gerekli: ikinci argüman ya da GOOGLE_CLOUD_PROJECT}}"
REGION="${REGION:-europe-west1}"
SERVICE="${SERVICE:-leadgen}"
G=(gcloud --configuration="$CONF" --project="$PROJECT")

echo "Cloud Scheduler API açılıyor…"
"${G[@]}" services enable cloudscheduler.googleapis.com >/dev/null

if "${G[@]}" secrets describe CRON_SECRET >/dev/null 2>&1; then
  echo "CRON_SECRET: zaten var, dokunulmadı"
else
  node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" \
    | "${G[@]}" secrets create CRON_SECRET --data-file=- --replication-policy=automatic >/dev/null
  echo "CRON_SECRET: oluşturuldu"
fi

echo "Cloud Run hizmetine bağlanıyor ($SERVICE)…"
"${G[@]}" run services update "$SERVICE" --region="$REGION" --update-secrets=CRON_SECRET=CRON_SECRET:latest --quiet >/dev/null
URL=$("${G[@]}" run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')

SECRET=$("${G[@]}" secrets versions access latest --secret=CRON_SECRET)
ARGS=(--location="$REGION" --schedule="0 * * * *" --time-zone="Europe/Istanbul"
  --uri="$URL/api/cron/tick" --http-method=POST --attempt-deadline=300s)
if "${G[@]}" scheduler jobs describe leadgen-tick --location="$REGION" >/dev/null 2>&1; then
  "${G[@]}" scheduler jobs update http leadgen-tick "${ARGS[@]}" --update-headers="X-Cron-Secret=$SECRET" >/dev/null
  echo "Scheduler görevi güncellendi: leadgen-tick (saatte bir)"
else
  "${G[@]}" scheduler jobs create http leadgen-tick "${ARGS[@]}" --headers="X-Cron-Secret=$SECRET" >/dev/null
  echo "Scheduler görevi oluşturuldu: leadgen-tick (saatte bir)"
fi
unset SECRET

echo "İlk çalıştırma deneniyor…"
"${G[@]}" scheduler jobs run leadgen-tick --location="$REGION" >/dev/null
echo "Tamam. Sonucu Cloud Run günlüklerinde 'POST /api/cron/tick' satırında görebilirsiniz."
