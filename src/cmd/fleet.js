// Fleet CLI subcommand handler, extracted from src/cli.js.
import path from 'path';
import * as transfer from '../transfer.js';
import * as exec from '../exec.js';
import { run } from '../exec.js';
import * as _notify from '../notify.js';
import * as _fleet from '../fleet.js';
import * as _lan from '../lantransfer.js';
import * as _lanfleet from '../lanfleet.js';
import * as _panel from '../panel.js';

export function makeCmdFleet(deps) {
  const {
    confirm,
    detectTransport,
    fail,
    flagVal,
    fleetBus,
    getJsonMode,
    getStyle,
    jsonOut,
    positionals,
    print,
    readSecretArg,
    resolveMachine,
    saveHistory,
    unlocked,
    withLock,
  } = deps;

  return async function cmdFleet(ctx, rest) {
    const JSON_MODE = getJsonMode();
    const style = getStyle();
    const fleet = _fleet;
    const sub = rest[0];

    if (sub === 'init') {
      const ni = rest.indexOf('--name');
      const di = rest.indexOf('--dir');
      const preferTransport =
        rest.indexOf('--prefer-lan') !== -1
          ? 'lan'
          : rest.indexOf('--prefer-tailscale') !== -1
            ? 'tailscale'
            : rest.indexOf('--transport') !== -1
              ? rest[rest.indexOf('--transport') + 1]
              : null;

      const patch = {};
      if (di !== -1 && rest[di + 1]) patch.dir = path.resolve(rest[di + 1]);
      if (ni !== -1 && rest[ni + 1]) patch.name = rest[ni + 1];

      // Auto-detect transport if no --dir specified and user didn't force a preference
      if (!patch.dir && !preferTransport) {
        const detected = detectTransport();
        if (!JSON_MODE) {
          print(style.dim('Detected transport: ') + style.bold(detected.type) + ' — ' + detected.reason);
          if (detected.type === 'shared_folder') {
            print(style.dim('Specify --dir <path> to use shared folder mode explicitly.'));
          }
        }

        // If LAN or Tailscale detected, we don't need --dir
        if (detected.type === 'lan' || detected.type === 'tailscale') {
          patch.transport = detected.type;
        }
      } else if (preferTransport) {
        patch.transport = preferTransport;
        if (!JSON_MODE) {
          print(style.dim('Using preferred transport: ') + style.bold(preferTransport));
        }
      }

      if (!patch.dir && !_fleet.identity(ctx).dir && !patch.transport)
        return fail(
          'usage: keyflip fleet init --dir <shared-folder> [--name <this-machine>]\n' +
            '       keyflip fleet init [--prefer-lan|--prefer-tailscale]  # auto-detect transport\n' +
            '  the folder must be reachable by every machine (a Dropbox/iCloud/synced dir).',
        );

      const id = fleet.setConfig(ctx, patch);
      if (JSON_MODE) {
        jsonOut({
          fleet: {
            machineId: id.machineId,
            name: id.name,
            dir: id.dir,
            transport: id.transport || 'auto',
          },
        });
        return;
      }
      print(
        style.ok('✅') +
          ' this machine is ' +
          style.bold(id.name) +
          ' ' +
          style.dim('(' + id.machineId + ')') +
          (id.dir ? ' in the fleet at ' + style.bold(id.dir) : '') +
          (id.transport ? ' using ' + style.bold(id.transport) + ' transport' : ''),
      );
      print(
        '   ' +
          style.dim('Publish + check in with:  ') +
          style.bold('keyflip fleet push --passphrase-file <f>') +
          style.dim('   (same passphrase on every machine).'),
      );
      return;
    }

    // LAN discovery (#57) + Tailscale fallback: find keyflip machines on this network WITHOUT the shared folder. Public
    // identity only (machine id / name / key fingerprint) — no passphrase, so it runs before any
    // rendezvous is configured. While listening we ALSO announce, so two machines discovering at the
    // same time see each other (announce is ON by default; `fleet announce off` opts out, `--no-announce`
    // opts out for one run). Nothing about a peer is trusted — a peer is only REACHABLE.
    if (sub === 'discover') {
      const tIdx = rest.indexOf('--timeout');
      const timeoutMs = tIdx !== -1 ? Math.max(200, parseInt(rest[tIdx + 1], 10) || 3000) : 3000;
      const self = fleet.identity(ctx);
      const announced = rest.indexOf('--no-announce') === -1 && self.announce !== false;
      const me = { machineId: self.machineId, name: self.name, fp: fleet.fingerprint(fleet.publicKey(ctx)) };

      let lanPeers = [];
      let tailscalePeers = [];
      let transportUsed = 'lan';

      // Step 1: Try LAN multicast
      if (!JSON_MODE) {
        print(
          style.dim('Scanning LAN via multicast for ' + timeoutMs + 'ms' + (announced ? ' (announcing)' : '') + '…'),
        );
      }
      const beacon = announced ? _lanfleet.announce(me, { intervalMs: 500 }) : null;
      try {
        lanPeers = await _lanfleet.discover({ timeoutMs: timeoutMs, exclude: self.machineId });
      } catch (e) {
        lanPeers = [];
      } finally {
        if (beacon) beacon.stop();
      }

      // Step 2: If LAN found nothing, try Tailscale
      if (lanPeers.length === 0) {
        if (!JSON_MODE) {
          print(style.dim('No LAN peers found. Checking Tailscale network…'));
        }
        try {
          const tsResult = run('tailscale', ['status', '--json']);
          if (tsResult.code === 0 && tsResult.stdout) {
            // Online tailnet peers, shaped exactly like LAN results and carrying reachability only.
            tailscalePeers = _lanfleet.peersFromTailscale(JSON.parse(tsResult.stdout));
            if (tailscalePeers.length > 0) {
              transportUsed = 'tailscale';
            }
          }
        } catch (_) {
          // Tailscale not available - that's fine
        }
      }

      // Merge results
      const allPeers = lanPeers.concat(tailscalePeers);

      if (JSON_MODE) {
        jsonOut({
          fleetDiscover: {
            self: me,
            announced: announced,
            peers: allPeers,
            lan: lanPeers.length,
            tailscale: tailscalePeers.length,
            transport: transportUsed,
            ms: timeoutMs,
          },
        });
        return;
      }

      print(style.bold('Discovered machines:') + ' ' + style.dim('(as ' + self.name + ')'));
      if (!allPeers.length) {
        print('  ' + style.warn('no other keyflip machine found.'));
        print(
          '  ' + style.dim('Make sure other machines are running `keyflip fleet push` or are on the same network.'),
        );
        return;
      }

      allPeers.forEach(function (p) {
        const transportBadge = p.transport === 'tailscale' ? style.dim('[Tailscale]') : style.dim('[LAN]');
        print(
          '  ' +
            style.ok('●') +
            ' ' +
            style.bold(p.name || p.machineId) +
            '  ' +
            style.dim(p.machineId.slice(0, 12) + '…' + (p.fp ? '  key ' + p.fp : '  (no key published yet)')) +
            '  ' +
            style.dim(p.host) +
            ' ' +
            transportBadge,
        );
      });
      print('');
      print('  ' + style.dim('Reachable, but acting on a peer needs the fleet passphrase AND a pinned key: pair with'));
      return;
    }

    // Opt in/out of announcing this machine on the LAN. Default is ON.
    if (sub === 'announce') {
      const on = rest[1] !== 'off';
      if (rest[1] !== 'on' && rest[1] !== 'off') return fail('usage: keyflip fleet announce on|off');
      fleet.setConfig(ctx, { announce: on });
      if (JSON_MODE) {
        jsonOut({ fleet: { announce: on } });
        return;
      }
      print(
        style.ok('✅') +
          ' LAN announce is now ' +
          style.bold(on ? 'ON' : 'OFF') +
          ' — ' +
          style.dim(
            on
              ? '`fleet discover` will announce this machine while it listens.'
              : 'this machine will not answer `fleet discover` runs by others.',
          ),
      );
      return;
    }

    const b = fleetBus(ctx, rest);
    if (!b) return;

    // PAIRING. `fleet invite` mints a one-time code; only a machine GIVEN that code can open the
    // code-encrypted invite file and learn this machine's real key. `fleet join --code` opens it there,
    // pins this machine, and writes a code-encrypted join back — no machine is trusted on first sight.
    if (sub === 'invite') {
      const ttlS = parseInt(rest[rest.indexOf('--ttl') + 1], 10);
      const code = _lan.genCode(8); // same base32 alphabet as a transfer code (no 0/O/1/I)
      let r;
      try {
        r = fleet.invite(ctx, b, { code: code, ttlMs: (ttlS > 0 ? ttlS : 900) * 1000 });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ fleetInvite: { machineId: r.hostId, expiresAt: new Date(r.exp).toISOString() } });
        return;
      }
      print(style.bold('Pairing code (shown once — hand it to the other machine):'));
      print('   ' + style.ok(r.code));
      print(
        '   ' +
          style.dim(
            'On the other machine:  keyflip fleet join ' + r.hostId + ' --code <that code>   (expires in ~15 min)',
          ),
      );
      print(
        '   ' +
          style.dim(
            'Then HERE:  keyflip fleet push --accept-join ' + r.hostId + ' --code-file <f>   (pins the joiner)',
          ),
      );
      return;
    }
    if (sub === 'join') {
      const hostId = rest[1] && rest[1].indexOf('-') !== 0 ? rest[1] : null;
      const code = readSecretArg(rest, '--code-file') || rest[rest.indexOf('--code') + 1] || '';
      if (!hostId || !code)
        return fail('usage: keyflip fleet join <host-machine-id> --code <code>  (or --code-file <f>)');
      let r;
      try {
        r = fleet.join(ctx, b, { hostId: hostId, code: code });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ fleetJoin: { hostId: r.hostId, hostName: r.hostName, hostPub: r.hostPub } });
        return;
      }
      print(
        style.ok('🤝') + ' paired with ' + style.bold(r.hostName) + ' (' + r.hostId + ') — its key is now pinned here.',
      );
      print(
        '   ' + style.dim('Finish on that machine:  keyflip fleet push --accept-join ' + r.hostId + ' --code-file <f>'),
      );
      return;
    }

    if (sub === 'push') {
      const withSecrets = rest.indexOf('--with-secrets') !== -1;
      const autoYes = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
      const ai = rest.indexOf('--accept-join');
      const code = ai !== -1 && rest[ai + 1] ? readSecretArg(rest, '--code-file') : null;
      fleet.confirmPush(ctx, b, { withSecrets: withSecrets, codes: code ? { [rest[ai + 1]]: code } : {} });
      const status = fleet.publish(ctx, b, { withSecrets: withSecrets });
      // Accept any pending JOIN that was made with a code THIS machine minted (si = <hostId>:<code> or
      // --code-file). Only a matching code opens the join file, so a stranger cannot get pinned here.
      const joinCodes = {};
      if (ai !== -1 && rest[ai + 1]) {
        if (!code) return fail('--accept-join needs the invite code: add --code-file <f> (or re-run `fleet invite`).');
        joinCodes[rest[ai + 1]] = code;
      }
      const joins = Object.keys(joinCodes).length ? fleet.acceptJoins(ctx, b, joinCodes) : { pinned: [], rejected: [] };
      if (joins.pinned.length && !JSON_MODE)
        joins.pinned.forEach(function (p) {
          print(style.ok('🤝') + ' paired ' + style.bold(p.name) + ' (' + p.machineId + ') — its key is now pinned.');
        });
      if (joins.rejected.length && !JSON_MODE)
        joins.rejected.forEach(function (r) {
          print(style.warn('⚠') + ' join from ' + r.hostId + ' rejected: ' + r.reason);
        });
      // Reconcile peer signing keys: NEW peers are REPORTED (pending), never auto-pinned — pinning is
      // the invite/join flow above or an explicit `fleet trust`. A pinned key that CHANGED is a conflict.
      const reconcile = fleet.reconcileKeys(ctx, fleet.readFleet(ctx, b));
      if (reconcile.conflicts.length && !JSON_MODE)
        reconcile.conflicts.forEach(function (c) {
          print(
            style.warn('⚠ KEY CHANGED') +
              ' for ' +
              style.bold(c.name) +
              ' (' +
              c.machineId +
              ') — commands from it are being REJECTED. If this machine legitimately re-keyed, run `keyflip fleet trust ' +
              c.machineId +
              ' --passphrase-file <f>`.',
          );
        });
      if (reconcile.pending.length && !JSON_MODE)
        reconcile.pending.forEach(function (p) {
          print(
            style.warn('• new machine') +
              ' ' +
              style.bold(p.name) +
              ' (' +
              p.machineId +
              ') is publishing but NOT trusted — its commands are ignored. Pair it: ' +
              style.bold('keyflip fleet invite') +
              ' here then ' +
              style.bold('fleet join --code') +
              ' there, or ' +
              style.bold('fleet trust ' + p.machineId + ' --passphrase-file <f>') +
              ' if you verified its fingerprint.',
          );
        });
      if (!JSON_MODE)
        print(
          style.ok('📡') +
            ' published ' +
            style.bold(b.name) +
            ': ' +
            status.accounts.length +
            ' account(s), ' +
            status.chats.length +
            ' chat(s)' +
            (withSecrets ? style.dim(' (with encrypted creds)') : '') +
            '.',
        );
      let unsaved = joins.pinned.length > 0; // something was carried out that is not in the history yet
      const keepHistory = function () {
        if (unsaved) saveHistory(ctx);
        unsaved = false;
      };
      // One question per command, after others were carried out: each is asked with the lock let go (unlocked), not by
      // starting the command again (confirm under a lock).
      const askPerson = async function (cmd, about) {
        keepHistory();
        // Origin authentication already passed; this is the mutation decision.
        const fromLabel = String(cmd.from || '?')
          .replace(/[^\w.-]/g, '')
          .slice(0, 40);
        const label = function (name) {
          return String(name || '?')
            .replace(/[^\w@.+-]/g, '')
            .slice(0, 60);
        };
        const acctLabel = label(
          cmd.payload &&
            (cmd.type === 'switch' ? cmd.payload.account : cmd.payload.account && cmd.payload.account.name),
        );
        // A number is shown as the account it means now.
        const target = about.account ? label(about.account) : acctLabel;
        const desc =
          cmd.type === 'switch'
            ? 'switch this machine to account "' +
              target +
              '"' +
              (target === acctLabel ? '' : ' (number ' + acctLabel + ' in the list)')
            : 'save account "' + acctLabel + '" (from ' + fromLabel + ')';
        if (about.again)
          print('   ' + style.warn('⚠') + ' the list of accounts changed meanwhile, so this machine was not switched.');
        const ok = await unlocked(function () {
          return confirm(
            style.warn('⚠') + ' ' + style.ok('✓ verified') + ' ' + fromLabel + ' asks to ' + desc + ' — allow? [y/N] ',
          );
        });
        return { allowSwitch: ok, allowSave: ok };
      };
      // Process my inbox: replay/expiry checks, origin auth, exec deferral and per-command consent all
      // live in fleet.processInbox — the same gate the MCP `keyflip_fleet_push` tool calls.
      const outcome = await fleet.processInbox(ctx, b, {
        reconcile: reconcile,
        force: rest.indexOf('--force') !== -1,
        allowSwitch: autoYes,
        allowSave: autoYes,
        consent: !autoYes && !JSON_MODE && process.stdin.isTTY ? askPerson : null,
        // Shown at once: the next command may wait for an answer, and an applied note is never shown again.
        onResult: function (r) {
          if (r.ok) unsaved = true;
          if (JSON_MODE) return;
          print('   ' + (r.ok ? style.ok('✓') : style.dim('•')) + ' inbox: ' + r.applied + ' — ' + r.detail);
        },
      });
      // Here, not only by the lock: that writes no history for a command that ends with an exit code, nor for a note.
      keepHistory();
      if (outcome.inboxError) {
        process.exitCode = 1;
        if (!JSON_MODE) print('   ' + style.warn('⚠') + ' ' + outcome.inboxError);
      }
      if (JSON_MODE)
        jsonOut({
          fleetPush: {
            machine: b.name,
            accounts: status.accounts.length,
            chats: status.chats.length,
            applied: outcome.results,
            inboxError: outcome.inboxError || undefined,
            paired: joins.pinned,
            pending: reconcile.pending,
          },
        });
      return;
    }

    if (sub === 'status') {
      const statuses = fleet.readFleet(ctx, b);
      const nr = fleet.newReplies(ctx, statuses);
      fleet.saveSeen(ctx, nr.snapshot);
      // --json must never leak credentials: project every status through the creds-free view.
      if (JSON_MODE) {
        jsonOut({ fleet: statuses.map(fleet.sanitizeStatus), newReplies: nr.newReplies });
        return;
      }
      if (!statuses.length) {
        print(style.dim('No machines have checked in yet. Run `keyflip fleet push --passphrase-file <f>` on each.'));
        return;
      }
      print(style.bold('Fleet') + ' ' + style.dim('(' + statuses.length + ' machine(s)):'));
      statuses.forEach(function (s) {
        const active = s.accounts.filter(function (a) {
          return a.active;
        })[0];
        const q = active && active.fiveHourPct != null ? ' · ' + Math.round(active.fiveHourPct) + '% 5h' : '';
        const waiting = (s.chats || []).filter(function (c) {
          return c.lastRole === 'user';
        }).length;
        print(
          '  ' +
            style.ok('●') +
            ' ' +
            style.bold(s.name.padEnd(14)) +
            ' ' +
            (s.activeEmail || 'not logged in') +
            q +
            '  ' +
            style.dim(
              s.accounts.length +
                ' acct · ' +
                (s.chats || []).length +
                ' chat' +
                (waiting ? ' · ' + waiting + ' waiting' : '') +
                ' · ' +
                String(s.at).slice(0, 16).replace('T', ' '),
            ),
        );
      });
      if (nr.newReplies.length) {
        print('');
        print(style.ok('✨ New replies since last check:'));
        nr.newReplies.forEach(function (r) {
          print(
            '   ' + style.bold(r.machine) + ' ' + style.dim(r.sessionId.slice(0, 8)) + '  “' + (r.lastText || '') + '”',
          );
        });
        // Opt-in fleet-reply notification (no-op unless configured). send() strips secrets from the
        // payload; carry only machine names + count, never the reply text.
        try {
          await _notify.send(ctx, 'fleet-reply', {
            count: nr.newReplies.length,
            machines: nr.newReplies.map(function (r) {
              return r.machine;
            }),
          });
        } catch (e) {
          /* never block fleet status on notify */
        }
      }
      return;
    }

    if (sub === 'switch') {
      const pos = positionals(rest.slice(1), ['--passphrase-file']);
      const machineArg = pos[0],
        account = pos[1];
      if (!machineArg || !account) return fail('usage: keyflip fleet switch <machine> <account> --passphrase-file <f>');
      const m = resolveMachine(fleet.readFleet(ctx, b), machineArg);
      if (m === 'ambiguous') return fail("'" + machineArg + "' matches more than one machine");
      if (!m) return fail("no fleet machine named '" + machineArg + "' (run `keyflip fleet status`)");
      fleet.publish(ctx, b, {}); // publish our status so the target can TOFU-pin our key and verify us
      const cmd = fleet.queue(ctx, b, m.machineId, { type: 'switch', payload: { account: account } });
      if (JSON_MODE) {
        jsonOut({ queued: { target: m.name, command: cmd } });
        return;
      }
      print(
        style.ok('📨') +
          ' queued a switch → ' +
          style.bold(m.name) +
          ' will move to ' +
          style.bold(account) +
          ' on its next ' +
          style.bold('keyflip fleet push') +
          '.',
      );
      return;
    }

    if (sub === 'send-account') {
      const pos = positionals(rest.slice(1), ['--passphrase-file', '--to', '--from']);
      const account = pos[0];
      const toArg = flagVal(rest, '--to');
      const fromArg = flagVal(rest, '--from');
      if (!account || !toArg)
        return fail(
          'usage: keyflip fleet send-account <account> --to <machine> [--from <machine>] --passphrase-file <f>',
        );
      const statuses = fleet.readFleet(ctx, b);
      const to = resolveMachine(statuses, toArg);
      if (!to || to === 'ambiguous') return fail("no single fleet machine named '" + toArg + "'");
      let acctObj = null;
      if (fromArg) {
        const from = resolveMachine(statuses, fromArg);
        if (!from || from === 'ambiguous') return fail("no single fleet machine named '" + fromArg + "'");
        acctObj = fleet.accountFrom(from, account);
        if (!acctObj)
          return fail(
            "'" +
              fromArg +
              "' has not published account '" +
              account +
              "' with credentials (it must `keyflip fleet push --with-secrets`).",
          );
      } else {
        // ungated: fleet.queue below asks the owner, for this account
        const ex = transfer.buildExport(ctx, { ungated: true }).envelope.accounts.filter(function (a) {
          return a.name === account;
        })[0];
        if (!ex) return fail("no local account '" + account + "' (or its credentials are unreadable).");
        acctObj = ex;
      }
      fleet.publish(ctx, b, {}); // publish our status so the target can TOFU-pin our key and verify us
      const cmd = fleet.queue(ctx, b, to.machineId, { type: 'save-account', payload: { account: acctObj } });
      if (JSON_MODE) {
        jsonOut({ queued: { target: to.name, account: account, command: { id: cmd.id, type: cmd.type } } });
        return;
      }
      print(
        style.ok('📨') +
          ' queued ' +
          style.bold(account) +
          (fromArg ? ' (from ' + fromArg + ')' : '') +
          ' → ' +
          style.bold(to.name) +
          ' will save it on its next ' +
          style.bold('keyflip fleet push') +
          '.',
      );
      return;
    }

    if (sub === 'keys') {
      // Audit the TOFU signing-key store: fingerprints + whether each machine's published key still
      // matches its pin. The one read surface for the origin-auth trust state.
      const statuses = fleet.readFleet(ctx, b);
      const rep = fleet.keyReport(ctx, statuses);
      if (JSON_MODE) {
        jsonOut({ keys: rep });
        return;
      }
      if (!rep.length) {
        print(style.dim('No machine signing keys seen yet. Run `keyflip fleet push` on each machine.'));
        return;
      }
      print(
        style.bold('Fleet signing keys') +
          ' ' +
          style.dim(
            '(pinned via invite/join or `fleet trust` — verify a CHANGED key out-of-band; unpinned = not yet trusted):',
          ),
      );
      rep.forEach(function (r) {
        const mark = r.status === 'ok' ? style.ok('●') : r.status === 'CHANGED' ? style.bad('✗') : style.dim('○');
        print(
          '  ' +
            mark +
            ' ' +
            style.bold(String(r.name).padEnd(14)) +
            ' ' +
            (r.pinned || style.dim('(unpinned)')) +
            '  ' +
            style.dim(r.status) +
            (r.status === 'CHANGED'
              ? '  ' + style.warn('→ `keyflip fleet trust ' + r.machineId + ' --passphrase-file <f>`')
              : ''),
        );
      });
      return;
    }

    if (sub === 'trust') {
      // Re-pin a machine's signing key AFTER a legitimate re-key (the only sanctioned way a pinned key
      // changes). Guarded by consent when the key actually differs from what we pinned before.
      const pos = positionals(rest.slice(1), ['--passphrase-file']);
      const machineArg = pos[0];
      if (!machineArg) return fail('usage: keyflip fleet trust <machine> --passphrase-file <f>');
      const m = resolveMachine(fleet.readFleet(ctx, b), machineArg);
      if (m === 'ambiguous') return fail("'" + machineArg + "' matches more than one machine");
      if (!m) return fail("no fleet machine named '" + machineArg + "' (run `keyflip fleet status`)");
      if (!m.pubKey)
        return fail("'" + m.name + "' has not published a signing key yet (it must `keyflip fleet push`).");
      const known = fleet.knownKeys(ctx);
      const pinned = known[m.machineId];
      if (pinned === m.pubKey) {
        if (!JSON_MODE) print(style.dim('Already trusting ' + m.name + "'s current key — nothing to do."));
        else jsonOut({ trusted: { machine: m.name, changed: false } });
        return;
      }
      if (pinned && !JSON_MODE && process.stdin.isTTY) {
        print(
          style.warn('⚠') +
            ' the pinned key for ' +
            style.bold(m.name) +
            ' has CHANGED. Only re-trust if you KNOW it legitimately re-keyed (a new install / reset). If not, this could be a key-substitution attack via the shared folder.',
        );
        print(
          '   ' +
            style.dim('new key fingerprint: ') +
            style.bold(fleet.fingerprint(m.pubKey)) +
            style.dim('  — verify this out-of-band with ' + m.name + "'s operator before trusting."),
        );
        if (!(await confirm('Re-trust ' + m.name + "'s new key? [y/N] "))) {
          print('Cancelled — the old key stays pinned; commands from ' + m.name + ' remain rejected.');
          return;
        }
      }
      fleet.trustKey(ctx, m.machineId, m.pubKey);
      if (JSON_MODE) {
        jsonOut({ trusted: { machine: m.name, machineId: m.machineId, changed: !!pinned } });
        return;
      }
      print(
        style.ok('✅') +
          ' now trusting ' +
          style.bold(m.name) +
          "'s " +
          (pinned ? 'NEW ' : '') +
          'signing key. Its commands will verify again.',
      );
      return;
    }

    // The way back from a pairing or a trust: neither is in the history, so `undo` does not take it back.
    if (sub === 'untrust') {
      const machineArg = positionals(rest.slice(1), ['--passphrase-file'])[0];
      if (!machineArg) return fail('usage: keyflip fleet untrust <machine> --passphrase-file <f>');
      // The id does for a machine that is no longer in the folder.
      const m = fleet.isPinned(ctx, machineArg)
        ? { machineId: machineArg, name: machineArg }
        : resolveMachine(fleet.readFleet(ctx, b), machineArg);
      if (m === 'ambiguous') return fail("'" + machineArg + "' matches more than one machine");
      if (!m)
        return fail("no fleet machine named '" + machineArg + "' (`keyflip fleet keys` lists them; its id works too)");
      let had;
      try {
        had = await withLock(ctx, function () {
          const was = fleet.untrustKey(ctx, m.machineId);
          if (was) saveHistory(ctx); // an entry of its own, so that `undo` does not take back the change before it
          return was;
        });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) jsonOut({ untrusted: { machine: m.name, machineId: m.machineId, changed: had } });
      else
        print(
          had
            ? style.ok('✅') + ' ' + m.name + ' is no longer trusted: its commands are ignored here.'
            : m.name + ' was not trusted here.',
        );
      return;
    }

    if (sub === 'collect') {
      const statuses = fleet.readFleet(ctx, b);

      const seen = {};
      const toImport = [];
      statuses.forEach(function (s) {
        Object.keys(s.creds || {}).forEach(function (name) {
          if (seen[name]) return;
          seen[name] = 1;
          const a = fleet.accountFrom(s, name);
          if (a) toImport.push(a);
        });
      });
      if (!toImport.length)
        return fail(
          'no accounts published with credentials across the fleet (machines must `keyflip fleet push --with-secrets`).',
        );
      let res;
      try {
        res = await withLock(ctx, function () {
          return transfer.applyImport(
            ctx,
            { format: transfer.FORMAT, version: transfer.VERSION, accounts: toImport },
            { force: rest.indexOf('--force') !== -1 },
          );
        });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ collected: res });
        return;
      }
      print(
        style.ok('✅') +
          ' collected ' +
          res.imported.length +
          ' account(s) from the fleet: ' +
          (res.imported.join(', ') || '(none new)') +
          (res.skipped.length ? style.dim('  (kept: ' + res.skipped.join(', ') + ')') : ''),
      );
      return;
    }

    if (sub === 'panel') {
      const panel = _panel;
      const pi = rest.indexOf('--port');
      const port = pi !== -1 ? parseInt(rest[pi + 1], 10) || 8898 : 8898;
      // The panel is a display surface — strip credentials from every machine before they cross to HTTP.
      const getFleet = function () {
        const statuses = fleet.readFleet(ctx, b);
        const nr = fleet.newReplies(ctx, statuses);
        return { machines: statuses.map(fleet.sanitizeStatus), newReplies: nr.newReplies };
      };
      let h;
      try {
        h = await panel.serveFleet(ctx, { port: port, getFleet: getFleet });
      } catch (e) {
        return fail(
          'could not start the fleet panel: ' +
            (e && e.code === 'EADDRINUSE' ? 'port ' + port + ' in use (try --port N)' : e && e.message),
        );
      }
      print(
        style.ok('✅') +
          ' fleet dashboard on ' +
          style.bold(h.url) +
          '  ' +
          style.dim('(read-only, loopback; Ctrl-C to stop)'),
      );
      if (rest.indexOf('--open') !== -1) {
        const opener = ctx.platform === 'darwin' ? 'open' : ctx.platform === 'win32' ? 'cmd' : 'xdg-open';
        try {
          exec.run(opener, ctx.platform === 'win32' ? ['/c', 'start', h.url] : [h.url]);
        } catch (e) {
          /* ignore */
        }
      }
      await new Promise(function () {
        /* serve until Ctrl-C */
      });
      return;
    }

    return fail(
      'usage: keyflip fleet <init|push|status|switch|send-account|collect|keys|trust|panel> …  (see `keyflip fleet` help)',
    );
  };
}
