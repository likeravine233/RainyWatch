// Windows integration test. Uses temporary stand-in executables and never touches an installed copy.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { buildApplyScript } = require('../lib/updater');

if (process.platform !== 'win32') {
  console.log('Windows updater integration test skipped on this platform');
  process.exit(0);
}

const exec = promisify(execFile);
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell/v1.0/powershell.exe');
const tar = path.join(system, 'tar.exe');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-update-fixture-'));
const executable = 'RainyWatch.exe';
const options = { windowsHide: true, timeout: 90000 };

function runPowerShell(script, args = []) {
  return exec(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], options);
}

async function buildFixtures() {
  const compiler = path.join(root, 'fixture.ps1');
  fs.writeFileSync(compiler, [
    'param([string]$Dir)',
    '$ErrorActionPreference = "Stop"',
    `$source = 'using System; using System.IO; class Fixture { static void Main() { File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "launch.txt"), "VERSION"); } }'`,
    "Add-Type -TypeDefinition ($source.Replace('VERSION', 'old')) -OutputAssembly (Join-Path $Dir 'old.exe') -OutputType WindowsApplication",
    "Add-Type -TypeDefinition ($source.Replace('VERSION', 'new')) -OutputAssembly (Join-Path $Dir 'new.exe') -OutputType WindowsApplication",
  ].join('\r\n'));
  await runPowerShell(compiler, [root]);
}

async function checkApply(caseName, isPortable, damaged = false) {
  const tmpDir = path.join(root, caseName);
  const installDir = path.join(tmpDir, "Rainy's 测试目录");
  const cur = path.join(installDir, executable);
  const psPath = path.join(tmpDir, 'apply.ps1');
  fs.mkdirSync(installDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'old.exe'), cur);

  let pkg = path.join(root, 'new.exe');
  if (!isPortable) {
    const payload = path.join(tmpDir, 'payload');
    fs.mkdirSync(payload);
    fs.copyFileSync(pkg, path.join(payload, executable));
    pkg = path.join(tmpDir, 'fixture.zip');
    if (damaged) fs.writeFileSync(pkg, 'incomplete download fixture');
    else await exec(tar, ['-a', '-cf', pkg, '-C', payload, executable], options);
  }

  const script = buildApplyScript({ pid: process.pid, cur, pkg, installDir, isPortable, tmpDir, psPath });
  fs.writeFileSync(psPath, '\ufeff' + script, 'utf8');
  await runPowerShell(psPath);
  const launch = path.join(installDir, 'launch.txt');
  for (let i = 0; i < 100 && !fs.existsSync(launch); i++) await sleep(100);
  assert.equal(fs.readFileSync(launch, 'utf8'), damaged ? 'old' : 'new');
  assert.equal(fs.existsSync(path.join(tmpDir, 'apply-failed.json')), damaged);
  assert.equal(fs.existsSync(psPath), false);
  const log = fs.readFileSync(path.join(tmpDir, 'apply.log'), 'utf8');
  assert.match(log, damaged ? /replace failed after 10 attempts/ : /replace ok at attempt/);
  assert.ok(fs.readFileSync(cur).equals(fs.readFileSync(path.join(root, damaged ? 'old.exe' : 'new.exe'))));
  console.log(caseName + ' passed');
}

async function main() {
  try {
    await buildFixtures();
    const results = await Promise.allSettled([
      checkApply('portable replacement', true),
      checkApply('ZIP replacement', false),
      checkApply('damaged ZIP recovery', false, true),
    ]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
