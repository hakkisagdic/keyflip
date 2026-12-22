// MCP tools for the runner, the ledger and `keyflip state` — for agents in any tool. The four reads need
// no confirmation; starting or stopping a job requires confirm=true, like keyflip_switch.
import * as runner from './runner.js';
import * as ledger from './ledger.js';
import * as kfstate from './kfstate.js';
import * as pace from './pace.js';
import * as slowlog from './slowlog.js';

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const MUT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

function needConfirm(args) {
  if (!args || args.confirm !== true)
    throw new Error('confirmation required: ask the user first, then call again with confirm=true');
}

function detachResult(ctx, rec, extra) {
  return Object.assign(
    {
      job: rec,
    },
    extra || {},
    {
      detached: true,
      recordPath: runner.jobFile(ctx, rec.id),
      queuePath: runner.queueFile(ctx, rec.id),
    },
    rec && rec.runnerPid === null
      ? {
          runnerAlive: rec.runnerAlive === null ? null : false,
          warning: rec.runnerAlive === null ? runner.RUNNER_UNVERIFIED_MESSAGE : runner.RUNNER_DOWN_MESSAGE,
        }
      : {},
  );
}

const mcpTools = [
  {
    name: 'keyflip_state',
    title: 'What is going on now',
    description:
      'One read-only answer to "what is going on now": the active account per tool and surface, the keyflip job runner and its running jobs with their critical sections (a switch must wait for those), how long passes of the runner take and how late its event loop runs (runnerLoop), any pending desktop switch with its step and the reason it waits, the last 20 ledger events, and the login-health snapshot. Ask this before proposing or performing an account switch.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: RO,
    run: async function (ctx) {
      return kfstate.state(ctx);
    },
  },
  {
    name: 'keyflip_pace',
    title: 'Pace the Claude accounts',
    description:
      'The pacing model: per saved Claude account the weekly % used and left, hours to reset, burn per hour (from the usage history; null when unknown, never guessed), the safe rate per hour, and the recommendation (take more, normal, slow down, rest, unknown). Also which account takes the next `keyflip run --account auto` job and where the desktop app should be (a recommendation only). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        cached: { type: 'boolean', description: 'Use only the cached readings (no network).' },
        model: { type: 'string', description: 'Also hold the model pool (weekly:<model>) against the stop.' },
      },
      additionalProperties: false,
    },
    annotations: RO,
    run: async function (ctx, args) {
      args = args || {};
      return pace.pace(ctx, { cached: args.cached === true, model: args.model });
    },
  },
  {
    name: 'keyflip_run_list',
    title: 'List runner jobs',
    description:
      'Jobs started with `keyflip run --owner <tool>:<name> -- <cmd>` (long jobs that run under the keyflip runner, outside every agent app): owner, tool, label, pid, process group, start time, cwd, command, critical state and exit code. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Owner "<tool>:<name>", or just its tool or name part.' },
        tool: { type: 'string', enum: runner.TOOLS, description: 'Only jobs of this tool.' },
        running: { type: 'boolean', description: 'Only queued/running jobs.' },
        all: { type: 'boolean', description: 'Include finished records in jobs-done.' },
        archive: { type: 'boolean', description: 'Include jobs-done and older finished records in jobs-archive.' },
      },
      additionalProperties: false,
    },
    annotations: RO,
    run: async function (ctx, args) {
      args = args || {};
      const timing = slowlog.start(ctx, 'run', 'list');
      try {
        timing.step('records');
        let records;
        const missing = [];
        const jobs = runner.list(
          ctx,
          {
            owner: args.owner,
            tool: args.tool,
            running: args.running === true,
            all: args.all === true,
            archive: args.archive === true,
            fast: true,
          },
          {
            slowlog: timing,
            onUnreadable: (message) => missing.push(message),
            onRecords: (rows) => {
              records = rows;
            },
          },
        );
        const state = runner.runnerState(ctx, { fast: true, records });
        timing.step('output');
        return missing.length ? { runner: state, jobs, unreadable: missing } : { runner: state, jobs };
      } finally {
        timing.finish();
      }
    },
  },
  {
    name: 'keyflip_run_status',
    title: 'One runner job',
    description:
      'One runner job by id, with its critical state (flag, self-declared, or a held critical lock). Read-only.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Job id (from keyflip_run_list).' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: RO,
    run: async function (ctx, args) {
      return { job: runner.status(ctx, String(args.id)) };
    },
  },
  {
    name: 'keyflip_ledger_query',
    title: 'Query the keyflip ledger',
    description:
      'The append-only record of what keyflip did: job.start/exit/stop/critical.*, switch.request/wait/quit/swap/open/verify/fail, account.capture/refresh, autoswitch.tick. Each event: ts, kind, tool, account (a slug, never an email), surface, owner, job_id, pid, result, reason. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'e.g. "2h", "30m", "7d" or an ISO date.' },
        until: { type: 'string', description: 'Same forms as since.' },
        tool: { type: 'string' },
        kind: { type: 'string', description: 'A kind (job.start) or a family (job, switch).' },
        owner: { type: 'string' },
        account: { type: 'string' },
        job: { type: 'string', description: 'A job id.' },
        limit: { type: 'number', description: 'Newest N events (default 200).' },
      },
      additionalProperties: false,
    },
    annotations: RO,
    run: async function (ctx, args) {
      args = args || {};
      return {
        events: ledger.query(ctx, {
          since: args.since,
          until: args.until,
          tool: args.tool,
          kind: args.kind,
          owner: args.owner,
          account: args.account,
          job: args.job,
          limit: args.limit === undefined ? 200 : args.limit,
        }),
      };
    },
  },
  {
    name: 'keyflip_run_start',
    title: 'Start a runner job',
    description:
      'Run a command under the keyflip runner, outside every agent app, so it survives the app quitting (an account switch closes the desktop apps). Use it for any background job over 5 minutes and for any push or merge done under a lock. Returns the job id at once. The runner must be serving (keyflip run install). Ask the user first, then set confirm=true.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: '"<tool>:<session-or-name>", tool one of: ' + runner.TOOLS.join(', ') },
        command: { type: 'array', items: { type: 'string' }, description: 'argv: program first, no shell.' },
        cwd: { type: 'string', description: 'Absolute working directory.' },
        label: { type: 'string' },
        log: { type: 'string', description: 'Log file (default: the runner keeps one per job).' },
        critical: { type: 'boolean', description: 'The whole job is a critical section.' },
        criticalLock: {
          type: 'string',
          description: 'A lock file: while it exists and was made by this job, the job is in a critical section.',
        },
        account: {
          type: 'string',
          description:
            'Run a headless Claude Code job on this saved account ("auto": the pacing model picks), in that account\'s own config directory; nothing is switched. owner may then be omitted.',
        },
        model: { type: 'string', description: 'With account: also hold that model pool against the stop.' },
        mcp: {
          type: 'string',
          description:
            'Name of an MCP set (keyflip mcpreg set): the agent sees only those servers. The command must be claude, codex or gemini itself.',
        },
        light: {
          type: 'boolean',
          description:
            'Light job (waiter/watcher using no CPU): starts at once and does not count against runner.maxJobs.',
        },
        priority: {
          type: 'string',
          enum: runner.PRIORITIES,
          description: 'Queue priority when runner.maxJobs is full: high, normal (default), or low.',
        },
        reason: {
          type: 'string',
          description:
            'Why this priority was chosen (required when priority is "high"; optional for normal/low; single-line, max 200 chars).',
        },
        detach: {
          type: 'boolean',
          description:
            'Return as soon as the request is durable in the queue without waiting for the runner to take it.',
        },
        confirm: { type: 'boolean', description: 'Must be true — set it only after the user has agreed.' },
      },
      required: ['command', 'confirm'],
      additionalProperties: false,
    },
    annotations: MUT,
    run: async function (ctx, args) {
      needConfirm(args);
      if (!args.cwd) throw new Error('cwd is required from an MCP call (the server runs in its own directory)');
      const detach = args.detach === true;
      if (args.account) {
        const runnercli = await import('./runnercli.js');
        const r = await runnercli.startOnAccount(
          ctx,
          {
            account: String(args.account),
            owner: args.owner,
            cwd: args.cwd,
            label: args.label,
            log: args.log,
            critical: args.critical === true,
            'critical-lock': args.criticalLock,
            model: args.model,
            mcp: args.mcp,
            light: args.light === true,
            priority: args.priority,
            reason: args.reason,
            detach: detach,
          },
          (args.command || []).map(String),
          {},
        );
        if (detach) return detachResult(ctx, r.job, { account: r.account, reason: r.reason });
        return { job: r.job, account: r.account, reason: r.reason };
      }
      if (!args.owner) throw new Error('owner is required (or give account)');
      const rec = await runner.submit(ctx, {
        owner: args.owner,
        cmd: args.command,
        cwd: args.cwd,
        label: args.label,
        log: args.log,
        critical: args.critical === true,
        criticalLock: args.criticalLock,
        mcpSet: args.mcp,
        light: args.light === true,
        priority: args.priority,
        reason: args.reason,
        detach: detach,
      });
      if (detach) return detachResult(ctx, rec);
      return { job: rec };
    },
  },
  {
    name: 'keyflip_run_stop',
    title: 'Stop a runner job',
    description:
      'Stop one runner job: SIGTERM to the process group recorded at its start (nothing is matched by name), then SIGKILL after the grace period. Ask the user first, then set confirm=true.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        graceSeconds: { type: 'number', description: 'Wait before SIGKILL (default 5).' },
        confirm: { type: 'boolean', description: 'Must be true — set it only after the user has agreed.' },
      },
      required: ['id', 'confirm'],
      additionalProperties: false,
    },
    annotations: MUT,
    run: async function (ctx, args) {
      needConfirm(args);
      return runner.stop(ctx, String(args.id), {
        graceMs: typeof args.graceSeconds === 'number' ? args.graceSeconds * 1000 : undefined,
        by: 'mcp',
      });
    },
  },
  {
    name: 'keyflip_run_prio',
    title: 'Change a waiting runner job priority',
    description:
      'Change the queue priority (high, normal, low) of a waiting or queued runner job. High priority requires a non-empty reason. Refused for running or finished jobs. Ask the user first, then set confirm=true.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Job id (from keyflip_run_list).' },
        priority: { type: 'string', enum: runner.PRIORITIES, description: 'New queue priority: high, normal, or low.' },
        by: {
          type: 'string',
          description: 'Optional actor label (e.g. "<tool>:<name>"). Defaults to KEYFLIP_RUN_OWNER or the job owner.',
        },
        reason: {
          type: 'string',
          description:
            'Why this priority was chosen (required when priority is "high"; optional for normal/low; single-line, max 200 chars).',
        },
        confirm: { type: 'boolean', description: 'Must be true — set it only after the user has agreed.' },
      },
      required: ['id', 'priority', 'confirm'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async function (ctx, args) {
      needConfirm(args);
      return runner.prio(ctx, String(args.id), args.priority, { by: args.by, reason: args.reason });
    },
  },
];

export { mcpTools };
