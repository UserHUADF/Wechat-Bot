import { DatabaseSync } from 'node:sqlite';

const MESSAGE_FIELDS = `id, text, reply, status, role_identity AS roleIdentity,
  role_tone AS roleTone, created_at AS createdAt, updated_at AS updatedAt,
  elapsed_ms AS elapsedMs, error`;

export function openHistoryStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS received_events (
      event_key TEXT PRIMARY KEY
    ) STRICT;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
      reply TEXT, status TEXT NOT NULL, role_identity TEXT, role_tone TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      elapsed_ms INTEGER, error TEXT, outgoing_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY, text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    ) STRICT;
  `);

  const setSetting = db.prepare(`
    INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const addEvent = db.prepare('INSERT OR IGNORE INTO received_events VALUES (?)');
  const addMessage = db.prepare('INSERT INTO messages(text,status,created_at,updated_at) VALUES (?,?,?,?)');
  const getMessage = db.prepare(`SELECT ${MESSAGE_FIELDS} FROM messages WHERE id = ?`);
  const pageMessages = db.prepare(`
    SELECT ${MESSAGE_FIELDS} FROM messages WHERE id < ? ORDER BY id DESC LIMIT 100
  `);

  function updatePending(status, error, timestamp = Date.now()) {
    db.prepare(`UPDATE messages SET status = ?, error = ?, updated_at = ?
      WHERE status IN ('received', 'generating')`).run(status, error, timestamp);
  }

  updatePending('interrupted', '上次退出前未完成回复。');
  db.prepare(`UPDATE messages SET status = 'unknown', error = ?, updated_at = ?
    WHERE status = 'sending'`).run('上次退出时未收到微信接口结果。', Date.now());

  return {
    get(key) {
      return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
    },
    set(key, value) {
      setSetting.run(key, value);
    },
    ingest(entries, checkpoint) {
      const inserted = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of entries) {
          const { eventKey, text, status, timestamp, error } = entry;
          if (!addEvent.run(eventKey).changes) continue;
          const id = Number(addMessage.run(text, status, timestamp, timestamp).lastInsertRowid);
          if (error) db.prepare('UPDATE messages SET error = ? WHERE id = ?').run(error, id);
          inserted.push({ id, entry });
        }
        if (checkpoint) setSetting.run(checkpoint.key, checkpoint.value);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return inserted;
    },
    message(id) {
      return getMessage.get(id);
    },
    messages(before = Number.MAX_SAFE_INTEGER) {
      return pageMessages.all(before).reverse();
    },
    lastMessageId() {
      return db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages').get().id;
    },
    recent(after, before) {
      return db.prepare(`SELECT text, reply FROM messages
        WHERE id > ? AND id < ? AND status = 'accepted' AND role_tone IS NOT NULL
        ORDER BY id DESC LIMIT 6`).all(after, before);
    },
    beginReply(id, { identity, tone }, timestamp) {
      return db.prepare(`UPDATE messages SET status = 'generating', role_identity = ?,
        role_tone = ?, updated_at = ? WHERE id = ? AND status = 'received'`)
        .run(identity, tone, timestamp, id).changes > 0;
    },
    beginSend(id, reply, outgoingId, timestamp) {
      return db.prepare(`UPDATE messages SET status = 'sending', reply = ?,
        outgoing_id = ?, updated_at = ? WHERE id = ? AND status = 'generating'`)
        .run(reply, outgoingId, timestamp, id).changes > 0;
    },
    complete(id, status, error, startedAt) {
      const timestamp = Date.now();
      db.prepare(`UPDATE messages SET status = ?, error = ?, updated_at = ?, elapsed_ms = ?
        WHERE id = ? AND status IN ('generating', 'sending')`)
        .run(status, error, timestamp, Math.max(0, timestamp - startedAt), id);
    },
    pausePending() {
      updatePending('paused', null);
    },
    interruptPending() {
      updatePending('interrupted', '程序在回复完成前退出。');
    },
    hasSending() {
      return Boolean(db.prepare("SELECT 1 FROM messages WHERE status = 'sending' LIMIT 1").get());
    },
    deleteHistory() {
      db.prepare('DELETE FROM messages').run();
    },
    memories() {
      return db.prepare(`SELECT id,text,enabled,created_at AS createdAt FROM memories ORDER BY id DESC`)
        .all().map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
    },
    addMemory(text) {
      db.prepare('INSERT INTO memories(text,created_at) VALUES (?,?)').run(text, Date.now());
    },
    updateMemory(id, text, enabled) {
      if (!db.prepare('UPDATE memories SET text = ?, enabled = ? WHERE id = ?').run(text, Number(enabled), id).changes) {
        throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
      }
    },
    deleteMemory(id) {
      if (!db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes) {
        throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
      }
    },
    close() {
      db.close();
    },
  };
}
