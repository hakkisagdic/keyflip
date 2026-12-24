// An invented `warp.sqlite` for the tests of the Warp reader and of `conv pull --app warp`.
import cp from 'child_process';
import fs from 'fs';
import path from 'path';

const WARP_DIR = 'Library/Group Containers/2BBY89MBSN.dev.warp/Library/Application Support/dev.warp.Warp-Stable';
// Where Warp keeps the file on Linux: no container, so it is read in place.
const LINUX_DIR = '.local/state/warp-terminal';
// `Task` messages written by Google's protobuf library from Warp's own task.proto: a root task (a prompt with its
// directory, reasoning, a shell call, an answer) and a child task of a sub-agent.
const ROOT_TASK =
  'CgZyb290LTESF1NsYWNrIGtheW5hxJ/EsW7EsSBla2xlKksKAm0xEjUKH1NsYWNrIGtheW5hxJ/EsW7EsSBkYSBla2xleWVsaW0SEgoQCg4vaG9tZS9kZXYvZGVtb1oGcm9vdC0xcgYI/LC02QYqIAoCbTJyBgj9sLTZBnoSChBnaXpsaSBkw7zFn8O8bmNlKhgKAm0zIgoKAmMxEgQKAmxzcgYI/rC02QYqJQoCbTQaFwoVRWtsZWRpbSwgdGVzdCBrYWxkxLEucgYIhbG02QY=';
const CHILD_TASK = 'CgdjaGlsZC0xEgdhbHQgacWfGggKBnJvb3QtMSoaCgJtNRIUChJhbHQgYWphbsSxbiBpc3RlbWk=';

const q = (o) => "'" + JSON.stringify(o).replace(/'/g, "''") + "'";
const blob = (b64) => "X'" + Buffer.from(b64, 'base64').toString('hex') + "'";
const AT = "'2026-12-24 13:05:10.123456'";

function sql(db, text) {
  return cp.execFileSync('sqlite3', [db], { input: text, encoding: 'utf8' });
}

function seedWarp(h, dir) {
  const db = path.join(h, dir || WARP_DIR, 'warp.sqlite');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  sql(
    db,
    [
      'CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);',
      'CREATE TABLE agent_tasks(id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, task BLOB NOT NULL, last_modified_at TIMESTAMP NOT NULL);',
      'CREATE TABLE ai_queries(id INTEGER PRIMARY KEY NOT NULL, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL);',
      'CREATE TABLE users(id INTEGER PRIMARY KEY, token TEXT);',
      `INSERT INTO agent_conversations VALUES(1,'c-full','{}',${AT}),(2,'c-old',${q({ parent_conversation_id: null, server_conversation_token: 'srv-old' })},${AT}),(3,'c-kid',${q({ parent_conversation_id: 'c-full' })},${AT}),(4,'c-bad','{}',${AT}),(5,'c-empty','{}',${AT}),(6,'c-kids','{}',${AT}),(7,'c-half','{}',${AT});`,
      'ALTER TABLE agent_conversations ADD COLUMN summary TEXT;',
      `INSERT INTO agent_tasks VALUES(1,'c-full','root-1',${blob(ROOT_TASK)},${AT}),(2,'c-full','child-1',${blob(CHILD_TASK)},${AT}),(3,'c-bad','b',X'2AFF01',${AT}),(4,'c-kids','b',X'2AFF01',${AT}),(5,'c-kids','child-1',${blob(CHILD_TASK)},${AT}),(6,'c-half','b',X'2AFF01',${AT}),(7,'c-half','child-1',${blob(CHILD_TASK)},${AT});`,
      `INSERT INTO ai_queries VALUES(1,'e2','c-old','2026-12-24 12:00:02',${q([{ Query: { text: "ikinci: it's fine", context: [] } }])},'/w',${q('Completed')}),(2,'e1','c-old','2026-12-24 12:00:01',${q([{ Query: { text: 'birinci' } }])},'/w','x'),(3,'e3','c-kid','2026-12-24 12:00:03',${q([{ Query: { text: 'çocuk' } }])},NULL,'x'),(4,'e4','c-bad','2026-12-24 12:00:04',${q([{ Query: { text: 'bozuk görev' } }])},NULL,'x'),(5,'e5','c-half','2026-12-24 12:00:05',${q([{ Query: { text: 'kök okunamadı' } }])},NULL,'x');`,
    ].join('\n'),
  );
  return db;
}

// One more conversation, as SQL: a prompt without a task.
function chatSql(id, text) {
  return (
    `INSERT INTO agent_conversations(conversation_id, conversation_data, last_modified_at) VALUES('${id}','{}',${AT});` +
    `INSERT INTO ai_queries(exchange_id, conversation_id, start_ts, input, output_status) VALUES('x-${id}','${id}','2026-12-24 12:30:00',${q([{ Query: { text: text } }])},'x');`
  );
}

export { WARP_DIR, LINUX_DIR, seedWarp, chatSql, sql };
