#!/usr/bin/env python3
"""qoder_usage.py: read the remaining Qoder credits by driving the interactive qodercli. Stdlib only.

Why: measured with qodercli 1.1.90 on 18 Nov 2026, `qodercli status` shows only the account and `qodercli -p /usage` answers
"not supported in non-interactive mode". The /usage panel shows only inside the interactive program, so (as grok_usage.py
does for Grok) this tool starts it in a pseudo-terminal, in an empty throwaway directory, types /usage, reads the screen
and leaves with /exit. The terminal screen and process helpers come from grok_usage.py (same folder).

The panel (a "Usage" tab next to a "Status" tab) is a list of "Label : value" lines:
  Qoder Plan : Free | Plan Expires At : N/A | Plan Credits Used : 0/0 | Add-on Credits Used : 1700/2000 | Org Resource Package : N/A
Credits left = (plan total - plan used) + (add-on total - add-on used); the panel prints no reset date unless the plan has an expiry.

Safety, in this order: it never sends a prompt to a model (a line is typed only when it is /usage or /exit, and Enter is
sent only after the screen shows the input line holding exactly that text); it accepts only the one known dialog (the trust
question for this empty directory, shown with this directory's path); on any other screen it quits and reports it; it reads no
credential file and does not touch the Qoder application; it signals only the child it started, after checking the command
line of that pid, never by pattern (team/HOUSE-RULES.md); hard limit 60 s for the whole run.

Usage: qoder_usage.py [--cached [--max-age MIN]] [--summary] [--json] [--save-raw FILE]
  --json (default) prints one JSON object {plan, credits_left, credits_used, credits_total, expires_at, read_at, raw_ok, ...}; exit 0 parsed, 2 not.
  --cached   reuse a reading younger than --max-age minutes (default 30); a failed reading is reused for 5 minutes;
             the last good reading is kept in the cache as "last_good".
  --summary  one human line instead of the JSON.
  --save-raw write the raw terminal bytes of the run, up to the panel, to FILE (to make a fixture; check it for personal data).
Environment: QODER_BIN (else qodercli on PATH, then ~/.local/bin/qodercli), QODER_USAGE_CWD (empty throwaway directory),
QODER_USAGE_CACHE (cache file), QODER_USAGE_TIMEOUT (seconds, default 60), QODER_USAGE_STALL (seconds, default 8). (QODER-USAGE)
"""
import datetime as dt
import fcntl
import json
import os
import re
import shutil
import signal
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import grok_usage as gu  # noqa: E402  (Screen, Session, screen_of, _args_of, _descendants)

HOME = os.path.expanduser("~")
CACHE_OK_MIN, CACHE_FAIL_MIN = 30, 5
EXIT_WAIT, TERM_WAIT = 10, 3  # seconds to wait after /exit, after TERM
FINISH_RESERVE = 16  # the reading phase stops this long before the hard limit so the exit still fits


# ---------------------------------------------------------------- the parser
LINE = re.compile(r"^(?P<k>[A-Za-z][A-Za-z0-9 \-()]*?)\s*:\s*(?P<v>\S.*)$")
FRAC = re.compile(r"^\s*([\d,]+(?:\.\d+)?)\s*/\s*([\d,]+(?:\.\d+)?)\s*$")
DATE_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d", "%b %d, %Y", "%B %d, %Y", "%d %b %Y", "%d %B %Y",
                "%Y/%m/%d", "%m/%d/%Y")


def _n(s):
    v = float(s.replace(",", ""))
    return int(v) if v == int(v) else v


def parse_date(s):
    """The panel's 'Plan Expires At' value -> ISO local date/time, or None (N/A, unknown format)."""
    s = (s or "").strip()
    if not s or s.upper() in ("N/A", "NA", "-", "NONE", "NEVER"):
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone().isoformat(timespec="minutes")
    except ValueError:
        pass
    for f in DATE_FORMATS:
        try:
            return dt.datetime.strptime(s, f).astimezone().isoformat(timespec="minutes")
        except ValueError:
            pass
    return None


def parse_panel(text):
    """Parse the screen text of the /usage panel. Returns a dict (raw_ok True/False); never raises."""
    out = {"plan": None, "credits_left": None, "credits_used": None, "credits_total": None, "expires_at": None, "raw_ok": False}
    fields = {}
    for ln in text.splitlines():
        m = LINE.match(ln.strip())
        if m:
            fields[m.group("k").strip().lower()] = m.group("v").strip()
    plan = fields.get("qoder plan")
    if plan:
        out["plan"] = plan
    exp = fields.get("plan expires at")
    if exp:
        out["expires_raw"] = exp
        out["expires_at"] = parse_date(exp)
    if fields.get("org resource package"):
        out["org_package"] = fields["org resource package"]
    used = total = 0
    seen = []
    for key, name in (("plan credits used", "plan"), ("add-on credits used", "addon")):
        m = FRAC.match(fields.get(key, ""))
        if m:
            u, t = _n(m.group(1)), _n(m.group(2))
            out[name + "_used"], out[name + "_total"] = u, t
            used += u
            total += t
            seen.append(name)
    if seen:
        out.update(credits_used=used, credits_total=total, credits_left=max(0, total - used), raw_ok=True)
        out["overdrawn"] = used > total
    return out


# ---------------------------------------------------------------- driving the program
class Aborted(Exception):
    pass


def find_qoder():
    b = os.environ.get("QODER_BIN") or shutil.which("qodercli") or os.path.join(HOME, ".local", "bin", "qodercli")
    b = os.path.realpath(b)
    return b if os.path.isfile(b) and os.access(b, os.X_OK) else None


def cwd_dir():
    return os.environ.get("QODER_USAGE_CWD") or os.path.join(HOME, ".polyctl", "admin", "fuel", "qoder-usage-cwd")


TRUST_Q = re.compile(r"trust the files in this folder|trust the contents of this directory", re.I)
INPUT_EMPTY = re.compile(r"^\s*>\s+Type your message", re.M)


def is_ready(text):
    return bool(INPUT_EMPTY.search(text)) and not TRUST_Q.search(text) and "Loading commands" not in text


def input_is(text, command):
    """The program's own slash-command menu has the wanted command highlighted ("❯ usage   Show usage ..."), or the input
    line holds exactly that command: only then is Enter sent."""
    c = re.escape(command)
    return (re.search(r"^\s*❯\s*/?%s(\s{2,}|\s*$)" % c, text, re.M) is not None
            or re.search(r"^\s*>\s+/%s\s*$" % c, text, re.M) is not None)


def exit_menu(text):
    """Typing /exit highlights the menu row "quit   Exit the application" (an alias of /exit)."""
    return input_is(text, "exit") or re.search(r"^\s*❯\s*quit\s+Exit the application", text, re.M) is not None


def has_panel(text):
    return "Plan Credits Used" in text or "Add-on Credits Used" in text


class QSession(gu.Session):
    def finish(self):
        """After /exit: wait EXIT_WAIT s, then TERM (own pid only), then KILL. Returns how it ended."""
        how = "quit"
        if not self.wait_exit(EXIT_WAIT):
            self.send(b"\x04")  # Ctrl-D, the program's other way out
            if not self.wait_exit(1):
                how = "terminated"
                self._signal_own_child(signal.SIGTERM)
                if not self.wait_exit(TERM_WAIT):
                    how = "killed"
                    self._signal_own_child(signal.SIGKILL)
                    self.wait_exit(TERM_WAIT)
        try:
            os.close(self.fd)
        except OSError:
            pass
        return how


def read_usage(binary, cwd, timeout, save_raw=None):
    """Run one reading. Returns the result dict (always with raw_ok and read_at); never raises."""
    t0 = time.time()
    deadline = t0 + max(5, timeout - FINISH_RESERVE)
    res = {"plan": None, "credits_left": None, "raw_ok": False,
           "read_at": dt.datetime.now().astimezone().isoformat(timespec="seconds")}
    try:
        os.makedirs(cwd, exist_ok=True)
        if os.listdir(cwd):
            res["reason"] = "the throwaway directory is not empty, nothing was started: " + cwd
            return res
    except OSError as e:
        res["reason"] = "cannot prepare the throwaway directory: %s" % e
        return res
    real = os.path.realpath(cwd)
    stall = float(os.environ.get("QODER_USAGE_STALL") or 8)
    s = QSession(binary, real)
    s.start()
    sent_trust = None  # time the trust answer was sent
    try:
        # 1. reach the prompt: answer only the trust question for this very directory, once
        while True:
            if time.time() > deadline:
                raise Aborted("timeout before the prompt was ready")
            alive = s.pump(0.3)
            text = s.screen.text()
            if TRUST_Q.search(text):
                flat = re.sub(r"\s+", "", text)
                if sent_trust is None and re.sub(r"\s+", "", real) in flat and "1.Trustfolder" in flat:
                    s.send(b"\r")  # option 1 "Trust folder" is the highlighted one
                    sent_trust = time.time()
                    s.pump(0.5)
                    continue
                if sent_trust is not None and time.time() - sent_trust < 5:
                    continue  # the dialog is still drawn while it closes
                raise Aborted("unexpected trust question")
            if is_ready(text):
                s.pump(1.5)  # the program drops keys typed while it is still wiring its commands
                if is_ready(s.screen.text()):
                    break
                continue
            if not alive or s.exited():
                raise Aborted("the program ended before the prompt was ready")
            if s.quiet_for(stall) and not is_ready(text) and "Loading" not in text and "Authenticating" not in text:
                raise Aborted("unexpected screen: no prompt and nothing changing")
        # 2. type /usage; Enter only when the input line holds exactly that
        s.send(b"/usage")
        if not s.until(lambda t: input_is(t, "usage"), min(8, max(1, deadline - time.time()))):
            raise Aborted("the slash menu did not show /usage, nothing was submitted")
        s.send(b"\r")
        # 3. read the panel
        if not s.until(has_panel, max(1, deadline - time.time())):
            raise Aborted("the usage panel did not appear")
        s.pump(0.8)
        panel = s.screen.text()
        s.panel_end = len(s.rawbytes)
        parsed = parse_panel(panel)
        res.update(parsed)
        res["read_at"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
        if not parsed["raw_ok"]:
            res["reason"] = "the panel was found but its numbers could not be parsed"
            res["screen"] = panel
        # 4. close the panel and leave with the program's own exit command
        s.send(b"\x1b")
        s.pump(0.8)
        s.send(b"/exit")
        if s.until(exit_menu, 4):
            s.send(b"\r")
        res["children_at_quit"] = len(gu._descendants(s.pid))
    except Aborted as e:
        res["reason"] = str(e)
        res["screen"] = s.screen.text()
        s.send(b"\x03")
        s.pump(0.5)
        s.send(b"\x03")
    except Exception as e:  # never leave the child behind
        res["reason"] = "%s: %s" % (type(e).__name__, e)
        res["screen"] = s.screen.text()
    finally:
        res["ended"] = s.finish()
        if save_raw:
            with open(save_raw, "wb") as f:
                f.write(s.rawbytes[:s.panel_end] if s.panel_end else s.rawbytes)
    res["seconds"] = round(time.time() - t0, 1)
    return res


# ---------------------------------------------------------------- cache and entry points
def cache_path():
    return os.environ.get("QODER_USAGE_CACHE") or os.path.join(HOME, ".polyctl", "admin", "quota", "qoder-usage.json")


def reading(max_age=None, save_raw=None):
    """One reading, from the cache when `max_age` (minutes) is given and the entry is young enough.
    A failed reading carries "last_good" (the newest good reading with its own read_at) when there is one."""
    binary = find_qoder()
    timeout = float(os.environ.get("QODER_USAGE_TIMEOUT") or 60)

    def fresh_read():
        if not binary:
            return {"plan": None, "credits_left": None, "raw_ok": False,
                    "read_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
                    "reason": "no qodercli program found (set QODER_BIN)"}
        return read_usage(binary, cwd_dir(), timeout, save_raw)
    path = cache_path()
    if max_age is None:
        r = fresh_read()
        if r.get("raw_ok"):
            _store(path, r, None)
        return r
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)  # two callers must not start two programs
        good = None
        try:
            with open(path) as f:
                c = json.load(f)
            good = c.get("last_good")
            age = (time.time() - c["cached_at"]) / 60
            if age < (max_age if c["result"].get("raw_ok") else CACHE_FAIL_MIN):
                r = dict(c["result"], from_cache=True, cache_age_min=round(age, 1))
                if not r.get("raw_ok") and good:
                    r["last_good"] = good
                return r
        except (OSError, ValueError, KeyError, TypeError):
            pass
        r = fresh_read()
        if not r.get("raw_ok") and good:
            r["last_good"] = good
        _store(path, r, good)
        return r


def _store(path, r, good):
    slim = {k: v for k, v in r.items() if k not in ("screen", "last_good")} if r.get("raw_ok") else {
        k: v for k, v in r.items() if k != "last_good"}
    last_good = slim if r.get("raw_ok") else good
    tmp = path + ".tmp%d" % os.getpid()
    with open(tmp, "w") as f:
        json.dump({"cached_at": time.time(), "result": slim, "last_good": last_good}, f)
    os.replace(tmp, path)


def _fmt(n):
    return ("%g" % n) if isinstance(n, float) else str(n)


def summary_line(r):
    if not r.get("raw_ok"):
        g = r.get("last_good")
        tail = " (last good: %s credits left, read %s)" % (g["credits_left"], g["read_at"][:16].replace("T", " ")) if g else ""
        return "unknown (%s)%s" % (r.get("reason") or "not read", tail)
    exp = r.get("expires_at") or r.get("expires_raw") or "no expiry shown"
    return "%s of %s credits left, %s used (%s plan), expires %s" % (
        _fmt(r["credits_left"]), _fmt(r["credits_total"]), _fmt(r["credits_used"]), r.get("plan") or "?",
        str(exp).replace("T", " ")[:16])


def main(argv):
    max_age = None
    save_raw = None
    mode = "json"
    it = iter(argv)
    for a in it:
        if a == "--cached":
            max_age = max_age if max_age is not None else CACHE_OK_MIN
        elif a == "--max-age":
            max_age = float(next(it, CACHE_OK_MIN))
        elif a == "--summary":
            mode = "summary"
        elif a == "--json":
            mode = "json"
        elif a == "--save-raw":
            save_raw = next(it, None)
        else:
            print("usage: qoder_usage.py [--cached [--max-age MIN]] [--summary|--json] [--save-raw FILE]", file=sys.stderr)
            return 64
    r = reading(max_age, save_raw)
    print(summary_line(r) if mode == "summary" else json.dumps(r, ensure_ascii=False))
    return 0 if r.get("raw_ok") else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
