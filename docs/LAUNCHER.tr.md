# Başlatıcı Entegrasyonu (Alfred)

[English](./LAUNCHER.md) | **Türkçe**

`keyflip launcher alfred`, macOS üzerinde Alfred içinden hangi hesabın etkin olduğunu görmenizi, önbellekteki 5 saatlik/7 günlük kotaları incelemenizi, hesap değiştirmenizi veya sıradaki hesaba geçmenizi sağlar — arka planda çalışan hiçbir süreç olmadan.

- **Yalnızca komutla tetiklenir:** Arka plan servisi veya yardımcı süreç çalışmaz; Alfred iş akışını açtığınızda `keyflip` çağrılır.
- **Yalnızca yerinde geçiş:** `--run` ve `--next` her zaman `--only=cli` kullanır ve `--restart` bayrağını reddeder; böylece açık Claude Desktop veya tarayıcı pencereleri asla kapatılmaz.
- **Politika denetimli:** Geçişler standart `keyflip switch` / `keyflip next` yolundan geçer ve `keyflip policy` kurallarına uyar (bir kuralı bilinçli olarak aşmak için `--force` gerekir).
- **MCP güvenli:** Hesap listeleme salt okunurdur; başlatıcı işlemleri için durum değiştiren bir MCP aracı eklenmez.

---

## CLI Kullanımı

```bash
keyflip launcher alfred [--query <metin>]
keyflip launcher alfred --run <ad> [--force]
keyflip launcher alfred --next [--strategy best|next-available|soonest-reset] [--group <g>] [--force]
```

### Sorgu filtreleme davranışı

- **Boş sorgu (`keyflip launcher alfred`):** `{ "items": [...] }` içinde `hesap_sayısı + 2` öğe döndürür:
  1. `"Active: <hesap> · 5h N%"` (bilgi başlığı, `valid: false`, `arg` yok).
  2. Kayıtlı her hesap için bir öğe (`arg` = doğrulanmış hesap adı, `subtitle` = 5h/7d önbellek kotası).
  3. `"Rotate to next"` (`arg` = `"__next__"`, en az 2 kayıtlı hesap varsa seçilebilir).
- **Boş olmayan sorgu (`--query <metin>`):** Kayıtlı hesapları hesap adı veya e-posta içinde büyük/küçük harfe duyarsız alt dize eşleşmesiyle filtreler, ilk eşleşmenin hemen seçilebilmesi için seçilemeyen Active başlığını gizler ve `"Rotate to next"` öğesini yalnızca en az 2 hesap varken ve sorgu `"rotate to next"` ile eşleştiğinde ekler. Hiçbir şey eşleşmezse `{ "items": [] }` döner.

---

## Alfred İş Akışı Kurulumu

1. **Alfred Preferences → Workflows** bölümünü açın ve yeni bir **Blank Workflow** oluşturun.
2. Bir **Script Filter** girişi ekleyin:
   - **Keyword:** örneğin `kf` (**Argument Optional** seçin).
   - **Alfred filters results** seçeneğinin işaretini kaldırın (`keyflip` `--query` ile kendisi filtreler).
   - **Language:** `/bin/zsh` (veya `/bin/bash`), girdi biçimi **with input as `{query}`**.
   - **Script:**
     ```bash
     keyflip launcher alfred --query "{query}"
     ```
     *(Alfred'in `PATH` değişkeni Node/npm bin dizinini içermiyorsa `keyflip` için tam yolu yazın.)*
3. Script Filter çıkışını bir **Run Script** eylemine bağlayın:
   - **Language:** `/bin/zsh` (veya `/bin/bash`), girdi biçimi **with input as `{query}`**.
   - **Script:**
     ```bash
     keyflip launcher alfred --run "{query}"
     ```
   - Bir hesap seçildiğinde hesap adı (`arg`) `--run` parametresine iletilir. **Rotate to next** seçildiğinde `__next__` iletilir ve `--run` bunu otomatik olarak `--next` rotasyonuna yönlendirir.
4. *(İsteğe bağlı)* Geçişi onaylamak için Run Script sonrasına bir **Post Notification** çıktısı ekleyin.

---

## Güvenlik

- **`arg` olarak hesap adı:** `arg` ve `uid` her zaman doğrulanmış hesap adını (`^[A-Za-z0-9][A-Za-z0-9._-]*$` veya rotasyon için `__next__`) kullanır — asla e-posta adresini veya ham görünen metni kullanmaz.
- **Enjeksiyon koruması:** Kontrol karakterleri ve yeni satırlar başlık/alt başlıklardan temizlenir; geçersiz profil adları `arg` olmadan `valid: false` olarak işaretlenir ve `--run` tarafından reddedilir.

---

## Raycast

`renderRaycast` / `keyflip launcher raycast` bu modülün kapsamı dışındadır: Raycast, Script Filter JSON akışı yerine ayrı bir TypeScript/React eklentisi gerektirir.
