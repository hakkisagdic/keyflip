# Kanıt: testler ve denemeler (FAB-5260)

> İkinci tur (15 Ara): tam `npm test` sürücü tarafından heavy slot içinde bir kez koşuldu; sonuç `test-ozet.txt` ve `test-sonuc.tsv` dosyalarında (272 dosyanın 271'i geçti, kırmızı: `test/convbits.test.js`, tek başına 18/18 geçti). Aşağıdaki "Tam koşu yapılmadı" bölümü ilk turun durumudur.

## Tam koşu yapılmadı

- `~/.claude/scripts/machine-resources.sh check` → `Operation not permitted` (çıkış 126); `heavy_slot.sh` de sandbox dışında.
- `sysctl -n vm.loadavg`: `{ 51.19 49.76 52.31 }`, sonra `{ 56.85 63.64 58.95 }`; `hw.ncpu` 18.
- Ev kuralı: slot alınamazsa tam koşu başlatılmaz, hedefli testler koşulur, tam koşu borçlu yazılır. Tam koşu için: `sh notes/parite/kanit/kullanim_olc.sh tests <depo-dışı-klasör>`.

## Hedefli koşular (hepsi geçti)

Komut: `KEYFLIP_TEST_OFFLINE=1 node --import ./test/setup.js --test --test-concurrency=1 test/<dosya>`

| Dosya | Test | Geçen | Kalan | Süre (ms) |
| --- | --- | --- | --- | --- |
| mcp.test.js | 37 | 37 | 0 | 24107 |
| commands.test.js | 14 | 14 | 0 | 140 |
| cli.help.test.js | 4 | 4 | 0 | 5888 |
| auditview.test.js | 15 | 15 | 0 | 224 |
| runner-list-fast.test.js | 19 | 19 | 0 | 13648 |
| config.test.js | 34 | 34 | 0 | 4672 |
| ledger.test.js | 7 | 7 | 0 | 1072 |

Toplam 130 test, 0 kırmızı. origin/main ile karşılaştırma gerekmedi: kırmızı yok.

## Envanter

- CLI: `src/commands.js` kataloğu 132 komut. `src/cli.js` dispatch'inde 151 `case`; katalogda olmayan 20'si takma ad (`agy`, `codex`, `ctx`, `inst`, `clp`, `fan-out`, `groups`, `tiers`, `age`, `auditlog`, `checkpoints`, `command-code`, `conversations`, `launch-command`) ya da gizli giriş (`menu`, `__proxy-serve`, `-h`, `-v`, `--help`, `--version`).
- README'deki 116 farklı `keyflip <kelime>` eşleşmesinin 111'i komut ve hepsi dispatch'te var (5'i düzyazı: can, combines, saves, therefore, versions). README ve docs/ içindeki 312 farklı `keyflip <komut> <alt>` eşleşmesinin alt kelimesi kaynakta bir dizgi olarak var (alt komut için kaynakta `'<alt>'` aranıyor; kalan 42 eşleşme düzyazı ve bir sağlayıcı kimliği `zai`).
- MCP: geçici evde `tools/list` 237 araç döndü; kaynakta `name: 'keyflip_…'` ile tanımlı 237 adla birebir aynı.
- Testler sütunu: modülü içe aktaran, komutu ilk CLI argümanı olarak veren ya da adı modülle başlayan test dosyaları (geniş eşleme; dosya sayısı işlevin derinlemesine sınandığını göstermez). MCP için aracı adıyla anan dosyalar; "çağrıldı" yalnız koşulan dosyalarda `tools/call` ile çağrılan 26 araç.

## Geçici evde MCP denemeleri

Ortam: `HOME` ve `XDG_CONFIG_HOME` geçici klasör, `KEYFLIP_TEST_OFFLINE=1` (spawnguard Keychain, osascript, open ve gerçek `claude auth` çağrılarını reddeder). Her araç bir kez, `{}` ya da en küçük argümanla.

- Testi olmayan 32 salt okur araçtan 25'i çağrıldı. 20'si `ok`; 5'i zorunlu argüman verilmediği için hata döndü (`keyflip_cost_predict`, `keyflip_fleet_keys`, `keyflip_swarm_results`, `keyflip_team_members`, `keyflip_shell_init`). Hata `isError` olarak dönüyor, başarı gibi değil; ama metin `'undefined'` içeriyor, çünkü sunucu şemadaki `required` alanlarını denetlemiyor.
- Çağrılmayan 7 salt okur araç ağ, Keychain ya da kota ister: `keyflip_brain_propose`, `keyflip_codexbar`, `keyflip_fleet_discover`, `keyflip_kiro_apikey_test`, `keyflip_speedtest`, `keyflip_sync_test`, `keyflip_test_provider`.
- Yazan 12 araç onaysız çağrıldı: 11'i `confirmation required` ile reddetti; `keyflip_rules_emit` belgelendiği gibi yalnız önizleme döndü (`wrote: false`). Geçici evde yalnız `.config`, `.migrations.json` ve `logs` oluştu.
- Satır satır sonuçlar: `20261215-keyflip-parite-mcp.tsv`.

## launchd

`launchctl list` sandbox'ta keyflip için hiçbir satır döndürmedi (çıkış 0). Bu "kurulu değil" demek değil, okunamadı demek; işlerin durumu `kullanim_olc.sh` ya da `keyflip doctor` ile sandbox dışında görülmeli.
