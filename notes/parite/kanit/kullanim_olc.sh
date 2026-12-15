#!/bin/sh
# FAB-5260: completes the keyflip parity report outside the sandbox. Read-only on live state.
#
#   sh notes/parite/kanit/kullanim_olc.sh usage          # 7- and 30-day use from keyflip's own records
#   sh notes/parite/kanit/kullanim_olc.sh tests OUTDIR   # the full suite once, inside a heavy slot
#
# "usage" only calls keyflip's read-only reporting commands (ledger query, log, history). It prints
# counts per ledger kind, per action-log word and per history subject word, never an e-mail, a token
# or a message body. A command that fails is reported as "okunamadı", never as 0.
# "tests" takes a heavy slot (heavy_slot.sh), runs `npm test` with the TAP reporter into OUTDIR
# (outside the repository), always gives the slot back and prints the per-file pass/fail lines.
set -u
KF=${KEYFLIP_BIN:-keyflip}
ADMIN_BIN=${ADMIN_BIN:-$HOME/.polyctl/admin/bin}

CFG=${KEYFLIP_CONFIG_DIR:-$HOME/.config/keyflip}

# "yok" (absent: the tool kept nothing), "okunamadı" (present but unreadable), or "" (readable).
src_state() { # $1 = path, $2 = d (directory) | f (file)
  if [ ! -e "$1" ]; then echo yok; return; fi
  if [ "$2" = d ] && { [ ! -r "$1" ] || [ ! -x "$1" ]; }; then echo okunamadı; return; fi
  if [ ! -r "$1" ]; then echo okunamadı; return; fi
  echo ""
}

count_ledger() { # $1 = 7d | 30d
  st=$(src_state "$CFG/ledger" d); [ -n "$st" ] && { echo "ledger	$1	($st)	-"; return; }
  for f in "$CFG"/ledger/*.jsonl; do [ -e "$f" ] && [ ! -r "$f" ] && { echo "ledger	$1	(okunamadı: $(basename "$f"))	-"; return; }; done
  out=$("$KF" ledger query --since "$1" --json 2>/dev/null) || { echo "ledger	$1	okunamadı"; return; }
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const j = JSON.parse(s); const n = {};
      for (const e of j.events || []) { const k = e.kind || "(türsüz)"; n[k] = (n[k] || 0) + 1; }
      for (const k of Object.keys(n).sort()) console.log("ledger\t" + process.argv[1] + "\t" + k + "\t" + n[k]);
      if (!Object.keys(n).length) console.log("ledger\t" + process.argv[1] + "\t(olay yok)\t0");
    });' "$1" || echo "ledger	$1	(okunamadı: çıktı çözülemedi)	-"
}

count_log() { # $1 = 7 | 30 (days)
  st=$(src_state "$CFG/logs/keyflip.log" f); [ -n "$st" ] && { echo "log	${1}d	($st)	-"; return; }
  since=$(node -e 'console.log(new Date(Date.now() - process.argv[1] * 86400000).toISOString())' "$1")
  out=$("$KF" log --tail 100000 --since "$since" --json 2>/dev/null) || { echo "log	${1}d	okunamadı"; return; }
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const j = JSON.parse(s); const n = {};
      for (const e of j.entries || []) { const w = String(e.msg || "").split(/[ :]/)[0] || "(boş)"; n[w] = (n[w] || 0) + 1; }
      for (const k of Object.keys(n).sort()) console.log("log\t" + process.argv[1] + "d\t" + k + "\t" + n[k]);
      if (j.truncated) console.log("log\t" + process.argv[1] + "d\t(UYARI: okuma sınırı, eski satırlar eksik olabilir)\t-");
    });' "$1" || echo "log	${1}d	(okunamadı: çıktı çözülemedi)	-"
}

count_history() {
  st=$(src_state "$CFG/.git" d); [ -n "$st" ] && { echo "history	-	($st)	-"; return; }
  out=$("$KF" history 5000 --json 2>/dev/null) || { echo "history	-	okunamadı"; return; }
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const j = JSON.parse(s); const now = Date.now();
      for (const days of [7, 30]) { const n = {};
        for (const h of j.history || []) { const t = Date.parse(h.date); if (!(t >= now - days * 86400000)) continue;
          const w = String(h.subject || "").split(/[ :]/)[0] || "(boş)"; n[w] = (n[w] || 0) + 1; }
        for (const k of Object.keys(n).sort()) console.log("history\t" + days + "d\t" + k + "\t" + n[k]);
      }
    });' || echo "history	-	(okunamadı: çıktı çözülemedi)	-"
}

case "${1:-}" in
  usage)
    [ "$(src_state "$CFG" d)" = "" ] || { echo "$CFG okunamıyor ya da yok: bu betik sandbox dışında koşmalı" >&2; exit 2; }
    count_ledger 7d; count_ledger 30d; count_log 7; count_log 30; count_history ;;
  tests)
    outdir=${2:?OUTDIR (depo dışı bir klasör) gerekli}
    "$HOME/.claude/scripts/machine-resources.sh" check || { echo "makine dolu: sonra yeniden dene" >&2; exit 1; }
    "$ADMIN_BIN/heavy_slot.sh" acquire FAB-5260 || { echo "heavy slot alınamadı: tam koşu borçlu kalır" >&2; exit 1; }
    npm test -- --test-reporter=tap > "$outdir/keyflip-npm-test.tap" 2>&1; rc=$?
    "$ADMIN_BIN/heavy_slot.sh" release FAB-5260
    echo "kırmızı test dosyaları:"
    grep -oE "location: '[^']*/test/[^':]+\.test\.js" "$outdir/keyflip-npm-test.tap" | sed 's#.*/test/#test/#' | sort | uniq -c
    tail -12 "$outdir/keyflip-npm-test.tap"
    echo "npm test rc=$rc; log: $outdir/keyflip-npm-test.tap"
    exit $rc ;;
  *) echo "kullanım: $0 usage | tests OUTDIR" >&2; exit 64 ;;
esac
