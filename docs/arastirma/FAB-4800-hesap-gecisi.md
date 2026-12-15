# FAB-4800 Araştırma: Claude Desktop ve Claude Code'da Çalışan Oturumları Bozmadan Çoklu Hesap Geçişi

**Tarih:** 2026-12-16  
**Kapsam:** Yalnız araştırma; gerçek hesapta giriş, hesap geçişi, `keyflip` veya `claude` çalıştırması yapılmamıştır.  
**İncelenen depo:** `keyflip` (`docs/` ve `src/` salt-okunur incelenmiştir).

---

## 1. Kısa Yanıt

- Claude Code CLI'da birden fazla hesabı çakışmadan paralel tutmanın belgelenmiş tek yolu her hesap için ayrı `CLAUDE_CONFIG_DIR` klasörü kullanmaktır; canlı bir oturumun altında kimlik bilgisi değiştirmek belgelenmemiştir — **belgeli (documented)**.
- Claude Desktop yerel olarak tek aktif oturum taşır; aynı e-posta altındaki organizasyonlar uygulama içinden değiştirilebilir, ancak farklı e-postalar arasında oturum kesmeden geçişin belgelenmiş bir yolu yoktur — **belgeli (documented)**.
- Kesilen bir CLI oturumu `--continue`, `--resume <id|ad>` veya `--fork-session` ile diskteki JSONL transkriptten sürdürülür; ancak transkriptler `CLAUDE_CONFIG_DIR/projects/` altında izole olduğundan başka hesapta sürdürme ve düşünen-blok (thinking) imza uyumluluğu resmi belgelerde yoktur — **yalnız topluluk (community only)**.
- Remote Control yalnızca canlı yerel süreçte ve aynı `claude.ai` hesabında çalışır; Desktop zamanlanmış görevleri ise uygulama açıkken çalışır ve hesap geçişinde veya yeniden başlatmada davranışları belgelenmemiştir — **belgeli (documented) / bilinmiyor (unknown)**.
- Anthropic Kullanım Koşulları hesap paylaşımını yasaklar ve OAuth'u yerel Anthropic uygulamalarının olağan kullanımıyla sınırlar; hız sınırlarını aşmak için otomatik çoklu hesap döndürme yaptırım riski taşır — **belgeli (documented) / yalnız topluluk (community only)**.

## 2. Belgeler Hesaplar ve Oturum Deposu Hakkında Ne Diyor?

### 2.1. Claude Code CLI: Yapılandırma Klasörü ve `CLAUDE_CONFIG_DIR`

Claude Code varsayılan olarak kullanıcı ayarlarını, oturum geçmişini (`projects/`), eklentileri ve kimlik doğrulama durumunu `~/.claude` (Windows'ta `%USERPROFILE%\.claude`) altında saklar. Birden fazla hesabı (örneğin kişisel ve iş hesaplarını) aynı anda oturumu açık biçimde yönetmenin belgelenmiş yolu, her profil için `CLAUDE_CONFIG_DIR` ortam değişkenini farklı bir klasöre yönlendirmektir.  
*Kaynak: Authentication (`https://code.claude.com/docs/en/authentication`, Okuma tarihi: 2026-12-16); Settings (`https://code.claude.com/docs/en/settings`, Okuma tarihi: 2026-12-16).*

- **İzolasyon sınırları:** `CLAUDE_CONFIG_DIR` kullanıcı düzeyindeki ayarları, eklentileri, oturum geçmişini ve kimlik bilgisini izole eder; ancak proje deposu içindeki yerel ayarları (`.claude/settings.local.json`) geçersiz kılmaz ve proje/yerel ayar dosyalarının içinden değiştirilemez — dışarıdan ortam değişkeni olarak verilmelidir.  
  *Kaynak: Settings (`https://code.claude.com/docs/en/settings`, Okuma tarihi: 2026-12-16).*
- **Kimlik bilgisi deposu (platforma göre):**
  - Linux ve Windows'ta kimlik bilgileri ilgili yapılandırma klasörünün içinde `.credentials.json` (`$CLAUDE_CONFIG_DIR/.credentials.json`) dosyasında tutulur.  
    *Kaynak: Authentication (`https://code.claude.com/docs/en/authentication`, Okuma tarihi: 2026-12-16).*
  - macOS'ta abonelik kimlik bilgileri sistem Keychain'inde tutulur ve `CLAUDE_CONFIG_DIR` kullanıldığında Keychain öğesi yapılandırma klasörüne göre ayrıştırılır. Varsayılan öğe adı `Claude Code-credentials` iken özel `CLAUDE_CONFIG_DIR` yolları için yolun SHA-256 özetinin ilk 8 onaltılık karakteriyle (`Claude Code-credentials-<8-hex>`) adlandırma yapılması konusunda **birincil kaynak bulunamadı (no primary source found)**; bu ayrıntı topluluk incelemelerinden ve `keyflip` kodundan doğrulanmıştır.  
    *Kaynak: Authentication (`https://code.claude.com/docs/en/authentication`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): `github.com/anthropics/claude-code` tartışmaları (Okuma tarihi: 2026-12-16); repo: `src/login.js` (`isoKeychainService`), `src/stores/keychain.js`.*
- **Ortam değişkeni önceliği ve çakışmalar:** Kabuk ortamında tanımlı `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` veya `CLAUDE_CODE_OAUTH_TOKEN` değişkenleri, `CLAUDE_CONFIG_DIR` ne olursa olsun abonelik OAuth girişini ezer. Etkin kimliği ve oturum açma yöntemini doğrulamak için oturum içinde `/status` veya CLI'da `claude auth status` kullanılır.  
  *Kaynak: Authentication (`https://code.claude.com/docs/en/authentication`, Okuma tarihi: 2026-12-16); repo: `src/session.js` (`AUTH_OVERRIDE_ENV_VARS`).*
- **Yerleşik hesap değiştirme komutu yokluğu:** CLI içinde `/login`, `/logout`, `claude auth login`, `claude auth logout` ve `claude auth status` belgelenmiştir; ancak `gh auth switch` benzeri yerleşik bir `--profile` veya hesap değiştirme komutu için **birincil kaynak bulunamadı (no primary source found)**.  
  *İkinci kaynak (topluluk): `github.com/anthropics/claude-code` özellik istekleri (Okuma tarihi: 2026-12-16).*

### 2.2. Claude Desktop: Uygulama Oturumu, Organizasyon Geçişi ve CLI ile Ayrım

- **Tek aktif oturum ve veri klasörü:** Claude Desktop yerel olarak aynı anda tek bir aktif oturumu destekler ve verilerini tek bir Electron kullanıcı veri klasöründe tutar (macOS'ta `~/Library/Application Support/Claude`, Windows'ta `%APPDATA%\Claude`).  
  *Kaynak: Claude Support (`https://support.claude.com/`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): masaüstü profil dokümantasyonları (Okuma tarihi: 2026-12-16).*
- **İç dosya biçimi:** Desktop'ın oturumu `Cookies` SQLite veritabanındaki `sessionKey` çerezi ve `config.json` içindeki macOS Keychain (`Claude Safe Storage`) ile şifrelenmiş `oauth:tokenCache` / `oauth:tokenCacheV2` alanları üzerinden tutması konusunda **birincil kaynak bulunamadı (no primary source found)**; bu davranış `keyflip` kod tabanından bilinmektedir.  
  *Kaynak: `src/appauth.js` (salt-okunur repo incelemesi).*
- **Aynı e-posta ile organizasyon geçişi:** Kişisel hesap ile Team veya Enterprise organizasyonu aynı e-posta adresine bağlıysa, kullanıcı sol alt köşedeki profil/baş harf menüsünden çıkış yapmadan organizasyonlar arasında geçiş yapabilir.  
  *Kaynak: Claude Support (`https://support.claude.com/`, Okuma tarihi: 2026-12-16).*
- **Farklı e-postalar arasında geçiş:** Farklı e-posta adreslerine sahip hesaplar için masaüstü uygulamasında yerleşik çoklu hesap seçicisi yoktur; belgelenmiş yol çıkış yapıp diğer hesapla yeniden giriş yapmak veya web arayüzünde (`claude.ai`) ayrı tarayıcı profilleri kullanmaktır. Electron `--user-data-dir` bayrağı veya uygulama klonuyla ikinci pencere açmak Anthropic tarafından belgelenmemiştir (**birincil kaynak bulunamadı / no primary source found**).  
  *Kaynak: Claude Support (`https://support.claude.com/`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): `--user-data-dir` tarifleri (Okuma tarihi: 2026-12-16); repo: `src/handover.js`.*
- **Desktop ve CLI kimlik/oturum ayrımı:**
  - CLI ve Desktop ayrı kimlik doğrulama depoları kullanır; Desktop uygulamasının **Code** sekmesinde başlatılan oturumlar CLI'da aktif olan hesaptan bağımsız olarak Desktop'ın oturum açtığı hesaba faturalandırılır.  
    *Kaynak: Desktop application (`https://code.claude.com/docs/en/desktop`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): `github.com/anthropics/claude-code` (Okuma tarihi: 2026-12-16); repo: `docs/DESKTOP-SWITCH.md`, `src/appauth.js`.*
  - Buna karşın yerel Disk yerleşiminde Desktop Code sekmesi oturumlarının çalışma zamanı işaretçilerini `~/.claude/sessions/<pid>.json` (`entrypoint: "claude-desktop"`) dosyasına, transkript referanslarını `~/.claude/projects/` altına ve hesap/organizasyon bazlı "Recents" indekslerini `<appData>/claude-code-sessions/<accountUuid>/<orgUuid>/local_*.json` yoluna yazması konusunda **birincil kaynak bulunamadı (no primary source found)**; bu ayrıntılar yalnızca `keyflip` kaynak kodundan tespit edilmiştir.  
    *Kaynak: `src/appsessions.js`, `src/desktoprestart.js`, `src/desktopresume.js` (salt-okunur repo incelemesi).*

---

## 3. Hesap Geçişi Sonrasında Bir Oturum Nasıl Devam Eder?

### 3.1. `--continue`, `--resume`, `--session-id`, `--fork-session` ve Transkriptler

Claude Code konuşmaları yerel diskte `$CLAUDE_CONFIG_DIR/projects/<kodlanmis-dizin>/<session-id>.jsonl` yolunda eklemeli (append-only) JSONL dosyaları olarak saklar (varsayılan saklama süresi `cleanupPeriodDays`, tipik olarak 30 gün).  
*Kaynak: Common workflows (`https://code.claude.com/docs/en/common-workflows`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): JSONL satır şeması ayrıntıları (Okuma tarihi: 2026-12-16).*

- `--continue` (`-c`): Geçerli çalışma dizinindeki en son oturumu doğrudan yeniden açar.  
- `--resume` (`-r`): Geçmiş oturum seçicisini açar veya `--resume <session-id>` / `--resume <ad>` ile doğrudan belirli bir oturumu sürdürür (etkin oturum içinde `/resume` ve adlandırma için `/rename`).  
- `--session-id <uuid>`: Yeni oturuma önceden bilinen bir UUID atar; betiklerde sonraki çağrılarla zincirlemek için kullanılır.  
- `--fork-session` (veya oturum içinde `/branch`): Orijinal transkripti değiştirmeden seçilen oturumdan yeni bir oturum kimliğiyle dal çıkarır.  
  *Kaynak: CLI reference (`https://code.claude.com/docs/en/cli-reference`, Okuma tarihi: 2026-12-16); Common workflows (`https://code.claude.com/docs/en/common-workflows`, Okuma tarihi: 2026-12-16).*

**Tek yazıcı kuralı (one writer per transcript) ve paralel izolasyon:** Claude Code belgeleri paralel çalışan oturumların aynı çalışma dizininde çarpışmaması için `--worktree` (Git worktree) ve geçmişi ayırmak için `--fork-session` önerir. İki bağımsız CLI sürecinin aynı transkript dosyasına veya aynı dizine eşzamanlı yazmasını engelleyen yerleşik bir dosya kilidi bulunmaması konusunda **birincil kaynak bulunamadı (no primary source found)**; bu sınır topluluk raporlarında belgelenmiştir.  
*Kaynak: Common workflows (`https://code.claude.com/docs/en/common-workflows`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): eşzamanlı yazıcı çakışmaları (Okuma tarihi: 2026-12-16).*

**Bu mekanizmaların yapamadıkları:**
1. *Canlı süreci devralamaz:* `--resume` ve `--continue` diskteki durmuş bir oturumu yeniden başlatır; çalışan bir sürecin altındaki kimlik bilgisini veya aktif API bağlantısını sıcak biçimde başka hesaba geçirmez.
2. *Farklı `CLAUDE_CONFIG_DIR` arasında doğrudan görünmez:* Hesap A ve Hesap B ayrı `CLAUDE_CONFIG_DIR` kullanıyorsa `projects/` klasörleri ayrıdır; Hesap B'deki `claude --resume` Hesap A'nın oturumlarını listelemez (toplulukta `projects/` sembolik bağlama veya doğrudan `.jsonl` dosya yolu verme işaround'u kullanılsa da resmi çoklu hesap akışı değildir).  
   *İkinci kaynak (topluluk): `dev.to` / `github.com/anthropics/claude-code` paylaşımları (Okuma tarihi: 2026-12-16); doğrudan dosya yoluyla `--resume` desteği için kısmi belge: CLI reference (`https://code.claude.com/docs/en/cli-reference`).*
3. *Düşünen blok (thinking) imza uyumsuzluğu riski:* Genişletilmiş/uyarlanabilir düşünme (extended/adaptive thinking) içeren bir oturum başka bir hesap/kimlik bağlamında `--resume` ile açıldığında, sunucu taraflı şifreli düşünme bloğu imzasının doğrulanamaması nedeniyle `400 invalid_request_error` (`Invalid signature in thinking block`) döngüsüne girilebildiği bildirilmiştir; bu konuda **birincil kaynak bulunamadı (no primary source found)**.  
   *İkinci kaynak (topluluk): `github.com/anthropics/claude-code` hata kayıtları (Okuma tarihi: 2026-12-16).*

### 3.2. Remote Control

Remote Control (`/remote-control` veya `/rc`, ya da `claude remote-control`), yerel bilgisayarda çalışan canlı bir Claude Code oturumunu `claude.ai/code` veya mobil uygulamaya giden (outbound) şifreli bir pencere olarak bağlar; kod ve MCP sunucuları yerel makinede kalır.  
*Kaynak: Remote Control (`https://code.claude.com/docs/en/remote-control`, Okuma tarihi: 2026-12-16).*

- `"One remote session per interactive process: outside of server mode, each Claude Code instance supports one remote session at a time."`  
  *Kaynak: Remote Control (`https://code.claude.com/docs/en/remote-control`, Okuma tarihi: 2026-12-16).*
- `"Sign in with the same claude.ai account you use for Claude Code, and the same organization if you belong to one."`  
  *Kaynak: Remote Control (`https://code.claude.com/docs/en/remote-control`, Okuma tarihi: 2026-12-16).*
- `"Server mode: Claude Code gives up after roughly 10 minutes and the claude remote-control process exits."` (uzun ağ kesintilerinde).  
  *Kaynak: Remote Control (`https://code.claude.com/docs/en/remote-control`, Okuma tarihi: 2026-12-16).*

**Yapamadıkları:** Yalnızca Pro, Max, Team veya Enterprise aboneliklerinde çalışır; `ANTHROPIC_API_KEY`, özel auth token veya Bedrock/Vertex ile çalışmaz. Her iki uçta da **birebir aynı `claude.ai` hesabı ve organizasyonu** zorunludur; Hesap A'daki yerel oturumu Hesap B'nin telefon/web oturumuna köprüleyemez. Bilgisayar uykuya geçtiğinde veya geçiş sırasında yerel süreç/Desktop kapatıldığında uzaktan oturum düşer; kapanmış bir oturum Remote Control ile canlandırılamaz, yerelden `--resume` gerektirir (ağ dönüşünde sunucu modundaki oturumların ~4 saat içinde yeniden bağlanabildiği belirtilse de hesap değişimi desteklenmez).  
*Kaynak: Remote Control (`https://code.claude.com/docs/en/remote-control`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): zaman aşımı ve 4 saat geri getirme ayrıntıları (Okuma tarihi: 2026-12-16).*

### 3.3. Kendi Kendine Devam Eden Oturumlar (Hooks, `/loop` ve Headless `-p`)

- **`SessionStart` ve `Stop` hook'ları:** `SessionStart` yeni veya `--resume` edilen bir oturum açıldığında otomatik bağlam enjekte eder. `Stop` hook'u Claude bir turu bitirdiğinde çıktıyı denetleyip oturumun çalışmaya devam etmesini sağlayabilir (sonsuz döngüyü önlemek için `stop_hook_active` bayrağı denetlenir).  
  *Kaynak: Hooks (`https://code.claude.com/docs/en/hooks`, Okuma tarihi: 2026-12-16).*
- **Oturum içi `/loop` ve cron araçları:** Açık bir CLI oturumu içinde belirli aralıklarla istemi yineler; son değişiklikle 30 gün (önceden 7 gün) sonunda otomatik sona erer ve oturum devam ettirilirse sürer.  
  *Kaynak: Scheduled tasks (`https://code.claude.com/docs/en/scheduled-tasks`, Okuma tarihi: 2026-12-16).*

**Yapamadıkları:** Hook'lar ve `/loop` tek bir çalışan süreç ve hesap kimliği içinde yaşar; kota dolduğunda hesabı değiştiremez, Desktop yeniden başlatmasını atlatamaz ve başka bir hesaba oturum devredemez. Headless `claude -p --resume <id>` ise diskteki transkriptten yeni bir süreç başlatır; yine tek-yazıcı ve `CLAUDE_CONFIG_DIR` izolasyonu kurallarına tabidir.

### 3.4. Zamanlanmış Görevler (Desktop ve Bulut)

- **Desktop Scheduled Tasks:** Claude Desktop açık ve bilgisayar uyanıkken yerel dosya sistemi, kaydedilmemiş değişiklikler ve yerel MCP'ler üzerinde yinelenen görevler çalıştırır; belgelenmiş bir süre sonu yoktur, kullanıcı duraklatana/silene kadar sürer. Bilgisayar uyurken veya uygulama kapalıyken kaçırılan zamanlamalar için uygulama tekrar açıldığında **son 7 gün içindeki en güncel tek kaçırılan çalışma** telafi edilir.  
  *Kaynak: Scheduled Tasks in Claude Code Desktop (`https://code.claude.com/docs/en/desktop-scheduled-tasks`, Okuma tarihi: 2026-12-16); 7 günlük telafi ayrıntısı: İkinci kaynak (topluluk) (Okuma tarihi: 2026-12-16).*
- **Cloud Scheduled Tasks (eski adıyla routines):** `claude.ai/code/routines` veya `/schedule` üzerinden Anthropic bulutunda zamanlama, API veya GitHub olaylarına bağlı olarak bilgisayar kapalıyken bile çalışır.  
  *Kaynak: Scheduled tasks (`https://code.claude.com/docs/en/scheduled-tasks`, Okuma tarihi: 2026-12-16).*

**Yapamadıkları:** Desktop zamanlanmış görevleri ana Claude Desktop uygulaması kapandığında (örneğin hesap geçişi yeniden başlatmasında veya ikinci pencere sonrası ana pencere kapatıldığında) ateşlenmez. Desktop giriş dosyaları Hesap A'dan Hesap B'ye değiştirildiğinde Hesap A'da kurulmuş bir Desktop zamanlanmış görevinin Hesap B altında otomatik tetiklenip tetiklenmeyeceği konusunda **birincil kaynak bulunamadı (no primary source found)**. Bulut görevleri ise tamamen tanımlandıkları bulut hesabına bağlıdır.

---

## 4. Nelerden Kaçınılmalı?

### 4.1. Kullanım Koşulları ve Hukuki Sınırlar

- **Hesap ve kimlik bilgisi paylaşım yasağı (Consumer Terms of Service, Bölüm 2):**  
  `"You may not share your Account login information, Anthropic API key, or Account credentials with anyone else. You also may not make your Account available to anyone else."`  
  *Kaynak: Consumer Terms of Service (`https://www.anthropic.com/legal/consumer-terms`, Okuma tarihi: 2026-12-16).*
- **OAuth belirteçlerinin kapsamı ve istemci değiştirme yasağı (Legal and Compliance):**  
  `"OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."`  
  Ayrıca Claude Code ikilisini değiştirmek veya yerleşik kimlik doğrulama mekanizmalarını devre dışı bırakmak yasaktır; üçüncü taraf ürünlerin veya özel ajan çerçevelerinin tüketici OAuth girişini sunması ya da yönlendirmesi yasaktır (bunun yerine Claude API anahtarları kullanılmalıdır).  
  *Kaynak: Legal and compliance (`https://code.claude.com/docs/en/legal-and-compliance`, Okuma tarihi: 2026-12-16).*
- **Otomatik / insan-dışı erişim kısıtı (Consumer Terms of Service, Bölüm 3):**  
  İzin verilen geliştirici API yolları dışında hizmetlere `"through automated or non-human means, whether through a bot, script, or otherwise"` biçiminde erişim kısıtlanır.  
  *Kaynak: Consumer Terms of Service (`https://www.anthropic.com/legal/consumer-terms`, Okuma tarihi: 2026-12-16; not: tam hukuki metnin tüm alt bentleri arama indeksinden kısmi doğrulandığı için tam cümle bağlamı için birincil belgenin doğrudan okunması önerilir).*
- **Çoklu hesapla hız sınırını aşma (rate-limit circumvention):** Consumer Terms içinde doğrudan "multiple accounts / circumvent rate limits" ifadesinin birebir alıntısı arama indeksinde doğrulanamadığı için bu birebir ifade açısından **birincil kaynak bulunamadı (no primary source found)**. Ancak Anthropic Usage Policy (`https://www.anthropic.com/legal/aup`, Okuma tarihi: 2026-12-16) çoklu hesaplar üzerinden koordineli/yapay etkinlik ve koruma mekanizmalarını atlatmayı yasaklar; **ikinci kaynak (topluluk)** raporları da 5 saatlik veya haftalık kotaları aşmak amacıyla birden fazla tüketici (Pro/Max) hesabını sistematik biçimde döndürmenin, aynı ödeme yöntemini veya aynı IP'den otomatik rotasyonu kullanmanın hesap askıya alma/kapatma riskini doğurduğunu belirtmektedir. Yüksek hacimli otomatik iş yükleri için belgelenmiş resmi yol **Claude API** (Commercial Terms) veya **Team/Enterprise** planlarıdır.  
  *Kaynak: Usage Policy (`https://www.anthropic.com/legal/aup`, Okuma tarihi: 2026-12-16); Legal and compliance (`https://code.claude.com/docs/en/legal-and-compliance`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk): `usagebar.com`, Reddit/GitHub tartışmaları (Okuma tarihi: 2026-12-16).*

### 4.2. Kaçınılması Gereken Teknik Hatalar

1. **Aynı yenileme belirtecini (refresh token) iki eşzamanlı süreçte tutmak:** OAuth yenileme belirteçleri tek kullanımlık rotasyonludur; aynı girişi paylaşan iki paralel süreç belirteci yenilediğinde biri diğerinin oturumunu geçersiz kılar (`"Token expired without refresh token"`).  
   *İkinci kaynak (topluluk): `github.com/anthropics/claude-code` (Okuma tarihi: 2026-12-16); repo doğrulaması: `src/accountdir.js`.*
2. **Claude Desktop çalışırken `Cookies` veya `config.json` dosyalarını değiştirmek:** Electron uygulaması bellek içi durumunu çıkışta diske yazabildiği için canlı uygulama altında yapılan dosya değişimi ezilir veya tutarsız kalır.  
   *Kaynak: `src/appauth.js`, `src/appsessions.js` (salt-okunur repo incelemesi); birincil kaynak bulunamadı.*
3. **Aynı JSONL transkriptine iki canlı `claude --resume` yazıcısı bağlamak:** Yerleşik dosya kilidi olmadığından satır çakışması ve transkript bozulması oluşabilir (`--fork-session` ve `--worktree` kullanılmalıdır).  
   *Kaynak: Common workflows (`https://code.claude.com/docs/en/common-workflows`, Okuma tarihi: 2026-12-16); İkinci kaynak (topluluk).*
4. **Kabukta `ANTHROPIC_API_KEY` veya `CLAUDE_CODE_OAUTH_TOKEN` sızıntısı bırakmak:** `CLAUDE_CONFIG_DIR` ile seçilen aboneliği sessizce API faturalamasına veya yanlış kimliğe yönlendirir.  
   *Kaynak: Authentication (`https://code.claude.com/docs/en/authentication`, Okuma tarihi: 2026-12-16); repo: `src/session.js`.*

---

## 5. Karşılaştırma Tablosu: Belgelenmiş Yol vs. `keyflip` vs. Boşluk

Aşağıdaki tablo Anthropic belgelerindeki karşılıkları, `keyflip` deposunda (`docs/` ve `src/`) bugün uygulanan mekanizmaları ve aradaki açık boşlukları özetler.

| Konu | Belgelenmiş Yol (Anthropic) | `keyflip`'in Bugün Yaptığı (Repo İncelemesi) | Boşluk / Risk (Gap) |
|---|---|---|---|
| **1. CLI çoklu hesap izolasyonu** | Her hesap için ayrı `CLAUDE_CONFIG_DIR` klasörü ve kabuk takma adı (`code.claude.com/docs/en/authentication`). | `keyflip run` (`src/session.js`) ve `src/accountdir.js` her hesaba `<configDir>/sessions/<ad>` veya `accounts/<ad>/claude` içinde `CLAUDE_CONFIG_DIR` açar; `settings.json`, `CLAUDE.md`, `skills/` paylaşır, `projects/` izole tutar; `AUTH_OVERRIDE_ENV_VARS` temizler. | Resmi `CLAUDE_CONFIG_DIR` yolunu izler, ancak `projects/` ayrı kaldığından hesaplar arası doğrudan `--resume` köprüsü yoktur. |
| **2. Çalışan CLI oturumunda hesap geçişi** | Sıcak geçiş belgelenmemiştir; oturum içinde `/logout` + `/login` gerekir (`birincil kaynak bulunamadı`). | `src/core.js` (`applyProfile`), `src/stores/keychain.js` ve `src/autoswitch.js` canlı `Claude Code-credentials` / `.credentials.json` + `~/.claude.json` dosyasını değiştirir; `src/switchgate.js` CLI geçişlerini kapısız (`not gated`) çalıştırır. | `autoswitch.js` macOS Keychain önbelleğinin ~30 sn içinde yenilendiğini varsayar (birincil kanıt yok); çalışan süreçte refresh-token rotasyon yarışı ve `thinking` imza hatası riski vardır. |
| **3. Oturum devamı & tek yazıcı kuralı** | `--continue`, `--resume <id\|ad>`, `--session-id`, `--fork-session`, `--worktree` (`cli-reference`, `common-workflows`). | `src/transcript.js` JSONL'yi yalnız okuma/dışa aktarma için işler; `src/appsessions.js` Desktop `claude-code-sessions` indekslerini hesaplar arası birleştirir (`consolidate`). | CLI tarafında canlı bir oturumu başka hesaba güvenli `--fork-session` / `--resume` ile devreden veya tek-yazıcı kilidini doğrulayan bir akış yoktur. |
| **4. Desktop hesap / org geçişi** | Aynı e-postada sol-alttan org geçişi; farklı e-postada çıkış-giriş veya web profili (`support.claude.com`). | `src/appauth.js` Desktop kapalıyken `Cookies` + `config.json` (`oauth:tokenCache`, `oauth:tokenCacheV2`) değişimi yapar. | Resmi olmayan Electron iç formatına dayanır; sunucu taraflı bulut `Chat` sohbetleri hesaplar arasında taşınamaz (`src/appsessions.js`). |
| **5. Desktop yeniden başlatma kuralı** | Belgelenmiş otomatik yeniden başlatma veya turn-edge bekleme protokolü yoktur (`birincil kaynak bulunamadı`). | `docs/DESKTOP-SWITCH.md`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/switchgate.js`: 9 adımlı günlük (`prepare→notice→turn_edge→quit→swap→open→verify→resume→close`), `~/.claude/sessions/<pid>.json` yoklaması, `desktop.turnWaitSeconds` (600 sn), `desktop.criticalWaitSeconds` (1800 sn), %100 tükenmede `desktop.exhaustedGraceMinutes` (3 dk) ve `minSwitchIntervalHours` (12 sa) aşımı, macOS Accessibility ile `"Quit anyway"`. | `docs/DESKTOP-SWITCH.md` uyarınca canlı **Rehearsals A–C hâlâ kanıtlanmamıştır**; macOS Accessibility iznine ve Electron pencere yapısına bağımlıdır; Linux'ta yönetilen uygulama yoktur. |
| **6. Kesilen Desktop oturumlarını sürdürme (`desktop-resume`)** | Belgelenmiş Desktop oturum-devam API'si yoktur (`birincil kaynak bulunamadı`). | İki yol vardır: (a) `src/desktoprestart.js` `<configDir>/desktop-resume.json` (0600, 24 sa, union) yazar; `docs/desktop-resume-task.md` içindeki `keyflip-desktop-resume` Desktop görevi mesaj atıp `--ack` yapar; (b) `src/desktopresume.js` UI'da başlık tıklayıp sabit devam istemi yazar, yoksa `claude --resume <cliSessionId>` bildirir. | Her iki yol da canlı ortamda kanıtlanmamıştır; `hostSessionId` (`local_<uuid>`) bulunmayan oturumlar `skipped` sayılır ve mesajlanamaz; zamanlanmış görevin yeni hesapta çalışacağı belirsizdir. |
| **7. İkinci pencere (`keyflip handover`)** | Masaüstü uygulaması için belgelenmemiştir (`birincil kaynak bulunamadı`). | `src/handover.js` macOS'ta APFS uygulama klonu açar (`open -n --env CLAUDE_CONFIG_DIR=... --args --user-data-dir=...`); ana pencereyi kapatmaz (`--close-old` isteğe bağlı). | Yalnız macOS; çalışan Code oturumları ve zamanlanmış görevler eski pencerede kalır; `claude://` derin linkleri iki pencere arasında belirsiz yönlenir; ~28 gün çerez ömrü vardır. |
| **8. Remote Control** | Canlı yerel CLI sürecini aynı `claude.ai` hesabına köprüler (`code.claude.com/docs/en/remote-control`). | `keyflip` içinde Remote Control algılama, uyarı veya yeniden bağlama desteği yoktur. | Hesap değişiminde veya Desktop kapanışında Remote Control düşer; otomatik kurtarma yoktur. |
| **9. Zamanlanmış görevler & hook'lar** | `SessionStart`/`Stop` hook'ları, `/loop` (30 gün), Desktop ve Cloud Scheduled Tasks (`hooks`, `scheduled-tasks`, `desktop-scheduled-tasks`). | `keyflip hook install --desktop-notice` (`docs/DESKTOP-SWITCH.md`) yalnız yeniden başlatma öncesi uyarı enjekte eder; `desktop-resume-task.md` manuel bir Desktop görevi tanımlar. | `Stop` hook veya `/loop` ile kota bazlı duraklat-devam entegrasyonu yoktur; ana Desktop uygulaması kapanırsa Desktop görevleri durur. |
| **10. Kullanım koşulları ve uyumluluk** | Hesap paylaşımı yasak; OAuth yalnız yerel Anthropic uygulamaları için; yüksek hacimde API önerilir (`consumer-terms`, `legal-and-compliance`). | `src/accountdir.js` resmi `claude` ikilisini kullanır, proxy veya istek değiştirme yapmaz; ancak `autoswitch.js` tüketici hesapları arasında otomatik geçiş uygular. | Çoklu tüketici hesabında otomatik döndürmenin anti-abuse / hız-sınırı aşma politikalarıyla sınırları kullanıcıya açık uyarı olarak netleştirilmelidir. |

**`keyflip`'te eksik olan başlıca noktalar özeti:**
- *Oturum çalışırken geçiş:* CLI'da `applyProfile` canlı dosyayı/Keychain'i değiştirir ama aktif sürecin bellek içi token önbelleği, refresh-token yarışı ve `--fork-session` / güvenli devam köprüsü eksiktir; Desktop'ta ise canlı geçiş mümkün olmadığından kapat-değiştir-aç veya `handover` klonu kullanılır.
- *`desktop-resume` kaydı:* `desktop-resume.json` yalnızca `hostSessionId` taşıyan kesilmiş oturumları kaydeder; fiili mesaj göndermeyi kullanıcının manuel kuracağı `keyflip-desktop-resume` Desktop görevine bırakır ve canlı Rehearsal B doğrulamasından geçmemiştir.
- *Desktop yeniden başlatma kuralı:* `desktopflow.js` + `desktoprestart.js` + `switchgate.js` dokuz adımlı bir durum makinesi kurar ancak canlı Desktop sürümlerinde (`Rehearsals A–C`) henüz doğrulanmamış, macOS Accessibility onayına hassas ve Linux'ta kapsam dışıdır.

---

## 6. Gerçek Hesapta Test Gerektiren Açık Sorular

*(Bu araştırma kapsamında gerçek hiçbir hesapta giriş, geçiş veya test çalıştırılmamıştır; aşağıdaki sorular kontrollü canlı deneme gerektirir.)*

1. **Çalışan CLI oturumunda sıcak kimlik değişimi:** `claude` süreci açıkken arka planda `Claude Code-credentials` (macOS Keychain) veya `.credentials.json` (Linux) değiştirildiğinde mevcut sürecin bir sonraki API çağrısı yeni hesabı mı kullanır, yoksa süreç bellek içi belirteci mi tutar? Keychain önbellek süresi gerçekte kaç saniyedir?
2. **Aktif tur sırasında refresh-token yarışı:** Bir CLI oturumu token yenilerken paralel başka bir süreç veya `keyflip` aynı yenileme belirtecini okursa oturum düşüşü (`Token expired`) ne sıklıkta oluşur?
3. **Farklı hesapta `--resume` ve `thinking` blokları:** Hesap A'da genişletilmiş düşünme (extended/adaptive thinking) açıkken oluşturulan bir `.jsonl` transkripti Hesap B'nin `CLAUDE_CONFIG_DIR` ortamından `claude --resume <yol>` veya `--fork-session` ile sürdürüldüğünde `400 Invalid signature in thinking block` hatası alınıyor mu?
4. **Aynı transkripte iki yazıcı davranışı:** İki ayrı terminalde aynı `<session-id>` ile `--fork-session` olmadan `claude --resume` çalıştırıldığında JSONL dosyasında satır bozulması veya sessiz veri kaybı nasıl oluşuyor?
5. **Desktop login değişiminde zamanlanmış görev sürekliliği:** Hesap A altında oluşturulan `keyflip-desktop-resume` Desktop zamanlanmış görevi, `appauth.applyFromProfile` ile Desktop Hesap B'ye geçirildikten sonra da tetiklenmeye devam ediyor mu, yoksa görevler hesap UUID'sine mi kilitli?
6. **Birleştirilmiş Desktop oturumlarında (`appsessions.consolidate`) devam:** Desktop Hesap B'ye geçirildikten sonra `local_*.json` birleşimi sayesinde Recents'ta görünen Hesap A oturumuna tıklandığında Hesap B ile sorunsuz devam edilebiliyor mu?
7. **Canlı Rehearsals A–C (`keyflip agent rehearse`):** Güncel Claude Desktop sürümünde `quitClaude` Accessibility `"Quit anyway"` tıklaması, `verify` adımındaki `detectActiveOrg` doğrulaması, `desktopresume.js` UI devam yazımı ve başarısızlıkta geri alma (`rollback`) uçtan uca sorunsuz çalışıyor mu?
8. **`keyflip handover` yan yana kararlılığı:** Ana uygulama ile APFS klonu aynı anda açıkken `Claude Safe Storage` Keychain paylaşımı çakışıyor mu, `claude://` bağlantıları hangi pencereye gidiyor ve `~/.claude/sessions/<pid>.json` iki pencereyi birbirine karıştırıyor mu?
9. **Remote Control'ün hesap geçişi/kapanış tepkisi:** `/remote-control` aktifken alt hesap değiştiğinde veya Desktop yeniden başlatıldığında oturum tam olarak hangi hatayla düşüyor ve yeniden bağlama mümkün oluyor mu?
10. **Kota %100 iken `Stop` hook ve `/loop` davranışı:** Çalışan bir oturumda kota tükendiğinde `Stop` hook veya `/loop` başarısız yanıtı nasıl yakalayıp duraklatılabilir (sıkı yeniden deneme döngüsüne girmeden)?
