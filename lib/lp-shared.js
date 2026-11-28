const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const timestamp = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const busy = error => error.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255);

function createSharedLimiter(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'lp-state.sqlite'));
  let read, write;

  async function transact(update) {
    const deadline = performance.now() + 15000;
    for (;;) {
      let active = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        active = true;
        if (!read) {
          db.exec('CREATE TABLE IF NOT EXISTS limits (id INTEGER PRIMARY KEY, lastReqAt INTEGER, lastParseAt INTEGER, coolUntil INTEGER)');
        }
        const select = read || db.prepare('SELECT lastReqAt, lastParseAt, coolUntil FROM limits WHERE id = 1');
        const replace = write || db.prepare('INSERT OR REPLACE INTO limits VALUES (1, ?, ?, ?)');
        const st = select.get() || readLegacy();
        const result = update(st);
        if (result.state) {
          const s = result.state;
          replace.run(s.lastReqAt, s.lastParseAt, s.coolUntil);
        }
        db.exec('COMMIT');
        read = select;
        write = replace;
        return result;
      } catch (error) {
        if (active) db.exec('ROLLBACK');
        if (!busy(error) || performance.now() >= deadline) throw error;
        await sleep(25);
      }
    }
  }

  function readLegacy() {
    let st = {};
    try { st = JSON.parse(fs.readFileSync(path.join(dir, 'lp-state.json'), 'utf8')) || {}; } catch { }
    return {
      lastReqAt: timestamp(st.lastReqAt),
      lastParseAt: timestamp(st.lastParseAt),
      coolUntil: timestamp(st.coolUntil),
    };
  }

  return {
    async acquire(kind, lightMs, parseMs, localCooldown) {
      for (;;) {
        const { wait, grantedAt } = await transact(st => {
          const now = Date.now();
          const wait = Math.max(st.lastReqAt + lightMs, st.coolUntil, localCooldown(),
            kind === 'parse' ? st.lastParseAt + parseMs : 0) - now;
          if (wait > 0) return { wait };
          return { wait: 0, grantedAt: now, state: { ...st, lastReqAt: now, lastParseAt: kind === 'parse' ? now : st.lastParseAt } };
        });
        if (!wait) return grantedAt;
        // 释放数据库锁后再等。恢复后重查，避免睡眠或 429 令预约失效。
        await sleep(Math.min(wait, 1000));
      }
    },
    cooldown: until => transact(st => ({ state: { ...st, coolUntil: Math.max(st.coolUntil, until) } })),
  };
}

module.exports = { createSharedLimiter };
