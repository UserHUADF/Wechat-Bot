import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openHistoryStore } from './history-store.mjs';

test('手动记忆只能由所属账号读写，自动记忆的查重与删除也按账号隔离', (t) => {
  const store = openHistoryStore(':memory:');
  t.after(() => store.close());
  const habit = { text: '我每周末跑步', category: 'habit' };
  store.addMemory(habit.text, 'a');
  const [manual] = store.memories('a');
  assert.equal(manual.source, 'manual');
  for (const owner of ['b', null]) {
    assert.deepEqual(store.memories(owner), []);
    assert.throws(() => store.updateMemory(manual.id, '改动', true, owner), { status: 404 });
    assert.throws(() => store.deleteMemory(manual.id, owner), { status: 404 });
  }
  assert.equal(store.addAutomaticMemory('a', habit), false);
  assert.equal(store.addAutomaticMemory('b', habit), true);
  const [automatic] = store.memories('b');
  assert.equal(automatic.source, 'automatic');
  assert.throws(() => store.deleteMemory(automatic.id, 'a'), { status: 404 });
  store.deleteMemory(automatic.id, 'b');
  assert.equal(store.addAutomaticMemory('b', habit), false);
  store.updateMemory(manual.id, '新习惯', false, 'a');
  assert.equal(store.memories('a')[0].enabled, false);
  store.deleteMemory(manual.id, 'a');
  assert.equal(store.addAutomaticMemory('a', habit), true);
});

test('未绑定或演示模式可以编辑记忆，首次绑定后记忆不会随换绑迁移', (t) => {
  const store = openHistoryStore(':memory:');
  t.after(() => store.close());
  store.addMemory('未绑定');
  const [{ id }] = store.memories();
  store.updateMemory(id, '已编辑', true);
  assert.equal(store.memories()[0].text, '已编辑');
  store.bindMemoryOwner('a');
  store.bindMemoryOwner('b', 'a');
  assert.deepEqual(store.memories(), []);
  assert.deepEqual(store.memories('b'), []);
  assert.equal(store.memories('a')[0].text, '已编辑');
});

test('旧版未区分账号的手动记忆迁移给原账号，换绑和重启不会改属', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-memory-migration-'));
  let store;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'test.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO settings VALUES ('context-owner', 'a');
    CREATE TABLE memories(id INTEGER PRIMARY KEY, text TEXT, enabled INTEGER, created_at INTEGER);
    INSERT INTO memories VALUES (7, '旧记忆', 0, 42);
  `);
  old.close();
  store = openHistoryStore(file);
  assert.deepEqual(store.memories(), []);
  store.bindMemoryOwner('b', 'a');
  store.set('context-owner', 'b');
  store.addMemory('新账号记忆', 'b');
  store.close();
  store = openHistoryStore(file);
  store.bindMemoryOwner('b');
  assert.deepEqual(store.memories('a'), [
    { id: 7, text: '旧记忆', enabled: false, createdAt: 42, source: 'manual', category: null },
  ]);
  assert.deepEqual(store.memories('b').map(({ text }) => text), ['新账号记忆']);
});
