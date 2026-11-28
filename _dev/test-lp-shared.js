const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { createSharedLimiter } = require('../lib/lp-shared');

const lightMs = 70, parseMs = 240;
const [mode, dirArg, kinds] = process.argv.slice(2);

async function worker() {
  if (mode === 'crash') {
    const db = new DatabaseSync(path.join(dirArg, 'lp-state.sqlite'));
    db.exec('BEGIN IMMEDIATE; UPDATE limits SET coolUntil = 9999999999999');
    process.on('message', () => {});
    process.send('locked');
    return;
  }
  const limiter = createSharedLimiter(dirArg);
  if (mode === 'waiter') process.send('ready');
  if (mode === 'cooldown') {
    const until = Date.now() + 400;
    await limiter.cooldown(until);
    process.send(until, () => process.disconnect());
    return;
  }
  const rows = [];
  for (const kind of kinds.split(',')) {
    const at = await limiter.acquire(kind, lightMs, parseMs, () => 0);
    rows.push({ kind, at });
  }
  process.send(rows, () => process.disconnect());
}

async function test() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-lp-shared-'));
  const children = [];
  const launch = (mode, kinds = '') => {
    const child = fork(__filename, [mode, dir, kinds], { silent: true, timeout: 10000 });
    child.stderr.pipe(process.stderr, { end: false });
    const done = once(child, 'close');
    children.push({ child, done });
    const data = Promise.race([
      once(child, 'message').then(([value]) => value),
      done.then(([code]) => { throw Error('worker exited before responding: ' + code); }),
    ]);
    return { child, done, data };
  };
  try {
    const seed = Date.now();
    fs.writeFileSync(path.join(dir, 'lp-state.json'), JSON.stringify({ lastParseAt: seed, coolUntil: seed + 120 }));
    const workers = [launch('requests', 'parse,light,parse'), launch('requests', 'light,parse'), launch('requests', 'light,light')];
    const all = (await Promise.all(workers.map(w => w.data))).flat().sort((a, b) => a.at - b.at);
    assert.equal(all.length, 7);
    assert.ok(all[0].at >= seed + 118);
    const assertGaps = (rows, min) => {
      for (let i = 1; i < rows.length; i++) assert.ok(rows[i].at - rows[i - 1].at >= min - 3, JSON.stringify(rows));
    };
    assertGaps(all, lightMs);
    const parse = all.filter(row => row.kind === 'parse');
    assert.ok(parse[0].at >= seed + parseMs - 3);
    assertGaps(parse, parseMs);

    const cooling = launch('cooldown');
    const until = await cooling.data;
    const cooled = launch('requests', 'light');
    assert.ok((await cooled.data)[0].at >= until - 2);

    const holder = launch('crash');
    assert.equal(await holder.data, 'locked');
    const waiter = launch('waiter', 'light');
    assert.equal(await waiter.data, 'ready');
    const completed = Promise.race([
      once(waiter.child, 'message').then(([value]) => value),
      waiter.done.then(([code]) => { throw Error('waiting worker exited before responding: ' + code); }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(waiter.child.exitCode, null);
    holder.child.kill();
    await holder.done;
    assert.equal((await completed).length, 1);
    await Promise.all([...workers, cooling, cooled, waiter].map(w => w.done));
    console.log('Shared limiter timing, cooldown and recovery passed across processes');
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(children.map(({ done }) => done));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

(mode ? worker() : test()).catch(error => { console.error(error); process.exit(1); });
