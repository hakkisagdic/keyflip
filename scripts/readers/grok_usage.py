#!/usr/bin/env python3
"""grok_usage.py: read the Grok plan's weekly share (and its reset time) by driving the interactive program. Stdlib only.

Why this exists: on 17 Nov 2026 the owner was told the weekly allowance could not be read. Measured with grok 1.0.77:
`grok usage` (also `--json`, also with the leader service up) answers "can't show your plan's usage here yet. Run /usage
inside grok instead", and `grok -p "/usage"` is not the slash command: the model treats it as a prompt, spends a request
and tries to run `grok usage` itself. The panel shows only inside the interactive program, so this tool starts that
program in a pseudo-terminal, in an empty throwaway directory, types /usage, reads the screen and leaves with /quit.

Safety, in this order: it never sends a prompt (a line is typed only after the screen shows that the program's own
slash-command menu has the wanted command highlighted: /usage, /quit); it accepts only the one known dialog (the trust
question for this empty directory, shown with this directory's path) and never the "Help improve Grok" opt-in; on any
other question it quits and reports the screen; it signals only the child it started, after checking the command line
of that pid, and never by pattern (team/HOUSE-RULES.md); 40 s limit for the reading (the quit has its own few seconds).

Usage: grok_usage.py [--cached [--max-age MIN]] [--summary] [--gate] [--save-raw FILE]
  prints one JSON object {plan, used_percent | used+limit, resets_at, read_at, raw_ok, ...}; exit 0 parsed, 2 not.
  --cached     reuse a reading younger than --max-age minutes (default 30); a failed reading is reused for 5 minutes.
  --summary    print one human line instead of the JSON (same exit codes); used by the fuel catalogue.
  --gate       print one line for the Grok kit: exit 0 = may start ("allowance NN% used ..." or "allowance unknown"),
               exit 4 = the share is used up and has not reset yet.
  --save-raw   write the raw terminal bytes of the run, up to the panel, to FILE (to make a test fixture; check it for personal data).
Environment: GROK_BIN (else grok on PATH, then ~/.grok/bin/grok), GROK_USAGE_CWD (empty throwaway directory),
GROK_USAGE_CACHE (cache file), GROK_USAGE_TIMEOUT (seconds, default 40),
GROK_USAGE_QUIET and GROK_USAGE_STALL (seconds, defaults 1.5 and 5; tests shorten them). (GROK-USAGE)
"""
import datetime as dt
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time

HOME = os.path.expanduser("~")
ROWS, COLS = 50, 140
CACHE_OK_MIN, CACHE_FAIL_MIN = 30, 5
QUIT_WAIT, INT_WAIT, TERM_WAIT = 6, 2, 3  # seconds to wait after /quit, after ^C, after TERM (tests shorten them)
MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november",
     "december"], 1)}


# ---------------------------------------------------------------- a small terminal screen
class Screen:
    """Just enough of a terminal to turn the program's cursor-addressed drawing into text lines."""
    CSI = re.compile(r"[0-?]*[ -/]*[@-~]")
    OSC = re.compile(r"[^\x07\x1b]*(\x07|\x1b\\)")

    def __init__(self, rows=ROWS, cols=COLS):
        self.rows, self.cols = rows, cols
        self.g = [[" "] * cols for _ in range(rows)]
        self.r = self.c = 0
        self.pending = ""

    def feed(self, text):
        s = self.pending + text
        i, n = 0, len(s)
        while i < n:
            ch = s[i]
            if ch == "\x1b":
                if i + 1 >= n:
                    break
                nx = s[i + 1]
                if nx == "[":
                    m = self.CSI.match(s, i + 2)
                    if not m:
                        break
                    self._csi(m.group())
                    i = m.end()
                    continue
                if nx == "]":
                    m = self.OSC.match(s, i + 2)
                    if not m:
                        break
                    i = m.end()
                    continue
                i += 2
                continue
            if ch == "\r":
                self.c = 0
            elif ch == "\n":
                self.r = min(self.r + 1, self.rows - 1)
            elif ch == "\b":
                self.c = max(0, self.c - 1)
            elif ch == "\t":
                self.c = min(self.cols - 1, (self.c // 8 + 1) * 8)
            elif ch >= " " and ch != "\x7f":
                if self.c >= self.cols:
                    self.c = 0
                    self.r = min(self.r + 1, self.rows - 1)
                self.g[self.r][self.c] = ch
                self.c += 1
            i += 1
        self.pending = s[i:]

    def _csi(self, seq):
        f, p = seq[-1], seq[:-1]
        if p[:1] in ("?", "<", ">", "="):
            return
        nums = [int(x) if x.isdigit() else 0 for x in p.split(";")] if p else []

        def a(k, d=1):
            return nums[k] if len(nums) > k and nums[k] else d
        if f in "Hf":
            self.r, self.c = min(a(0) - 1, self.rows - 1), min(a(1) - 1, self.cols - 1)
        elif f == "A":
            self.r = max(0, self.r - a(0))
        elif f == "B":
            self.r = min(self.rows - 1, self.r + a(0))
        elif f == "C":
            self.c = min(self.cols - 1, self.c + a(0))
        elif f == "D":
            self.c = max(0, self.c - a(0))
        elif f == "G":
            self.c = min(a(0) - 1, self.cols - 1)
        elif f == "d":
            self.r = min(a(0) - 1, self.rows - 1)
        elif f == "K":
            m = nums[0] if nums else 0
            rng = range(self.c, self.cols) if m == 0 else range(0, self.c + 1) if m == 1 else range(self.cols)
            for k in rng:
                self.g[self.r][k] = " "
        elif f == "J":
            m = nums[0] if nums else 0
            if m in (2, 3):
                self.g = [[" "] * self.cols for _ in range(self.rows)]
            elif m == 0:
                for k in range(self.c, self.cols):
                    self.g[self.r][k] = " "
                for rr in range(self.r + 1, self.rows):
                    self.g[rr] = [" "] * self.cols
        elif f == "X":
            for k in range(self.c, min(self.cols, self.c + a(0))):
                self.g[self.r][k] = " "

    def lines(self):
        out = ["".join(r).rstrip() for r in self.g]
        while out and not out[-1]:
            out.pop()
        return out

    def text(self):
        return "\n".join(self.lines())


def screen_of(raw_text):
    s = Screen()
    s.feed(raw_text)
    return s.text()


# ---------------------------------------------------------------- the parser
BOX = "│┌┐└┘├┤─┬┴┼╭╮╰╯┃"
BLOCK_NAME = re.compile(r"^(?P<name>[A-Za-z][A-Za-z0-9 \-]*?limit)\s*(?:\((?P<plan>[^)]*)\))?\s*$", re.I)
PCT = re.compile(r"(\d+(?:\.\d+)?)\s*%")
AMOUNT = re.compile(r"(\d[\d,.]*\s*[KMkm]?)\s*(?:/|of)\s*(\d[\d,.]*\s*[KMkm]?)")
RESETS = re.compile(r"Resets?\s*:?\s*(?P<md>[A-Za-z]+\s+\d{1,2}|\d{1,2}\s+[A-Za-z]+)(?:,?\s*(?P<y>\d{4}))?"
                    r"[,\s]+(?P<h>\d{1,2}):(?P<mi>\d{2})\s*(?P<ap>[AaPp][Mm])?", re.I)


def _inner(line):
    return line.strip(BOX + " ").strip()


def _num(s):
    s = s.strip().replace(",", "")
    mult = 1
    if s[-1:] in "kK":
        mult, s = 1000, s[:-1]
    elif s[-1:] in "mM":
        mult, s = 1000000, s[:-1]
    try:
        v = float(s) * mult
    except ValueError:
        return None
    return int(v) if v == int(v) else v


def parse_resets(text, now):
    """'Resets: November 17, 13:42' (no year, no zone: the program prints local time) -> aware local datetime."""
    m = RESETS.search(text)
    if not m:
        return None
    parts = m.group("md").split()
    mon, day = (parts[0], parts[1]) if parts[0].isalpha() else (parts[1], parts[0])
    month = MONTHS.get(mon.lower()) or MONTHS.get(next((k for k in MONTHS if k.startswith(mon.lower()[:3])), ""))
    if not month:
        return None
    h, mi = int(m.group("h")), int(m.group("mi"))
    ap = (m.group("ap") or "").lower()
    if ap == "pm" and h < 12:
        h += 12
    if ap == "am" and h == 12:
        h = 0
    year = int(m.group("y")) if m.group("y") else now.year
    try:
        t = dt.datetime(year, month, int(day), h, mi)
    except ValueError:
        return None
    t = t.astimezone()
    if not m.group("y") and t < now - dt.timedelta(days=2):  # a date without a year means the next one coming
        t = dt.datetime(year + 1, month, int(day), h, mi).astimezone()
    return t


def parse_panel(text, now=None):
    """Parse the screen text of the /usage panel. Returns a dict (raw_ok True/False); never raises."""
    now = now or dt.datetime.now().astimezone()
    out = {"plan": None, "used_percent": None, "resets_at": None, "raw_ok": False}
    lines = [_inner(x) for x in text.splitlines()]
    blocks, cur = [], None
    for ln in lines:
        m = BLOCK_NAME.match(ln)
        if m:
            cur = {"name": m.group("name").strip(), "plan": (m.group("plan") or "").strip() or None, "lines": []}
            blocks.append(cur)
            continue
        if cur is not None and ln:
            if ln.startswith("Session usage") or ln.startswith("Tab switch"):
                cur = None
            else:
                cur["lines"].append(ln)
    limits = []
    for b in blocks:
        body = "\n".join(b["lines"])
        pm = PCT.search(body)
        if not pm:
            continue
        pct = float(pm.group(1))
        pct = int(pct) if pct == int(pct) else pct
        left = bool(re.search(r"\b(left|remaining|available)\b", body, re.I))
        entry = {"name": b["name"], "plan": b["plan"],
                 "used_percent": 100 - pct if left else pct, "percent_is": "left" if left else "used (bar fill)"}
        am = AMOUNT.search(body)
        if am and _num(am.group(1)) is not None and _num(am.group(2)):
            a, z = _num(am.group(1)), _num(am.group(2))
            entry.update(used=(z - a) if left else a, limit=z)
        t = parse_resets(body, now)
        if t:
            entry["resets_at"] = t.isoformat(timespec="minutes")
        limits.append(entry)
    sm = next((re.sub(r"^Session usage:\s*", "", x) for x in lines if x.startswith("Session usage")), None)
    if sm:
        out["session_usage"] = sm
    if limits:
        main = next((x for x in limits if "week" in x["name"].lower()), limits[0])
        out.update(plan=main["plan"], limit=main["name"], used_percent=main["used_percent"],
                   percent_is=main["percent_is"], resets_at=main.get("resets_at"), limits=limits,
                   raw_ok=main.get("resets_at") is not None)
        if "used" in main:
            out["used"], out["limit_amount"] = main["used"], main["limit"]
    return out


# ---------------------------------------------------------------- driving the program
class Aborted(Exception):
    pass


def find_grok():
    b = os.environ.get("GROK_BIN") or shutil.which("grok")
    if not b:
        b = os.path.join(HOME, ".grok", "bin", "grok")
    b = os.path.abspath(b)
    return b if os.path.isfile(b) and os.access(b, os.X_OK) else None


def cwd_dir():
    return os.environ.get("GROK_USAGE_CWD") or os.path.join(HOME, ".polyctl", "admin", "fuel", "grok-usage-cwd")


def _args_of(pid):
    r = subprocess.run(["ps", "-p", str(pid), "-o", "args="], capture_output=True, text=True)
    return r.stdout.strip()


def _descendants(pid):
    r = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True)
    kids = {}
    for ln in r.stdout.splitlines():
        p = ln.split()
        if len(p) == 2 and p[0].isdigit() and p[1].isdigit():
            kids.setdefault(int(p[1]), []).append(int(p[0]))
    seen, todo = [], [pid]
    while todo:
        for k in kids.get(todo.pop(), []):
            seen.append(k)
            todo.append(k)
    return seen


class Session:
    def __init__(self, binary, cwd):
        self.binary, self.cwd = binary, cwd
        self.screen = Screen()
        self.rawbytes = b""
        self.panel_end = None  # length of rawbytes when the panel was on screen: a fixture stops there
        self.pid = None
        self.fd = None
        self.status = None
        self.last_change = None  # set at the first output: a program still starting is not "quiet"

    def start(self):
        pid, fd = pty.fork()
        if pid == 0:  # the child: only exec, nothing else
            try:
                os.chdir(self.cwd)
                os.environ["TERM"] = "xterm-256color"
                os.execv(self.binary, [self.binary])
            finally:
                os._exit(127)
        self.pid, self.fd = pid, fd
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))

    def pump(self, seconds):
        """Read output for up to `seconds`; returns False when the program closed its terminal."""
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.1)
            if not r:
                continue
            try:
                x = os.read(self.fd, 65536)
            except OSError:
                return False
            if not x:
                return False
            self.rawbytes += x
            before = self.screen.text()
            self.screen.feed(x.decode("utf-8", "replace"))
            if self.screen.text() != before:
                self.last_change = time.time()
        return True

    def send(self, data):
        try:
            os.write(self.fd, data)
        except OSError:  # the program already closed its terminal: nothing left to type into
            pass

    def until(self, pred, seconds):
        end = time.time() + seconds
        while time.time() < end:
            if pred(self.screen.text()):
                return True
            if not self.pump(0.2):
                return pred(self.screen.text())
        return pred(self.screen.text())

    def quiet_for(self, seconds):
        return self.last_change is not None and time.time() - self.last_change >= seconds

    def exited(self):
        if self.status is not None:
            return True
        try:
            p, st = os.waitpid(self.pid, os.WNOHANG)
        except ChildProcessError:
            self.status = 0
            return True
        if p:
            self.status = st
            return True
        return False

    def wait_exit(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            if self.exited():
                return True
            self.pump(0.2)
        return self.exited()

    def _signal_own_child(self, sig):
        """Only the pid this run started, only while it is not yet reaped, and only if its command line is ours."""
        if self.exited():
            return
        if self.binary not in _args_of(self.pid):
            return
        try:
            os.kill(self.pid, sig)
        except ProcessLookupError:
            pass

    def finish(self):
        """Make sure the child is gone: wait, then TERM, then KILL (own pid only). Returns how it ended."""
        how = "quit"
        if not self.wait_exit(QUIT_WAIT):
            self.send(b"\x03")
            if not self.wait_exit(INT_WAIT):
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


TRUST_Q = re.compile(r"trust the contents of this directory", re.I)
READY = re.compile(r"^\s*│\s*❯", re.M)


def is_ready(text):
    return bool(READY.search(text)) and not TRUST_Q.search(text)


def menu_has(text, command):
    return re.search(r"^\s*❯\s*/%s\b" % re.escape(command), text, re.M) is not None


def has_panel(text):
    named = any(BLOCK_NAME.match(_inner(x)) for x in text.splitlines())
    return named and re.search(r"Resets?\s*:", text) is not None


def read_usage(binary, cwd, timeout, save_raw=None):
    """Run one reading. Returns the result dict (always with raw_ok and read_at); never raises."""
    t0 = time.time()
    deadline = t0 + timeout
    res = {"plan": None, "used_percent": None, "resets_at": None, "raw_ok": False,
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
    quiet = float(os.environ.get("GROK_USAGE_QUIET") or 1.5)  # screen unchanged this long = the prompt has settled
    stall = float(os.environ.get("GROK_USAGE_STALL") or 5)  # unchanged this long without a prompt = unexpected screen
    s = Session(binary, real)
    s.start()
    sent_trust = False
    try:
        # 1. reach the prompt: answer only the trust question for this very directory, once
        while True:
            if time.time() > deadline:
                raise Aborted("timeout before the prompt was ready")
            alive = s.pump(0.3)
            text = s.screen.text()
            if TRUST_Q.search(text):
                flat = re.sub(r"\s+", "", text)
                if not sent_trust and re.sub(r"\s+", "", real) in flat:
                    s.send(b"y")
                    sent_trust = True
                    s.pump(0.5)
                    continue
                raise Aborted("unexpected trust question")
            if is_ready(text) and s.quiet_for(quiet):
                break
            if not alive or s.exited():
                raise Aborted("the program ended before the prompt was ready")
            if s.quiet_for(stall) and not is_ready(text):
                raise Aborted("unexpected screen: no prompt and nothing changing")
        # 2. type /usage; Enter only when the program's own menu has it highlighted
        s.send(b"/usage")
        if not s.until(lambda t: menu_has(t, "usage"), min(6, max(1, deadline - time.time()))):
            raise Aborted("the slash-command menu did not show /usage, nothing was submitted")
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
        else:
            d = dt.datetime.fromisoformat(res["resets_at"]) - dt.datetime.now().astimezone()
            res["resets_in_hours"] = round(d.total_seconds() / 3600, 1)
        # 4. close the panel and leave with the program's own quit command
        s.send(b"\x1b")
        s.pump(0.6)
        s.send(b"/quit")
        if s.until(lambda t: menu_has(t, "quit"), 4):
            s.send(b"\r")
        res["children_at_quit"] = len(_descendants(s.pid))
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
    return os.environ.get("GROK_USAGE_CACHE") or os.path.join(HOME, ".polyctl", "admin", "quota", "grok-usage.json")


def reading(max_age=None, save_raw=None):
    """One reading, from the cache when `max_age` (minutes) is given and the entry is young enough."""
    binary = find_grok()
    timeout = float(os.environ.get("GROK_USAGE_TIMEOUT") or 40)

    def fresh_read():
        if not binary:
            return {"plan": None, "used_percent": None, "resets_at": None, "raw_ok": False,
                    "read_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
                    "reason": "no grok program found (set GROK_BIN)"}
        return read_usage(binary, cwd_dir(), timeout, save_raw)
    if max_age is None:
        return fresh_read()
    path = cache_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)  # two callers must not start two programs
        try:
            with open(path) as f:
                c = json.load(f)
            age = (time.time() - c["cached_at"]) / 60
            if age < (max_age if c["result"].get("raw_ok") else CACHE_FAIL_MIN):
                r = dict(c["result"], from_cache=True, cache_age_min=round(age, 1))
                return r
        except (OSError, ValueError, KeyError, TypeError):
            pass
        r = fresh_read()
        slim = {k: v for k, v in r.items() if k != "screen"} if r.get("raw_ok") else r
        tmp = path + ".tmp%d" % os.getpid()
        with open(tmp, "w") as f:
            json.dump({"cached_at": time.time(), "result": slim}, f)
        os.replace(tmp, path)
        return r


def summary_line(r):
    if not r.get("raw_ok"):
        return "unknown (%s)" % (r.get("reason") or "not read")
    return "%s %s%% used, resets %s" % ((r.get("limit") or "limit").lower(), r["used_percent"],
                                       (r.get("resets_at") or "?").replace("T", " ")[:16])


def used_up(r, now=None):
    now = now or dt.datetime.now().astimezone()
    if not r.get("raw_ok") or r.get("used_percent") is None or r["used_percent"] < 100:
        return False
    try:
        return dt.datetime.fromisoformat(r["resets_at"]) > now  # a full share whose reset has passed is stale
    except (ValueError, TypeError):
        return False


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
        elif a == "--gate":
            mode = "gate"
        elif a == "--save-raw":
            save_raw = next(it, None)
        else:
            print("usage: grok_usage.py [--cached [--max-age MIN]] [--summary|--gate] [--save-raw FILE]", file=sys.stderr)
            return 64
    r = reading(max_age, save_raw)
    if mode == "gate":
        if used_up(r):
            print("allowance used up (%s%% of the %s, resets %s)" % (r["used_percent"], (r.get("limit") or "limit").lower(),
                                                                    r["resets_at"].replace("T", " ")[:16]))
            return 4
        print("allowance " + (summary_line(r) if r.get("raw_ok") else "unknown (%s)" % r.get("reason")))
        return 0
    if mode == "summary":
        print(summary_line(r))
    else:
        print(json.dumps(r, ensure_ascii=False))
    return 0 if r.get("raw_ok") else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
