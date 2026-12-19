import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MESSAGE_FIELDS = `id, text, reply, status, role_identity AS roleIdentity,
  role_tone AS roleTone, role_traits AS roleTraits, created_at AS createdAt, updated_at AS updatedAt,
  elapsed_ms AS elapsedMs, error`;

function memoryFingerprint(text) {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '');
  return normalized ? createHash('sha256').update(normalized).digest('hex') : null;
}

export function acquireInstanceLock(file) {
  // Acquire the lease before startup recovery can mark another instance's replies interrupted.
  const lock = new DatabaseSync(file === ':memory:' ? file : file + '.lock');
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5) {
      throw Object.assign(new Error('该数据目录已有微信助手在运行，请先退出原实例。'), { code: 'ALREADY_RUNNING' });
    }
    throw error;
  }
}

export function openHistoryStore(file) {
  const lock = acquireInstanceLock(file);
  let db;
  try {
    db = new DatabaseSync(file);
    return initialize(db, lock);
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
}

function initialize(db, lock) {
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
      reply TEXT, status TEXT NOT NULL, role_identity TEXT, role_tone TEXT, role_traits TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      elapsed_ms INTEGER, error TEXT, outgoing_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY, text TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
      manual_owner TEXT, auto_owner TEXT, auto_fingerprint TEXT, category TEXT, auto_user_modified INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS forgotten_automatic_memories (
      owner TEXT NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY (owner, fingerprint)
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(messages)').all().some(({ name }) => name === 'role_traits')) {
    db.exec('ALTER TABLE messages ADD COLUMN role_traits TEXT');
  }

  function writeTransaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  writeTransaction(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(memories)').all().map(({ name }) => name));
    for (const [name, type] of [
      ['manual_owner', 'TEXT'], ['auto_owner', 'TEXT'], ['auto_fingerprint', 'TEXT'], ['category', 'TEXT'], ['auto_user_modified', 'INTEGER'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${type}`);
    }
    if (!columns.has('manual_owner')) {
      db.exec(`UPDATE memories SET manual_owner = (SELECT value FROM settings WHERE key = 'context-owner')
        WHERE auto_owner IS NULL`);
    }
  });

  const setSetting = db.prepare(`
    INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const addEvent = db.prepare('INSERT OR IGNORE INTO received_events VALUES (?)');
  const addMessage = db.prepare('INSERT INTO messages(text,status,created_at,updated_at) VALUES (?,?,?,?)');
  const getMessage = db.prepare(`SELECT ${MESSAGE_FIELDS} FROM messages WHERE id = ?`);
  const pageMessages = db.prepare(`
    SELECT ${MESSAGE_FIELDS} FROM messages WHERE id < ? ORDER BY id DESC LIMIT 100
  `);
  const visibleMemories = db.prepare(`
    SELECT id,text,enabled,created_at AS createdAt,category,auto_fingerprint AS fingerprint,
      CASE WHEN auto_owner IS NULL THEN 'manual' ELSE 'automatic' END AS source
    FROM memories WHERE COALESCE(auto_owner, manual_owner) IS ? ORDER BY id DESC
  `);
  const forgottenMemory = db.prepare(`SELECT 1 FROM forgotten_automatic_memories
    WHERE owner = ? AND fingerprint = ?`);
  const rememberDeletion = db.prepare(`INSERT OR IGNORE INTO forgotten_automatic_memories
    (owner, fingerprint) VALUES (?, ?)`);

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
    beginReply(id, { identity, tone, traits }, timestamp) {
      return db.prepare(`UPDATE messages SET status = 'generating', role_identity = ?,
        role_tone = ?, role_traits = ?, updated_at = ? WHERE id = ? AND status = 'received'`)
        .run(identity, tone, traits || null, timestamp, id).changes > 0;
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
    memories(ownerHash = null) {
      return visibleMemories.all(ownerHash)
        .map(({ fingerprint, ...row }) => ({ ...row, enabled: Boolean(row.enabled) }));
    },
    bindMemoryOwner(ownerHash, previousOwnerHash) {
      db.prepare(`UPDATE memories SET manual_owner = ? WHERE manual_owner IS NULL AND auto_owner IS NULL`)
        .run(previousOwnerHash ?? ownerHash);
    },
    addMemory(text, ownerHash = null) {
      db.prepare('INSERT INTO memories(text,created_at,manual_owner) VALUES (?,?,?)').run(text, Date.now(), ownerHash);
    },
    addAutomaticMemory(ownerHash, { text, category, enabled = true }) {
      const fingerprint = memoryFingerprint(text);
      if (!ownerHash || !fingerprint) return false;
      return writeTransaction(() => {
        if (forgottenMemory.get(ownerHash, fingerprint)) return false;
        if (visibleMemories.all(ownerHash).some((row) =>
          row.fingerprint === fingerprint || memoryFingerprint(row.text) === fingerprint)) return false;
        if (category === 'address' && enabled) {
          db.prepare(`UPDATE memories SET enabled = 0 WHERE auto_owner = ? AND category = 'address'
            AND auto_user_modified IS NULL AND enabled = 1`).run(ownerHash);
        }
        db.prepare(`INSERT INTO memories(text, enabled, created_at, auto_owner, auto_fingerprint, category)
          VALUES (?,?,?,?,?,?)`).run(text, Number(enabled), Date.now(), ownerHash, fingerprint, category ?? null);
        return true;
      });
    },
    updateMemory(id, text, enabled, ownerHash = null) {
      if (!db.prepare(`UPDATE memories SET text = ?, enabled = ?,
        auto_user_modified = CASE WHEN auto_owner IS NOT NULL THEN 1 END
        WHERE id = ? AND COALESCE(auto_owner, manual_owner) IS ?`).run(text, Number(enabled), id, ownerHash).changes) {
        throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
      }
    },
    deleteMemory(id, ownerHash = null) {
      writeTransaction(() => {
        const memory = db.prepare(`DELETE FROM memories WHERE id = ? AND COALESCE(auto_owner, manual_owner) IS ?
          RETURNING text, auto_fingerprint AS fingerprint`).get(id, ownerHash);
        if (!memory) throw Object.assign(new Error('找不到这条记忆。'), { status: 404 });
        if (memory.fingerprint) {
          rememberDeletion.run(ownerHash, memory.fingerprint);
          const editedFingerprint = memoryFingerprint(memory.text);
          if (editedFingerprint && editedFingerprint !== memory.fingerprint) {
            rememberDeletion.run(ownerHash, editedFingerprint);
          }
        }
      });
    },
    close() {
      db.close();
      lock.close();
    },
  };
}
