#!/usr/bin/env node
// keyflip tanıtım betiği: uydurma hesaplar ve sohbetlerle, yalnız okuyan komutları sırayla koşar.
//
// Geçici bir klasör açar, içine sahte bir ev klasörü kurar (üç hesap, kota önbelleği, iki iş kaydı, üç sohbet),
// keyflip'i o klasörle koşar ve bitince klasörü siler. Çocuk süreçler yalnız PATH'i ve geçici klasörü gösteren
// değişkenleri görür: gerçek ev klasörü, gerçek ayar klasörü ve Anahtar Zinciri hiç kullanılmaz. Ağ isteği yoktur.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BIN = path.join(HERE, '..', '..', 'bin', 'keyflip.js');
const STEP_TIMEOUT_MS = 120 * 1000;
// Açıkça sahte: hiçbir yerde oturum açmaz, yalnız dosya deposunun dolu görünmesi için.
const FAKE_TOKEN = 'demo-not-a-token';

const HELP = `Kullanım: node contrib/demo/demo.js [--pause <ms>] [--keep] [--bin <dosya>]

Uydurma hesaplarla keyflip tanıtımı. Geçici bir klasör açar, içine sahte veri yazar,
yalnız okuyan komutları sırayla koşar ve bitince klasörü siler.

  --pause <ms>    her adımdan önce bekleme (kayıt için), varsayılan 0
  --keep          bitince geçici klasörü silme, yolunu yaz
  --bin <dosya>   koşulacak keyflip (varsayılan: bu deponun bin/keyflip.js dosyası)
  --help          bu yardımı göster

Gerçek hesapla koşulmaz: gerçek ev klasörü, ayar klasörü ve Anahtar Zinciri kullanılmaz.`;

// The read-only commands, in order, each with the one line said before it.
const STEPS = [
  { say: 'Kayıtlı hesaplar: her hesap keyflip adıyla, etkin olan işaretli.', args: ['list'] },
  { say: 'Hesaplar ve kotaları: 5 saatlik ve 7 günlük kullanım (önbellekten, ağ yok).', args: ['list', '--usage'] },
  {
    say: 'Sohbet dizini kuruluyor: yerel sohbetler okunur, vektör hesaplanmaz.',
    args: ['conv', 'index', '--no-embed'],
  },
  { say: 'Dizindeki sohbetler.', args: ['conv', 'list'] },
  { say: 'Sohbetlerde arama: "fatura".', args: ['conv', 'search', 'fatura'] },
  { say: 'Arka planda koşan ve biten işler.', args: ['run', 'list'] },
];

const ACCOUNTS = [
  { name: 'is', email: 'is@example.com', n: 1 },
  { name: 'kisisel', email: 'kisisel@example.com', n: 2 },
  { name: 'yedek', email: 'yedek@example.com', n: 3 },
];

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

function options(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        pause: { type: 'string' },
        keep: { type: 'boolean', default: false },
        bin: { type: 'string' },
        help: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    fail('demo: ' + e.message + '\n\n' + HELP);
  }
  if (parsed.help) return { help: true };
  let pause = 0;
  if (parsed.pause !== undefined) {
    if (!/^\d{1,7}$/.test(parsed.pause)) fail('demo: --pause 0 ya da pozitif bir tam sayı (milisaniye) olmalı.');
    pause = Number(parsed.pause);
  }
  const bin = parsed.bin ? path.resolve(parsed.bin) : DEFAULT_BIN;
  if (!fs.existsSync(bin)) fail('demo: keyflip bulunamadı: ' + bin);
  return { pause, keep: parsed.keep, bin, help: parsed.help };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

// The only environment a child sees: PATH and the variables that point keyflip at the temp home.
function childEnv(home) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    // keyflip's temp files stay inside the demo folder too.
    TMPDIR: path.join(home, 'tmp'),
    // No desktop app: the path names an app that does not exist, so nothing reads its login or its Keychain key.
    KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
    KEYFLIP_TEST_CLAUDE: 'stopped',
    KEYFLIP_TEST_OFFLINE: '1',
  };
}

function loginAs(home, acc) {
  const blob = {
    claudeAiOauth: {
      accessToken: FAKE_TOKEN,
      refreshToken: FAKE_TOKEN,
      expiresAt: Date.now() + 365 * 24 * 3600 * 1000,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
    },
  };
  writeJson(path.join(home, '.claude', '.credentials.json'), blob);
  writeJson(path.join(home, '.claude.json'), {
    oauthAccount: {
      emailAddress: acc.email,
      accountUuid: '00000000-0000-4000-8000-00000000000' + acc.n,
    },
    userID: 'demo-user-' + acc.n,
  });
}

function usageWindow(pct, resetsAt, source, limiting) {
  return {
    name: source === 'five_hour' ? '5h' : 'weekly',
    pct,
    resetsAt,
    scope: null,
    severity: null,
    active: null,
    limiting,
    source,
  };
}

// One account full, one empty, one in between. Written just before the usage step so it is fresh and
// keyflip never asks the network.
function writeUsage(home) {
  const now = Date.now();
  const inHours = (h) => new Date(now + h * 3600 * 1000).toISOString();
  function entry(fivePct, weekPct) {
    const windows = [
      usageWindow(fivePct, inHours(3), 'five_hour', true),
      usageWindow(weekPct, inHours(80), 'seven_day', true),
    ];
    return {
      status: 'ok',
      at: now,
      usage: {
        fiveHour: { pct: fivePct, resetsAt: windows[0].resetsAt },
        sevenDay: { pct: weekPct, resetsAt: windows[1].resetsAt },
        windows,
        headroomPct: Math.min(100 - fivePct, 100 - weekPct),
        limitedScopes: windows.filter((w) => w.pct >= 100).map((w) => (w.name === 'weekly' ? '7d' : w.name)),
      },
    };
  }
  writeJson(path.join(home, '.config', 'keyflip', '.usage-cache.json'), {
    is: entry(100, 64),
    kisisel: entry(0, 0),
    yedek: entry(35, 20),
  });
}

function writeJobs(home) {
  const dir = path.join(home, '.config', 'keyflip', 'runner', 'jobs');
  const started = Date.now() - 2 * 3600 * 1000;
  const jobs = [
    { n: 1, label: 'gece-derlemesi', cmd: ['npm', 'run', 'build'], code: 0, minutes: 14 },
    { n: 2, label: 'fatura-testleri', cmd: ['npm', 'test'], code: 1, minutes: 6 },
  ];
  const day = new Date(started).toISOString().slice(0, 10).replace(/-/g, '');
  jobs.forEach(function (j) {
    const id = 'j-' + day + '-090000-' + String(j.n).padStart(6, '0');
    writeJson(path.join(dir, id + '.json'), {
      id,
      state: 'exited',
      owner: 'script:demo',
      tool: 'script',
      label: j.label,
      pid: 0,
      pgid: 0,
      cwd: path.join(home, 'projeler', 'fatura-servisi'),
      cmd: j.cmd,
      startedAtMs: started + j.n * 60 * 1000,
      startedAt: new Date(started + j.n * 60 * 1000).toISOString(),
      endedAt: new Date(started + (j.n + j.minutes) * 60 * 1000).toISOString(),
      exitCode: j.code,
      signal: null,
    });
  });
}

function writeChats(home) {
  const dir = path.join(home, '.claude', 'projects', '-demo-fatura-servisi');
  const cwd = path.join(home, 'projeler', 'fatura-servisi');
  const chats = [
    [
      'Fatura PDF çıktısında KDV satırı iki kez görünüyor, nedenini bulur musun?',
      'Şablon toplam satırını döngünün içinde de basıyor. Döngü dışına aldım; test ekledim.',
    ],
    [
      'Veritabanı yedeğini her gece 03:00 için nasıl zamanlarım?',
      'Bir launchd işi yeterli: StartCalendarInterval ile saat 3, dakika 0.',
    ],
    [
      'Giriş sayfasındaki düğme 390 px genişlikte taşıyor.',
      'Düğmeye max-width: 100% verdim; dar ekranda artık tek satıra sığıyor.',
    ],
  ];
  fs.mkdirSync(dir, { recursive: true });
  chats.forEach(function (turns, i) {
    const sid = String(i + 1).repeat(8) + '-0000-4000-9000-00000000000' + (i + 1);
    const at = Date.now() - (chats.length - i) * 3600 * 1000;
    const lines = [
      {
        type: 'user',
        sessionId: sid,
        cwd,
        timestamp: new Date(at).toISOString(),
        message: { role: 'user', content: turns[0] },
      },
      {
        type: 'assistant',
        sessionId: sid,
        cwd,
        timestamp: new Date(at + 30 * 1000).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: turns[1] }] },
      },
    ];
    fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', {
      mode: 0o600,
    });
  });
}

// A stop asked by a signal: the running child is ended, a pause is cut short, and the flow returns at once.
const stop = { signal: null, child: null, wake: null };

function onSignal(sig) {
  if (stop.signal) return;
  stop.signal = sig;
  if (stop.child) stop.child.kill('SIGTERM');
  if (stop.wake) stop.wake();
}

function sleep(ms) {
  if (!(ms > 0) || stop.signal) return Promise.resolve();
  return new Promise(function (resolve) {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      stop.wake = null;
      resolve();
    }
    stop.wake = done;
  });
}

// -> { status, signal, error, timedOut, out }. `quiet` collects the output (shown only on a failure); otherwise it goes
// straight to this terminal, as keyflip prints it.
function keyflip(opts, home, args, quiet) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [opts.bin].concat(args), {
      cwd: home,
      env: childEnv(home),
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
    });
    stop.child = child;
    let out = '';
    let timedOut = false;
    if (quiet) {
      child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d) => (out += d));
    }
    const timer = setTimeout(function () {
      timedOut = true;
      child.kill('SIGTERM');
    }, STEP_TIMEOUT_MS);
    function done(status, signal, error) {
      clearTimeout(timer);
      stop.child = null;
      resolve({ status, signal, error: error || null, timedOut, out });
    }
    // A child that could not start reports only `error`; one that ran reports `close`. The first one decides.
    child.on('error', (e) => done(null, null, e));
    child.on('close', (status, signal) => done(status, signal, null));
  });
}

function failed(r) {
  if (r.timedOut) return 'zaman aşımı (' + STEP_TIMEOUT_MS / 1000 + ' sn)';
  if (r.error) return r.error.message;
  if (r.signal) return 'sinyal ' + r.signal;
  if (r.status !== 0) return 'çıkış kodu ' + r.status;
  return null;
}

// Fake home: three accounts saved with `keyflip add` (file store, because .credentials.json exists), jobs, chats.
async function prepare(opts, home) {
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  // "Checked for a new version just now": keyflip then asks no server for one.
  writeJson(path.join(home, '.config', 'keyflip', '.update-check.json'), { at: Date.now(), latest: null });
  fs.mkdirSync(path.join(home, 'projeler', 'fatura-servisi'), { recursive: true });
  const setup = ACCOUNTS.map((acc) => ({
    say: 'uydurma hesap kaydediliyor: ' + acc.name + ' (' + acc.email + ')',
    before: () => loginAs(home, acc),
    args: ['add', acc.name],
  }));
  setup.push({
    say: 'kota önbelleği bir saat taze sayılsın',
    args: ['config', 'set', 'usage.cacheTtlSeconds', '3600'],
  });
  process.stdout.write('Hazırlık (geçici klasörde):\n');
  for (const s of setup) {
    if (stop.signal) return null;
    process.stdout.write('  · ' + s.say + '\n');
    if (s.before) s.before();
    const r = await keyflip(opts, home, s.args, true);
    if (stop.signal) return null;
    const why = failed(r);
    if (why) {
      process.stderr.write(r.out);
      return 'Hazırlık (keyflip ' + s.args.join(' ') + '): ' + why;
    }
  }
  writeJobs(home);
  writeChats(home);
  return null;
}

async function steps(opts, home) {
  for (let i = 0; i < STEPS.length; i++) {
    const s = STEPS[i];
    await sleep(opts.pause);
    if (stop.signal) return null;
    if (s.args[0] === 'list' && s.args[1] === '--usage') writeUsage(home);
    const where = String(i + 1) + '/' + STEPS.length;
    const shown = 'keyflip ' + s.args.join(' ');
    process.stdout.write('\n▶ Adım ' + where + ': ' + s.say + '\n$ ' + shown + '\n');
    const r = await keyflip(opts, home, s.args, false);
    if (stop.signal) return null;
    const why = failed(r);
    if (why) return 'adım ' + where + ' (' + shown + '): ' + why;
  }
  return null;
}

async function main() {
  const opts = options(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-demo-'));
  const home = path.join(root, 'home');
  try {
    const bad = (await prepare(opts, home)) || (await steps(opts, home));
    if (stop.signal) {
      process.stderr.write('\n✗ Durdu: ' + stop.signal + ' geldi.\n');
      return stop.signal === 'SIGINT' ? 130 : 143;
    }
    if (bad) {
      process.stderr.write('\n✗ Durdu: ' + bad + '\n');
      return 1;
    }
    process.stdout.write('\n✓ Tanıtım bitti: ' + STEPS.length + ' adım.\n');
    return 0;
  } finally {
    if (opts.keep) process.stdout.write('\nGeçici klasör bırakıldı: ' + root + '\n');
    else fs.rmSync(root, { recursive: true, force: true });
  }
}

process.exitCode = await main();
