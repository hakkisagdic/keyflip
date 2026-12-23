// withRollback / withRollbackAsync: readable files are restored, files created
// inside the transaction are removed, and a path that exists but cannot be read
// is never deleted or overwritten by the rollback.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { withRollback, withRollbackAsync } from '../src/txn.js';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kf-txn-'));
}

const boom = new Error('boom');
const canChmod = process.platform !== 'win32' && !(process.getuid && process.getuid() === 0);

const variants = [
  [
    'withRollback',
    (files, fn) => {
      assert.throws(() => withRollback(files, fn), /boom/);
    },
  ],
  [
    'withRollbackAsync',
    async (files, fn) => {
      await assert.rejects(() => withRollbackAsync(files, async () => fn()), /boom/);
    },
  ],
];

for (const [name, run] of variants) {
  test(`${name}: a readable file is restored to its bytes`, async () => {
    const d = tmp();
    try {
      const f = path.join(d, 'a.txt');
      fs.writeFileSync(f, 'original');
      await run([f], () => {
        fs.writeFileSync(f, 'changed');
        throw boom;
      });
      assert.strictEqual(fs.readFileSync(f, 'utf8'), 'original');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test(`${name}: an absent file created inside the transaction is removed`, async () => {
    const d = tmp();
    try {
      const f = path.join(d, 'new.txt');
      await run([f], () => {
        fs.writeFileSync(f, 'made');
        throw boom;
      });
      assert.strictEqual(fs.existsSync(f), false);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test(`${name}: a path under a plain file (ENOTDIR) counts as absent`, async () => {
    const d = tmp();
    try {
      const blocker = path.join(d, 'file');
      fs.writeFileSync(blocker, 'x');
      await run([path.join(blocker, 'child')], () => {
        throw boom;
      });
      assert.strictEqual(fs.readFileSync(blocker, 'utf8'), 'x');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test(`${name}: a directory at a snapshotted path (EISDIR) survives the rollback`, async () => {
    const d = tmp();
    try {
      const dir = path.join(d, 'adir');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'inner'), 'keep');
      await run([dir], () => {
        throw boom;
      });
      assert.strictEqual(fs.statSync(dir).isDirectory(), true);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'inner'), 'utf8'), 'keep');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test(
    `${name}: an unreadable file (mode 000) survives the rollback with its bytes`,
    {
      skip: !canChmod && 'needs POSIX permissions and a non-root user',
    },
    async () => {
      const d = tmp();
      const f = path.join(d, 'secret.txt');
      try {
        fs.writeFileSync(f, 'original');
        fs.chmodSync(f, 0o000);
        await run([f], () => {
          throw boom;
        });
        assert.strictEqual(fs.existsSync(f), true);
        fs.chmodSync(f, 0o600);
        assert.strictEqual(fs.readFileSync(f, 'utf8'), 'original');
      } finally {
        try {
          fs.chmodSync(f, 0o600);
        } catch {
          /* file may not exist */
        }
        fs.rmSync(d, { recursive: true, force: true });
      }
    },
  );
}

test('withRollback returns the function result on success and keeps the changes', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'a.txt');
    fs.writeFileSync(f, 'one');
    const out = withRollback([f], () => {
      fs.writeFileSync(f, 'two');
      return 42;
    });
    assert.strictEqual(out, 42);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'two');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
