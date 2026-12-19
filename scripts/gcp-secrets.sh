#!/usr/bin/env bash
# Cloud Run için gizli değerleri Secret Manager'a koyar ve Cloud Run hizmet hesabına okuma ile
# Cloud SQL bağlantı izni verir. Anahtarlar .env'den okunur, ekrana yazdırılmaz.
# PGPASSWORD ve SESSION_SECRET burada rastgele üretilir. Var olan bir gizli değere yeni sürüm eklenmez.
#   Kullanım: bash scripts/gcp-secrets.sh <gcloud-yapilandirmasi> <proje-id>
set -euo pipefail
CONF="${1:-ai-lead-gen}"
PROJECT="${2:-${GOOGLE_CLOUD_PROJECT:?Proje kimliği gerekli: ikinci argüman ya da GOOGLE_CLOUD_PROJECT}}"
G=(gcloud --configuration="$CONF" --project="$PROJECT")
cd "$(dirname "$0")/.."

val() { grep -E "^$1=" .env | head -1 | cut -d= -f2- || true; }
rand() { node -e "process.stdout.write(require('crypto').randomBytes($1).toString('$2'))"; }

create() {
  local name="$1" value="$2"
  if [ -z "$value" ]; then echo "  $name: .env'de boş, atlandı"; return; fi
  if "${G[@]}" secrets describe "$name" >/dev/null 2>&1; then echo "  $name: zaten var, dokunulmadı"; return; fi
  printf %s "$value" | "${G[@]}" secrets create "$name" --data-file=- --replication-policy=automatic >/dev/null
  echo "  $name: oluşturuldu"
}

echo "Gizli değerler ($PROJECT):"
create PGPASSWORD "$(rand 24 base64url)"
create SESSION_SECRET "$(rand 32 hex)"
create GOOGLE_CLIENT_SECRET "$(val GOOGLE_CLIENT_SECRET)"
create ANTHROPIC_API_KEY "$(val ANTHROPIC_API_KEY)"
create APOLLO_API_KEY "$(val APOLLO_API_KEY)"
create LUSHA_API_KEY "$(val LUSHA_API_KEY)"
create HUNTER_API_KEY "$(val HUNTER_API_KEY)"
create HUBSPOT_ACCESS_TOKEN "$(val HUBSPOT_ACCESS_TOKEN)"

# Veritabanı ve kullanıcı (Cloud SQL örneği hazır olmalı). Şifre Secret Manager'daki PGPASSWORD'dür.
INSTANCE="${INSTANCE:-leadgen-db}"
echo "Cloud SQL ($INSTANCE):"
"${G[@]}" sql databases describe leadgen --instance="$INSTANCE" >/dev/null 2>&1 \
  && echo "  leadgen veritabanı: zaten var" \
  || { "${G[@]}" sql databases create leadgen --instance="$INSTANCE" >/dev/null; echo "  leadgen veritabanı: oluşturuldu"; }
PW=$("${G[@]}" secrets versions access latest --secret=PGPASSWORD)
if "${G[@]}" sql users list --instance="$INSTANCE" --format='value(name)' | grep -qx leadgen; then
  "${G[@]}" sql users set-password leadgen --instance="$INSTANCE" --password="$PW" >/dev/null; echo "  leadgen kullanıcısı: şifre güncellendi"
else
  "${G[@]}" sql users create leadgen --instance="$INSTANCE" --password="$PW" >/dev/null; echo "  leadgen kullanıcısı: oluşturuldu"
fi
unset PW

PN=$("${G[@]}" projects describe "$PROJECT" --format='value(projectNumber)')
SA="${PN}-compute@developer.gserviceaccount.com"
echo "Hizmet hesabı izinleri ($SA):"
for role in roles/secretmanager.secretAccessor roles/cloudsql.client; do
  "${G[@]}" projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
  echo "  $role: verildi"
done
echo "Tamam."
