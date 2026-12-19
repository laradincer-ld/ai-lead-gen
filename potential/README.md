# Satın alma potansiyeli skoru

Mevcut müşterilerin sipariş geçmişinden öğrenip yeni bir işletmenin satın alma potansiyelini 0–100 arasında
skorlayan, uygulamadan bağımsız modül. Ağ, veritabanı ya da model çağrısı kullanmaz; girdisi iki düz listedir.
PoC'de (kurumsal müşteri bulma ajanı) skor ve geriye dönük test bu modülden gelir.

```bash
node scripts/potential-demo.js        # sentetik veriyle geriye dönük test ve örnek adaylar
node --test test/potential.test.js    # testler
```

## Dosyalar

- `model.js` — `fit({ businesses, orders, asOf })` modeli kurar; `score(işletme)` skor, beklenen aylık/yıllık hacim,
  müşteri olma oranı, olası ürün grupları, gerekçe ve güven düzeyi döner; `rank(liste)` sıralar.
- `backtest.js` — modeli geçmiş bir tarihe kadar olan veriyle kurar, o tarihte müşteri olmayanları skorlar ve
  sonradan gerçekten müşteri olanlarla karşılaştırır (isabet oranı, rastgeleye göre kat, yakalanan hacim).
- `discovery.js` — toplu aday keşfi: "il × tür" planını bir ya da birden çok kaynakta tarar, tekrarları birleştirir
  (alan adı ya da şirket ekleri atılmış ad + il), mevcut müşterileri ve bilinen adayları eler. Kaynak, `search`
  işlevi olan bir nesnedir; hangi dış kaynağın kullanılacağı lisans koşullarına bağlı olduğu için dışarıda tutuldu.
  Aday firma düzeyindedir: kişi ya da e-posta taşımaz.
- `pipeline.js` — adayları skorlar, segmente (tür + büyüklük dilimi) ve önceliğe (A ≥ 75, B 50–74, C) ayırır,
  uygulamadaki kuralla (`public/rules.js`) temsilciye atar ve CRM'e içe aktarılabilir CSV üretir.
- `metrics.js` — satış ekibinin kararlarından PoC ölçütlerini hesaplar: kabul oranı (genel, öncelik, temsilci, segment),
  çakışma oranı, aday başına süre; taban değerler verilirse karşılaştırma. Karar yokken oran üretmez.
- `synthetic.js` — tohumlu sentetik veri üreticisi. **Gerçek veri değildir**; oranlar ve tutarlar varsayımdır.

## Girdi

```js
businesses: [{ id, type, city, capacity /* yoksa null */, chain }]   // müşteri olan ve olmayan bütün işletmeler
orders:     [{ business_id, month: 'YYYY-AA', value, group }]
```

Müşteri olmayan işletmeler verilmezse müşteri olma oranı hesaplanamaz ve skor yalnızca hacme dayanır.

## Skor nasıl hesaplanır

1. **Hacim (ağırlık 0,6):** beklenen yıllık sipariş. Büyüklük biliniyorsa türün "kapasite birimi başına aylık
   sipariş" değeriyle, bilinmiyorsa aynı tür ve şehirdeki müşterilerin ortalamasıyla tahmin edilir; mevcut
   müşterilerin yıllık hacimleri içindeki yüzdelik sırası alınır.
2. **Uyum (ağırlık 0,4):** aynı tür ve şehirdeki bilinen işletmelerin ne kadarı müşteri; büyüklük dilimi ve zincir
   olup olmamasıyla düzeltilir.

Az örnekli gruplarda değerler genele doğru çekilir (`k`), böylece üç müşterili bir segment aşırı skor üretmez.
Ağırlıklar ve `k`, `fit` seçenekleridir; gerçek veriyle geriye dönük teste bakılarak ayarlanmalıdır.

## Sınırlar

- Sentetik verideki sonuçlar (ilk %10'luk dilimde rastgeleye göre yaklaşık 2,5–3,5 kat isabet) yöntemin gömülü
  örüntüyü bulduğunu gösterir; gerçek veride ne çıkacağını göstermez.
- Model yalnızca tür, şehir, büyüklük ve zincir bilgisini kullanır. Gerçek veride başka sinyaller (ilçe, sezon,
  işletmenin yaşı, mevcut tedarikçi) eklenebilir.
- Mevsimsellik hesaba katılmaz: aylık düzey, siparişi olan ayların ortalamasıdır.
- "Müşteri olma oranı" bilinen işletme listesine göre hesaplanır; liste eksik ya da taraflıysa oran da öyle olur.
