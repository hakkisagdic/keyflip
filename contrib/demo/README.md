# Tanıtım betiği (uydurma hesaplarla)

`demo.js`, keyflip'in yalnız okuyan komutlarını uydurma hesaplar ve sohbetlerle sırayla koşar. Tanıtım kaydı için
yazıldı: gerçek bir hesap, gerçek kota ya da gerçek sohbet göstermez.

## Nasıl koşulur

Node 20 ya da üstü gerekir. Depo kökünden:

```bash
node contrib/demo/demo.js                # tüm adımlar, beklemeden
node contrib/demo/demo.js --pause 2500   # kayıt için her adımdan önce 2,5 saniye bekle
node contrib/demo/demo.js --keep         # bitince geçici klasörü silme, yolunu yaz
node contrib/demo/demo.js --help
```

`--bin <dosya>` başka bir keyflip'i (örneğin kurulu olanı) koşar; varsayılan bu deponun `bin/keyflip.js` dosyasıdır.

## Ne yazar

Betik `os.tmpdir()` altında `keyflip-demo-*` adlı bir klasör açar ve içine sahte bir ev klasörü kurar:

- Üç hesap: `is`, `kisisel`, `yedek` (adresler `@example.com`). Her biri geçici klasörde `keyflip add` ile kaydedilir.
  Giriş dosyasındaki belirteç açıkça sahte bir metindir (`demo-not-a-token`); hiçbir yerde oturum açmaz.
- Kota önbelleği (`.usage-cache.json`): bir hesabın 5 saatlik kotası dolu, biri boş, biri arada.
- İki iş kaydı (`runner/jobs/`): biri başarıyla, biri hatayla bitmiş.
- Üç kısa Claude Code sohbeti (`.claude/projects/`), biri faturayla ilgili.

Sonra şu komutları, her birinden önce tek satır açıklamayla koşar; çıktılar olduğu gibi görünür:

1. `keyflip list`
2. `keyflip list --usage`
3. `keyflip conv index --no-embed`
4. `keyflip conv list`
5. `keyflip conv search fatura`
6. `keyflip run list`

Bitince klasörü siler (`--keep` verilmediyse). Bir komut hata verirse betik durur, hangi adımda durduğunu yazar, 1 ile
çıkar ve klasörü yine siler.

## Gerçek hesapla koşulmaz

- keyflip'e verilen ortam yalnız `PATH` ile geçici klasörü gösteren değişkenlerdir (`HOME`, `USERPROFILE`,
  `XDG_CONFIG_HOME`, `KEYFLIP_CONFIG_DIR`, `APPDATA`, `TMPDIR`) ve çevrimdışı test anahtarlarıdır. Gerçek ev klasörü,
  gerçek ayar klasörü ve gerçek Claude klasörü hiç geçmez.
- Sahte `.credentials.json` olduğu için keyflip macOS'ta da dosya deposunu kullanır; Anahtar Zinciri'ne dokunulmaz.
  Masaüstü uygulaması yolu var olmayan bir uygulamayı gösterir, yani uygulamanın girişi de okunmaz.
- Hesap değiştirme gösterilmez, ağ isteği yapılmaz: kota önbellekten okunur.

Gerçek kotayla kayıt ayrı bir iştir ve sahibinin Mac'inde yapılır.
