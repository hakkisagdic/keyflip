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

// { days: [{ path, channel, day }], issues: [{ path, error, unread? }] }. A day in both formats is read from the .jsonl.
// Links are not followed, as in the other sources. `unread`: a folder that could not be read, so a day missing from the
// list may still be there.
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
      if (m && (m[2] === 'jsonl' || !byDay.has(m[1]))) byDay.set(m[1], path.join(dir, f.name));
    });
    byDay.forEach((file, day) => days.push({ path: file, channel: c.name, day: day }));
  });
  return { days: days, issues: issues };
}

// users.json of an export: id -> the name shown in Slack.
function readUsers(file) {
  const out = new Map();
  try {
    if (fs.statSync(file).size > USERS_MAX_BYTES) return out;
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

function rowsOf(input, file) {
  if (/\.json$/i.test(file)) {
    const list = JSON.parse(input);
    if (!Array.isArray(list)) throw new Error('not a Slack export day: ' + path.basename(file) + ' holds no list');
    return list;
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
  // Not "a day without messages": that would take the conversation out of the index.
  if (broken && !out.length) throw new Error('no line of ' + path.basename(file) + ' could be read');
  return out;
}

// The day's messages in time order, in the shape conversations.js normalises.
function parse(ctx, input, file) {
  const me = namesOf(config.get(ctx, 'conv.slackMe'));
  const users = readUsers(path.join(path.dirname(path.dirname(file)), 'users.json'));
  const messages = [];
  rowsOf(input, file).forEach((m) => {
    if (!m || typeof m !== 'object' || (m.subtype && !TALK.has(m.subtype))) return;
    const text = plain(str(m.text, m.metin), users).trim();
    const ts = Number(m.ts);
    if (!text || !Number.isFinite(ts)) return;
    const profile = m.user_profile || {};
    const id = str(m.user, m.bot_id);
    const author = str(m.author, m.yazar, users.get(id), profile.display_name, profile.real_name, m.username, id);
    const thread = str(m.thread_ts, m.kok);
    const mine = me.has(author.toLowerCase()) || (id && me.has(id.toLowerCase()));
    const said = thread && thread !== m.ts ? ' (reply)' : '';
    messages.push({
      role: mine ? 'user' : 'assistant',
      text: mine ? text : (author || 'unknown') + said + ': ' + text,
      ts: ts,
    });
  });
  return messages.sort((a, b) => a.ts - b.ts);
}

export { rootOf, discover, parse };
