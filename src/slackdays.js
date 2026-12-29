// Read-only reader for a folder of Slack days, so `keyflip conv index` can search what was said there next to the
// agent chats (FAB-5354). keyflip never talks to Slack: `conv.slackDir` names a folder something else fills.
//
//   <folder>/<channel>/YYYY-MM-DD.json    Slack's own export: an array of messages; users.json beside the channels
//   <folder>/<channel>/YYYY-MM-DD.jsonl   an archive script's file: one message per line
//
// One conversation per channel and day. Field names: ts; author, yazar, user or username; text or metin; thread_ts or kok
// (the message a reply answers). Off while `conv.slackDir` is empty.
//
// Who said it: an author named in `conv.slackMe` is you (role user, so `--mine` finds it). Everyone else, people and bots
// alike, is `<author>: <text>` in the other role: what someone else wrote in a channel is never taken for your words.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as config from './config.js';
import * as _images from './convimages.js';

const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.(jsonl|json)$/;
const USERS_MAX_BYTES = 32 * 1024 * 1024;
// Rows about the channel itself (joined, left, topic changed) are not talk. These subtypes are.
const TALK = new Set(['bot_message', 'file_share', 'me_message', 'thread_broadcast']);

function rootOf(ctx) {
  const raw = ctx && ctx.configDir ? config.get(ctx, 'conv.slackDir') : '';
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const home = (ctx && ctx.home) || os.homedir();
  return s === '~' ? home : s.startsWith('~/') ? path.join(home, s.slice(2)) : s;
}

function namesOf(v) {
  return new Set(
    String(v || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

// Does the file give a message now? One that cannot be read gives none.
function hasMessage(file) {
  try {
    return rowsOf(fs.readFileSync(file, 'utf8'), file).rows.some(isMessage);
  } catch {
    return false;
  }
}

// { days: [{ path, channel, day, passedOver? }], issues: [{ path, error, unread? }] }. A day in both formats is read
// from the .jsonl, unless only the .json gives messages: `passedOver` then names the .jsonl. Links are not followed, as
// in the other sources. `unread`: a folder that could not be read, so a day missing from the list may still be there.
function discover(ctx) {
  const root = rootOf(ctx);
  if (!root) return { days: [], issues: [] };
  if (!path.isAbsolute(root))
    return { days: [], issues: [{ path: root, error: 'conv.slackDir is not an absolute path' }] };
  let channels;
  try {
    channels = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return {
      days: [],
      issues: [{ path: root, error: 'conv.slackDir cannot be read: ' + ((e && e.code) || e), unread: true }],
    };
  }
  const days = [];
  const issues = [];
  channels.forEach((c) => {
    if (!c.isDirectory() || c.name.startsWith('.')) return;
    const dir = path.join(root, c.name);
    let files;
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      issues.push({ path: dir, error: 'cannot be read: ' + ((e && e.code) || e), unread: true });
      return;
    }
    const byDay = new Map();
    files.forEach((f) => {
      const m = f.isFile() ? DAY_RE.exec(f.name) : null;
      if (!m) return;
      byDay.set(m[1], Object.assign(byDay.get(m[1]) || {}, { [m[2]]: path.join(dir, f.name) }));
    });
    byDay.forEach((file, day) => {
      const over = !!file.jsonl && !!file.json && !hasMessage(file.jsonl) && hasMessage(file.json);
      const d = { path: over ? file.json : file.jsonl || file.json, channel: c.name, day: day };
      if (over) d.passedOver = file.jsonl;
      days.push(d);
    });
  });
  return { days: days, issues: issues };
}

// users.json of an export: id -> the name shown in Slack. Only a regular file is opened, never a link.
function readUsers(file) {
  const out = new Map();
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > USERS_MAX_BYTES) return out;
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    (Array.isArray(list) ? list : []).forEach((u) => {
      const p = (u && u.profile) || {};
      const name = p.display_name || p.real_name || (u && (u.real_name || u.name));
      if (u && typeof u.id === 'string' && typeof name === 'string') out.set(u.id, name);
    });
  } catch {
    /* no users.json: ids stay ids */
  }
  return out;
}

function str(...values) {
  return values.find((v) => typeof v === 'string' && v.trim()) || '';
}

// The files of a message. Slack gives a name, a type and a link; an export tool can have the file itself beside the days,
// and then it is kept. `root` holds the channels, `dir` is this one.
function filesOf(m, root, dir) {
  return (Array.isArray(m.files) ? m.files : [])
    .filter((f) => f && typeof f === 'object' && f.mode !== 'tombstone' && str(f.name, f.title))
    .map((f) => {
      const name = path.basename(str(f.name, f.title));
      const id = path.basename(str(f.id));
      const places = [
        str(f.path) && path.resolve(root || '', str(f.path)),
        id && path.join(root || '', '__uploads', id, name),
        id && path.join(dir || '', 'attachments', id + '-' + name),
      ].filter(Boolean);
      return { name: name, mimetype: str(f.mimetype), path: root && places.find((p) => fs.existsSync(p)) };
    });
}

// Slack's markup as plain text. An archive that did this already comes out unchanged.
function plain(text, users) {
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => '@' + (users.get(id) || label || id))
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<((?:https?|mailto):[^|>\s]+)\|([^>]*)>/g, '$2 ($1)')
    .replace(/<((?:https?|mailto):[^|>\s]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// { rows, broken }: `broken` counts the lines that are no JSON.
function rowsOf(input, file) {
  if (/\.json$/i.test(file)) {
    const list = JSON.parse(input);
    if (!Array.isArray(list)) throw new Error('not a Slack export day: ' + path.basename(file) + ' holds no list');
    return { rows: list, broken: 0 };
  }
  const out = [];
  let broken = 0;
  input.split('\n').forEach((line) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      broken++; // a line still being written
    }
  });
  return { rows: out, broken: broken };
}

// Is this row something a person or a bot said, with a text and a time?
function isMessage(m) {
  if (!m || typeof m !== 'object' || (m.subtype && !TALK.has(m.subtype))) return false;
  return (!!str(m.text, m.metin) || filesOf(m).length > 0) && Number.isFinite(Number(m.ts));
}

function noMessage(file) {
  return 'no line of ' + path.basename(file) + ' could be read as a message';
}

// `<author>: <text>` of a message that is not yours. The index tells who spoke by a `User: ` or `Assistant: ` after a
// blank line (convmine.js), so a part of the message that opens like that follows without the blank line. The label is
// optional in the expression, so a long run of line ends is matched once and not tried again from each of them.
const BLANK_LINES = /(?:\r?\n){2,}((?:User|Assistant): )?/g;
function quoted(author, text) {
  return (author + ': ' + text).replace(BLANK_LINES, (run, label) => (label ? '\n' + label : run));
}

// The day's messages in time order, in the shape conversations.js normalises. `warnings` gets a note when lines could
// not be read.
function parse(ctx, input, file, warnings) {
  const me = namesOf(config.get(ctx, 'conv.slackMe'));
  const dir = path.dirname(file);
  const root = path.dirname(dir);
  const users = readUsers(path.join(root, 'users.json'));
  const messages = [];
  const { rows, broken } = rowsOf(input, file);
  rows.forEach((m) => {
    if (!isMessage(m)) return;
    const said = plain(str(m.text, m.metin), users).trim();
    const images = _images.attached(filesOf(m, root, dir), { roots: [root] });
    const text = _images.withLabels(said, images);
    const profile = m.user_profile || {};
    const id = str(m.user, m.bot_id);
    const author = str(m.author, m.yazar, users.get(id), profile.display_name, profile.real_name, m.username, id);
    const thread = str(m.thread_ts, m.kok);
    const mine = me.has(author.toLowerCase()) || (id && me.has(id.toLowerCase()));
    const reply = thread && thread !== m.ts ? ' (reply)' : '';
    messages.push({
      role: mine ? 'user' : 'assistant',
      text: mine ? text : quoted((author || 'unknown') + reply, text),
      ts: Number(m.ts),
      ...(images.length ? { images: images } : {}),
    });
  });
  // Whatever the reason, not "a day without messages": that would take the conversation out of the index.
  if (!messages.length) throw new Error(noMessage(file));
  if (broken && warnings) warnings.push({ path: file, error: 'skipped ' + broken + ' line(s) that could not be read' });
  return messages.sort((a, b) => a.ts - b.ts);
}

export { rootOf, discover, parse, noMessage };
