// Secrets that only their name gives away, in the text that conversation commands print. The values are put together
// at runtime, so that no secret-shaped literal sits in the repo.
import test from 'node:test';
import assert from 'node:assert';
import { slow } from './helpers.js';
import * as convmask from '../src/convmask.js';
import * as secretscan from '../src/secretscan.js';

const P = 'Kedi' + '2024!';
const M = secretscan.SECRET_MARKER;
const mask = (text) => convmask.maskConvOutput(text).text;

test('a value after the name of a secret is masked, in English and Turkish', function () {
  const texts = [
    'password: ' + P,
    'password=' + P,
    '"password": "' + P + '"',
    'DB_PASSWORD=' + P,
    'my password is ' + P,
    'set the password to ' + P + ' please',
    'api key ' + P,
    'şifre: ' + P,
    'sifre: ' + P,
    'ŞİFRE: ' + P,
    's\u0327ifre: ' + P,
    '**Şifre:** `' + P + '`',
    'parola: ' + P,
    'Parola = ' + P,
    'yeni parolası: ' + P,
    'admin şifresi: ' + P,
    'dbSifresi=' + P,
    'parolam ' + P + ' bunu dene',
    'şifreyi ' + P + ' yap',
    'kullanıcı adı admin şifre ' + P,
    'anahtar: ' + P,
    'API anahtarı: ' + P,
    'gizli anahtarımız ' + P,
    'şifre Kedi.' + '2024',
    'admin şifresi şu şekilde:\n' + P,
    'şifre:\n\n' + P,
    'şifre bu\n' + P,
    'API anahtarını da ekle\n' + P + '\nsonra testleri çalıştır',
    'pass: ' + P,
    'token: ' + P,
    '<b>şifre</b>: ' + P,
    '| şifre | ' + P + ' |',
    'şifre:\n  ' + P,
  ];
  for (const text of texts) {
    const r = convmask.maskConvOutput(text);
    assert.ok(!r.text.includes('Kedi') && !r.text.includes('2024'), text + ' -> ' + r.text);
    assert.ok(r.text.includes(M) && r.count >= 1, text + ' -> ' + r.text);
    const again = convmask.maskConvOutput(r.text);
    assert.deepStrictEqual(again, { text: r.text, count: 0 }, text);
  }
  assert.strictEqual(mask('şifreyi ' + P + ' yap, sonra menüyü ekle.'), 'şifreyi ' + M + ' yap, sonra menüyü ekle.');
  assert.strictEqual(mask('Şifre: Kedi2024. Sonra gir.'), 'Şifre: ' + M + '. Sonra gir.');
});

test('PINs, codes, card numbers and IBANs are masked', function () {
  const card = '4543 1234 5678 ' + '9017';
  const iban = 'TR33 0006 1005 1978 6457 ' + '8413 26';
  assert.strictEqual(mask('PIN: 48' + '21, dene'), 'PIN: ' + M + ', dene');
  assert.strictEqual(mask("PIN'im 48" + '21'), "PIN'im " + M);
  assert.strictEqual(mask('pin kodu 48' + '21'), 'pin kodu ' + M);
  assert.strictEqual(mask('şifre 482' + '193'), 'şifre ' + M);
  assert.strictEqual(mask('şifre: 48' + '21'), 'şifre: ' + M);
  assert.strictEqual(mask('doğrulama kodu 482 913 geldi'), 'doğrulama kodu ' + M + ' geldi');
  for (const text of [iban, iban.replace(/ /g, ''), iban.toLowerCase()]) {
    assert.strictEqual(mask(text + ' hesabına at'), M + ' hesabına at');
  }
  const luhn = [...Array(10).keys()]
    .map((n) => card.slice(0, -1) + n)
    .filter((c) => mask('kart ' + c + ' ile') !== 'kart ' + c + ' ile');
  assert.strictEqual(luhn.length, 1);
  assert.strictEqual(mask('kart ' + luhn[0].replace(/ /g, '') + ' ile'), 'kart ' + M + ' ile');
});

test('sentences and code about secrets stay as they are', function () {
  for (const text of [
    'şifre sıfırlama ekranını ekle',
    "FAB-5823 anahtarı: a1b2c3d commit'iyle indi",
    "parola 77820c5 commit'inde düzeldi",
    'parola düzeltmesi:\n77820c5\nindi',
    "parola: 77820c5'te düzeldi",
    'Şifre: Hayır',
    'Şifre: Hayır!',
    'Şifre: yok',
    'parola: kaldırıldı',
    'API anahtarı: yenilendi',
    'Supabase anahtarı: "Hayır, eskisinin yedeği dursun. 2 gün sonra bakarız."',
    'i18n anahtarı: "odeme_basarili"',
    "anahtar: 'davetler'",
    "WHERE anahtar='vaka_schema' AND anahtar='adim_2'",
    '"pass" | "degraded" | "fail"',
    'parola|gizle|redact2',
    'Şifre | Rol | Durum',
    '| Şifre | OAuth12 | Durum |\n| --- | --- | --- |',
    'parola: str',
    'parola: veri.parola',
    'şifre: SHA-256 ile, parola: 90 gün, password: bcrypt12',
    'token = tokens[0] ?? list(TOKEN)[1];',
    'api_key=byok_1, pin: 297 operations',
    'CLIENT_SECRET=x\nAPI_PATH="$ROOT/v1"',
    'secret: !!meta.secret, loadAPIKey: @Sendable',
    "raise Error(f'geçersiz kart anahtarı: {card_key!r}')",
    'Yeni parolanızı belirleyin</h1>',
    'otpauth://totp?secret=%s&issuer=%s',
    'fatura AKC2026' + '000115629 geldi',
    '2026-10-16-' + '174730-55cdb07.md',
    'cd $PWD PYTHON_FLAG=1 MACOS_PASSWORD API_KEY_P8 set',
    'one clean pass: `python3 -I a.py`',
    'pin 5432 portuna bağlan',
    'güvenlik kodu 404 dönüyor',
    'doğrulama kodu 600 saniye geçerli',
    'onay kodu 2026-12-28 günü değişti',
    'Şifre: ekranı yeniden yap',
    'şifre ekranı FAB-5840 ile geldi',
    'anahtar: değer çiftleri',
    'parola politikası en az 12 karakter',
    'function login(password: string, token: string) {',
    'const password = req.pass1;',
    'password: process.env.DB_PASSWORD',
    'password=${DB_PASS1}',
    'password: <your-password-1>',
    'api key rotation in src/keys2.js',
    'api key src/keys2.js',
    'the password is wrong',
    'token: string; tokens: 128000',
    '| password | string | required |',
    'if (token == value1) return pass || other1;',
    'Şifre: ekran 3 denemeden sonra kilitlensin',
    'pin the header at 100 px',
    'spin 1234 times',
    '1797431454015829 ms after 2026-12-28 08:41',
    'commit 4543123456789012345678901234567890123456',
    'version 4.5431.2345 of 6789',
  ]) {
    assert.deepStrictEqual(convmask.maskConvOutput(text), { text: text, count: 0 });
  }
});

test('long runs take no time', function () {
  const start = Date.now();
  for (const piece of [
    'şifre ',
    'parola',
    'şifre:',
    '4543 ',
    'tr33 ',
    'password = ',
    '"',
    'a1 ',
    'anahtar_',
    ': ',
    'şifre: a ',
    '| ',
    'şifre|\n',
  ]) {
    convmask.maskConvOutput(piece.repeat(200000 / piece.length));
  }
  assert.ok(Date.now() - start < 5000 * slow(), String(Date.now() - start));
});
