# ADR-0001: keyflip'in Yerleşik Masaüstü Ajanı

Durum: Önerildi (29 Kasım 2026)

## Bağlam

Claude Desktop üzerinde hesap geçişi, uygulama açıkken yalnızca tüm oturumların tamamen boşta kalmasını beklediğinde çoğu zaman süresiz ertelenebilmekte ve çıkış onayı veya açılış sonrası hesap doğrulaması eksik kalabilmektedir. Masaüstü uygulamasını bir insanın el ile yeniden başlatmasını beklemeyen, adımlarını kalıcılaştıran ve bekleme süresini sınırlayan bir mekanizmaya gereksinim vardır.

## Karar

1. **Uygulama Dışı Günlüklü Orkestratör:** Masaüstü geçiş akışını yöneten bileşen Claude Desktop'ın dışında, keyflip'in arka plan servisi içinde çalışır. Dokuz adımlı durum makinesi (`prepare`, `notice`, `turn_edge`, `quit`, `swap`, `open`, `verify`, `resume`, `close`) her adımı `<configDir>/agent/desktop/<id>.json` dosyasına atomik olarak yazar; kesinti hâlinde sonraki tik kaldığı adımdan devam eder. Tur sınırı beklemesi `desktop.turnWaitSeconds` ile sınırlandırılır.
2. **Doğrulama ve Geri Alma:** Uygulama yalnızca kapalıyken oturum bilgisi değiştirilir. Açılış sonrası aktif kuruluş kimliği yerel yapılandırmadan okunarak hedef profille karşılaştırılır. Uyumsuzluk durumunda uygulama kapatılıp önceki oturum geri yüklenerek yeniden açılır ve kullanıcıya tek bildirim gönderilir; başarısız geri alma `stopped` durumuna geçerek `desktop.minSwitchIntervalHours` süresince aynı hedefe yeniden denemeyi engeller.
3. **İsteğe Bağlı UI Sürücüsü ve Ekran Okuma:** UI otomasyonu isteğe bağlı `agent-desktop` (Apache-2.0) ikilisi üzerinden yürütülür; ek npm bağımlılığı eklenmez ve `ui` veya `resume` kancaları sağlanmadığında ilgili adımlar `skipped` olarak işaretlenip akış sürer. Gerekli hâllerde ekrandan metin okuma için yerel işletim sistemi yetenekleri kullanılır.
4. **Dört Sınırlı Karar Noktası (`K1`–`K4`):** Karar noktaları (`K1` hesap seçimi, `K2` tur sınırı beklemesi, `K3` kota okuma anomalisi, `K4` tanınmayan pencere) her zaman deterministik kural tabanına sahiptir. `agent.decisionModel` tanımlandığında yerel geçit (`agent.endpoint`) üzerinden seçeneksel bir karar modeli çağrılabilir; varsayılan `agent.shadow=true` kipinde model yanıtı yalnızca kaydedilir, kararı kural verir. Model yanıt vermediğinde veya dosya bulunmadığında akış kural yanıtıyla devam eder.
5. **Kodda Zorlanan Kesin Sınırlar:** Parola/güvenli metin alanlarına, iki adımlı doğrulama ekranlarına ve hesap oluşturma düğmelerine hiçbir koşulda yazılmaz veya tıklanmaz; bu sınırlar kural ve kod katmanında zorlanır. Günlüklere ve bildirimlere parola, belirteç, çerez, e-posta, kullanıcı ev dizini yolu veya ham UI ağacı yazılmaz.
6. **Varsayılan Kapalı Geçiş:** Özellik `desktop.agent=false` varsayılanıyla dağıtılır; etkinleştirilmediğinde mevcut erteleme davranışı birebir korunur.

## Değerlendirilen Seçenekler

| Seçenek | Neden Seçilmedi |
|---|---|
| Süresiz "boşta bekle" kuralını korumak | Etkin oturumlar varken geçişleri uzun süre engelliyor ve çıkış sonrası doğrulama yapmıyor. |
| Tüm adımları serbest biçimli bir bilgisayar kullanım modeline bırakmak | Maliyetli ve deterministik adımlar için gereksiz risk taşıyor. |
| Akış yönetimini yalnızca haricî bir MCP istemcisine vermek | keyflip'in tek başına arka planda otonom çalışabilmesini zorlaştırıyor; haricî istemciler salt-okunur kalabilir. |

## Sonuçlar

- keyflip çekirdeğine yeni npm bağımlılığı eklemeden bir günlük deposu, dokuz adımlı durum makinesi ve `K1`–`K4` karar katmanı eklenir.
- `desktop.agent=false` ayarıyla eski davranışa anında geri dönülebilir.
