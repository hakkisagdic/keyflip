# Kanıt: okunamayan kayıt boş kayıt gibi raporlanıyor (FAB-5260)

Ortam: kit sandbox'ı, 15 Aralık 2026. Sandbox `~/.config/keyflip` klasörünü okutmuyor (`ls` → `Operation not permitted`). Komutlar worktree'deki kodla (`node bin/keyflip.js`, taban 41c7526) ve `KEYFLIP_TEST_OFFLINE=1` ile koşuldu; hepsi salt okur. Ev yolu `~` ile kısaltıldı; çıktılarda e-posta, anahtar ya da belirteç yok.

## CLI

| Komut | Çıktı | Çıkış kodu | Okunmayan kaynak |
| --- | --- | --- | --- |
| `keyflip ledger query --since 30d --json` | `{"schemaVersion":1,"events":[]}` | 0 | `~/.config/keyflip/ledger/*.jsonl` |
| `keyflip log --tail 5 --json` | `{"schemaVersion":1,"log":"~/.config/keyflip/logs/keyflip.log","entries":[]}` | 0 | `logs/keyflip.log` |
| `keyflip history --json` | `{"schemaVersion":1,"history":[]}` | 0 | durum deposunun git geçmişi |
| `keyflip run list` | `no jobs` (JSON: `"runner":{"alive":false,"checked":"pid",...}`) | 0 | `runner/jobs/`, runner pid dosyası |
| `keyflip state --json` | `"note":"no snapshot yet: the refresh daemon writes one every 15 minutes (keyflip refresh --daemon-start)"` | 0 | daemon anlık görüntüsü |
| `keyflip pools --json` | keysmith satırları: `used 0`, `"list value $0.00; requests through the gateway only"` | 0 | keysmith `usage.jsonl` |

Aynı çağrıda `pools`'un claude satırı okuma hatasını doğru söylüyor (`reader failed: EPERM: operation not permitted, scandir …`). Yani doğru davranış kodda zaten var; yalnız bu yollarda yok.

## MCP (aynı kod yolu, gerçek ev)

| Araç | Yanıt |
| --- | --- |
| `keyflip_ledger_query {"since":"30d"}` | `ok: { "events": [] }` |
| `keyflip_audit_log {"tail":5}` | `ok: { "entries": [] }` |
| `keyflip_state` | `ok:` hesaplar `null`, hata yok |
| `keyflip_run_list` | `ok: { "runner": { "alive": false, … } }` |
| `keyflip_history` | `ok: { "versioning": true, "history": [] }` |

Hiçbiri `isError` dönmüyor.

## Kod yerleri (neden)

- `src/ledger.js` `query()`: `fs.readdirSync(ledgerDir(ctx))` hatası `catch { files = []; }` ile yutuluyor; ENOENT ile EACCES/EPERM ayrılmıyor.
- `src/auditview.js` `readTailBytes()`: `openSync` hatasında `null`; dosya yok ile okunamıyor aynı.
- `src/vcs.js` `log()`: `isRepo` yanlış ya da `git` başarısızsa `[]`.
- `src/pools.js` `readJsonlSpend()`: `readdirSync` hatasında boş dizi; harcama toplamı 0 olur.
- `keyflip state` ve `run list`: anlık görüntü ve iş tablosu okunamadığında "henüz yok" metni.

## Neden önemli

Fabrikanın ajanları sandbox içinde koşuyor ve kota, iş ve olay bilgisini bu komutlardan ve MCP araçlarından alıyor (`keyflip_pools` kotanın resmi kaynağı). Okunamayan kayıt "olay yok", "iş yok", "harcama 0" diye döndüğü için ajan yanlış karar verir; keysmith harcama tavanında bu para kararıdır.

## Testler

`test/ledger.test.js` (7/7) ve `test/auditview.test.js` (15/15) geçiyor; ikisinde de okunamayan klasör ya da dosya durumu yok. `EACCES|EPERM|0o000` geçen test 13 dosyada var (kilit, txn, runner ayrılma vb.). Runner testlerindeki EPERM süreç yoklaması (`kill -0`) ve kilit içindir; iş tablosu, ledger, keyflip.log, durum deposu, anlık görüntü ve keysmith günlüğü okunamazken hiçbir test koşmuyor.
