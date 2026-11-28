// 更新检测(GitHub Releases) + 一键更新(应用内下载 → SHA256 校验 → 退出后由助手脚本换文件并重启)
// 从 main.js 拆出:对外行为不变,主进程依赖(win/store/mouseLocked/ui/pushData)经 createUpdater 注入
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { netFetch } = require('./fetcher');

// ---------- 更新检测(GitHub Releases) ----------
// release 说明首行约定为「中文代号|寄语」,是版本代号/寄语的在线通道:复用 releases/latest
// 的既有响应解析,零新增请求;解析失败静默回退应用内 RELEASE_NOTES,不发版也能修订文案
function parseRelNotes(body) {
  const line = String(body || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const m = line.match(/^([^|\n]{1,24})\|(.{1,200})$/);
  return m ? { code: m[1].trim(), quote: m[2].trim() } : null;
}
const verNums = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
function newerVer(a, b) { // a 是否比 b 新(三段数字逐段比)
  const x = verNums(a), y = verNums(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// ---------- 一键更新落盘助手脚本(PowerShell,纯函数便于测试) ----------
// 生成 apply.ps1 文本:等安装目录进程退净 → 重试式替换 → 成功才启新版,失败回启旧版并留标记文件。
// 每步写 apply.log(时间戳+错误原文)——上一代脚本无任何可观测性,静默死于中途无法定位
function buildApplyScript({ pid, cur, pkg, installDir, isPortable, tmpDir, psPath }) {
  const q = (s) => String(s).replace(/'/g, "''");
  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$cur = '${q(cur)}'`,
    `$log = '${q(path.join(tmpDir, 'apply.log'))}'`,
    `$marker = '${q(path.join(tmpDir, 'apply-failed.json'))}'`,
    `function L($m) { try { Add-Content -LiteralPath $log -Value ("{0:yyyy-MM-dd HH:mm:ss.fff} {1}" -f (Get-Date), $m) -Encoding UTF8 } catch {} }`,
    'function PathOf($p) { try { $p.Path } catch { $null } }', // 系统进程的 Path 可能抛访问拒绝,Stop 偏好下不能让它终止等待循环
    'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue', // 父进程若带着该变量退出,新 exe 会以裸 Node 模式秒退
    `L "apply start (app pid ${pid}): $cur"`,
    'try {',
    // 主进程退出≠文件锁释放:渲染/GPU 子进程、EDR 扫描都可能滞后;按可执行路径等,最多 30s
    '  $deadline = (Get-Date).AddSeconds(30)',
    '  do {',
    '    Start-Sleep -Milliseconds 500',
    isPortable
      ? '    $busy = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $p = PathOf $_; $p -and $p -ieq $cur })'
      : `    $busy = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $p = PathOf $_; $p -and $p.StartsWith('${q(installDir)}\\', [StringComparison]::OrdinalIgnoreCase) })`, // StartsWith 而非 -like:路径含 [ ] 等通配字符也不误判
    '  } while ($busy.Count -gt 0 -and (Get-Date) -lt $deadline)',
    '  L ("busy after wait: " + $busy.Count)',
    '  $ok = $false',
    '  for ($i = 1; $i -le 10 -and !$ok; $i++) {',
    '    try {',
    isPortable
      ? `      Copy-Item -LiteralPath '${q(pkg)}' -Destination '${q(cur)}' -Force -ErrorAction Stop; $ok = $true`
      : `      & "$env:SystemRoot\\System32\\tar.exe" -xf '${q(pkg)}' -C '${q(installDir)}'; if ($LASTEXITCODE -eq 0) { $ok = $true } else { L "tar exit $LASTEXITCODE" }`, // 文件夹版:zip 就地解压覆盖安装目录;tar 是原生进程,看退出码
    '      if ($ok) { L ("replace ok at attempt " + $i) }',
    '    } catch { L ("attempt " + $i + " error: " + $_) }',
    '    if (!$ok) { Start-Sleep -Milliseconds (500 * $i) }', // 线性退避:0.5s→5s
    '  }',
    '  if (!$ok) {',
    '    L "replace failed after 10 attempts"',
    '    try { [IO.File]::WriteAllText($marker, (@{ at = (Get-Date).ToString("o"); error = "replace failed" } | ConvertTo-Json -Compress)) } catch {}',
    '  }',
    `  L ("relaunch ok=" + $ok)`,
    '  try { Start-Process -FilePath $cur } catch { L ("relaunch error: " + $_) }', // 失败也回启旧版,不留给用户一个空桌面
    '} catch {',
    '  L ("fatal: " + ($_ | Out-String))',
    '  try { [IO.File]::WriteAllText($marker, (@{ at = (Get-Date).ToString("o"); error = ($_ | Out-String) } | ConvertTo-Json -Compress)) } catch {}',
    '  try { Start-Process -FilePath $cur } catch {}',
    '}',
    `Remove-Item -LiteralPath '${q(psPath)}' -Force -ErrorAction SilentlyContinue`,
  ];
  return lines.join('\r\n');
}

function createUpdater({ getWin, getStore, ui, pushData, isMouseLocked }) {
  const { app, shell, dialog } = require('electron'); // 必须在工厂内惰性 require:裸 Node 测试/CI(--ignore-scripts 无 electron 二进制)require('electron') 会抛
  let lastUpdCheckAt = 0;
  // 仓库转公开前 API 会 404:状态置 unavailable,设置页如实显示"暂无法检测",不弹窗不打扰。
  // 弹窗策略:启动自动检测发现新版时每个版本只弹一次(updateSeen);手动检测只在设置页显示结果
  const UPD = { repo: 'likeravine233/RainyWatch', state: 'idle', version: '', url: '', canInstall: false, notes: null };
  // 一键更新状态机:idle→downloading→verifying→ready(重启生效)|error;进度走 push:upd-dl 专用通道,payload 只带快照
  const UPDDL = { phase: 'idle', received: 0, total: 0, msg: '' };
  // 上次更新的落盘结果:助手脚本失败会留 apply-failed.json → 进入 error 态,弹窗显示"上次更新安装失败";
  // 无标记则视为成功(或未执行),顺手清掉残余下载包/旧脚本(apply.log 体积小,留作排查)
  try {
    const tmpDir = path.join(app.getPath('temp'), 'RainyWatch-update');
    const marker = path.join(tmpDir, 'apply-failed.json');
    if (fs.existsSync(marker)) {
      try { fs.unlinkSync(marker); } catch { }
      UPDDL.phase = 'error'; UPDDL.msg = 'apply-failed';
    }
    for (const f of fs.readdirSync(tmpDir)) {
      if (f !== 'apply.log' && f !== 'apply-failed.json') { try { fs.unlinkSync(path.join(tmpDir, f)); } catch { } }
    }
  } catch { /* temp 目录不存在等:无碍 */ }
  const updDlPush = () => { const win = getWin(); if (win && !win.isDestroyed()) win.webContents.send('push:upd-dl', { ...UPDDL }); };
  async function ghGet(url) { // GitHub API 小助手:UA + net.fetch(自动解压,跟随系统代理);不走 fetcher 的 LP 限速队列,两套节奏互不干扰
    const res = await netFetch(url, { headers: { 'User-Agent': 'RainyWatch-Updater', 'Accept': 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) });
    return { code: res.status, body: await res.text() };
  }
  async function checkUpdate(manual) {
    const store = getStore();
    lastUpdCheckAt = Date.now();
    if (!app.isPackaged && process.env.RW_UPD_DEMO) { // 审阅用钩子:伪造"有新版本",走与真实完全相同的展示路径;不发请求、不写 updateSeen。isPackaged 门控:防再次随版发布
      UPD.state = 'available'; UPD.version = '0.0.2'; UPD.url = `https://github.com/${UPD.repo}/releases`; UPD.canInstall = true;
      UPD.notes = { code: '惊蛰', quote: '微雨众卉新,一雷惊蛰始。' };
      pushData();
      if (!manual && process.env.RW_UPD_DEMO !== 'badge') showUpdate();
      if (manual) return { state: UPD.state, version: UPD.version, url: UPD.url, canInstall: UPD.canInstall, notes: UPD.notes };
      return;
    }
    try {
      const { code, body } = await ghGet(`https://api.github.com/repos/${UPD.repo}/releases/latest`);
      if (code === 404) { UPD.state = 'unavailable'; UPD.version = ''; UPD.url = ''; UPD.canInstall = false; UPD.notes = null; } // 仓库未公开/还没有 Release
      else if (code !== 200) throw new Error('HTTP ' + code);
      else {
        const rel = JSON.parse(body);
        const tag = String(rel.tag_name || '');
        UPD.notes = parseRelNotes(rel.body); // 可用与已最新两种状态都带上:latest 时它就是当前版的在线修订
        // 一键更新的前提:release 里挂着 SHA256SUMS.txt,且 portable 单文件 / win-x64 zip 至少一种在架
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const hasSums = assets.some((a) => /^SHA256SUMS\.txt$/i.test(a.name));
        UPD.canInstall = hasSums && (assets.some((a) => /^RainyWatch-Portable\.exe$/i.test(a.name)) || assets.some((a) => /^RainyWatch-v[\d.]+-win-x64\.zip$/i.test(a.name)));
        if (tag && newerVer(tag, app.getVersion())) {
          UPD.state = 'available'; UPD.version = tag.replace(/^v/i, ''); UPD.url = rel.html_url || `https://github.com/${UPD.repo}/releases`;
          if (!manual && store.get('updateSeen') !== UPD.version) { store.set('updateSeen', UPD.version); showUpdate(); }
        } else { UPD.state = 'latest'; UPD.version = ''; UPD.url = ''; }
      }
    } catch { UPD.state = 'error'; UPD.version = ''; UPD.url = ''; UPD.canInstall = false; UPD.notes = null; } // 断网/限流:设置页如实显示,不打扰
    pushData();
    if (manual) return { state: UPD.state, version: UPD.version, url: UPD.url, canInstall: UPD.canInstall, notes: UPD.notes };
  }
  function showUpdate() { // 弹窗路由:窗口可见、未锁穿透、非迷你 → 应用内自绘弹窗(随主题换装,水月出镜);否则原生弹窗兜底(托盘隐藏/穿透锁定时自绘弹窗用户看不到也点不到)
    const win = getWin(), store = getStore();
    if (win && !win.isDestroyed() && win.isVisible() && !store.get('mini') && !isMouseLocked()) {
      win.webContents.send('push:upd-dialog', { version: UPD.version, url: UPD.url, canInstall: UPD.canInstall, notes: UPD.notes });
      return;
    }
    dialogShowUpdate();
  }

  // ---------- 一键更新:应用内下载 → SHA256 校验 → 退出后由助手脚本换文件并重启 ----------
  // 便携包无法在运行中覆盖自己:把新 exe 下到临时目录,校验通过后落一个 PowerShell 助手,
  // 它等本进程退出 → 拷贝覆盖原 exe → 重新拉起。仓库私有期间 release 拉不到,按钮自然不出现。
  async function ghDownload(url, dest, onProg) { // 下载 release 资产(net.fetch 自动跟随重定向);onProg(已收, 总长);15s 无新数据即中止
    const MAX = 220 * 1024 * 1024; // 便携包远小于此,防呆
    const ac = new AbortController();
    let idle = null;
    const arm = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(new Error('timeout')), 15000); }; // 空闲超时:每到一块数据重新计 15s
    try {
      arm();
      const res = await netFetch(url, { headers: { 'User-Agent': 'RainyWatch-Updater' }, signal: ac.signal });
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length')) || 0;
      if (total > MAX) throw new Error('size');
      const src = Readable.fromWeb(res.body);
      const f = fs.createWriteStream(dest);
      let got = 0;
      src.on('data', (c) => {
        got += c.length;
        arm();
        if (got > MAX) src.destroy(new Error('size')); // 声明长度缺失/撒谎时按实收兜底
        if (onProg) onProg(got, total);
      });
      src.pipe(f);
      try { await new Promise((ok, bad) => { f.on('finish', ok); f.on('error', bad); src.on('error', bad); }); }
      catch (e) { f.destroy(); throw e; }
      clearTimeout(idle);
      return got;
    } catch (e) {
      clearTimeout(idle);
      try { fs.rmSync(dest, { force: true }); } catch { } // 半成品不留
      throw e;
    }
  }
  async function updInstall() {
    if (UPDDL.phase === 'downloading' || UPDDL.phase === 'verifying') return { ...UPDDL }; // 已在进行,不重复下
    try {
      UPDDL.phase = 'downloading'; UPDDL.received = 0; UPDDL.total = 0; UPDDL.msg = ''; updDlPush();
      const { code, body } = await ghGet(`https://api.github.com/repos/${UPD.repo}/releases/latest`); // 现查一次,拿资产直链
      if (code !== 200) throw new Error('HTTP ' + code);
      const rel = JSON.parse(body);
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const isPortable = !!process.env.PORTABLE_EXECUTABLE_FILE; // 双轨:portable 换单文件,文件夹版换 zip,按运行形态取包
      const sumsA = assets.find((a) => /^SHA256SUMS\.txt$/i.test(a.name));
      const pkgA = isPortable
        ? assets.find((a) => /^RainyWatch-Portable\.exe$/i.test(a.name))
        : assets.find((a) => /^RainyWatch-v[\d.]+-win-x64\.zip$/i.test(a.name));
      if (!pkgA || !sumsA) throw new Error('no-asset');
      const tmp = path.join(app.getPath('temp'), 'RainyWatch-update');
      fs.mkdirSync(tmp, { recursive: true });
      const pkgPath = path.join(tmp, pkgA.name); // 名字经上方正则严格匹配,SHA 行匹配与解压都靠它
      const sumsPath = path.join(tmp, 'SHA256SUMS.txt');
      UPDDL.total = pkgA.size || 0;
      await ghDownload(pkgA.browser_download_url, pkgPath, (r, t) => { UPDDL.received = r; if (t) UPDDL.total = t; updDlPush(); });
      UPDDL.phase = 'verifying'; updDlPush();
      await ghDownload(sumsA.browser_download_url, sumsPath);
      const sumsLine = isPortable ? 'rainywatch-portable.exe' : '-win-x64.zip'; // SHA256SUMS.txt 双行,按形态取自己的行
      const line = fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).find((l) => l.trim().toLowerCase().endsWith(sumsLine));
      const expect = line ? line.trim().split(/\s+/)[0].toLowerCase() : '';
      const got = crypto.createHash('sha256').update(fs.readFileSync(pkgPath)).digest('hex');
      if (!/^[0-9a-f]{64}$/.test(expect) || got !== expect) { try { fs.rmSync(pkgPath, { force: true }); } catch { } throw new Error('sha256'); }
      UPDDL.phase = 'ready'; UPDDL.msg = pkgPath; updDlPush();
    } catch (e) {
      UPDDL.phase = 'error'; UPDDL.msg = e.message; updDlPush();
    }
    return { ...UPDDL };
  }
  function updApplyRestart() { // 就绪后:落 PowerShell 助手(等安装目录进程退净→重试式替换→重启),随后应用退出
    if (UPDDL.phase !== 'ready' || !UPDDL.msg || !fs.existsSync(UPDDL.msg)) return false;
    const isPortable = !!process.env.PORTABLE_EXECUTABLE_FILE;
    const cur = isPortable ? process.env.PORTABLE_EXECUTABLE_FILE : process.execPath; // portable 下前者才是用户双击的那个 exe
    if (!app.isPackaged || !cur.toLowerCase().endsWith('.exe')) return false; // 开发态(electron.exe)不允许自换
    const tmp = path.join(app.getPath('temp'), 'RainyWatch-update');
    const ps = path.join(tmp, 'apply.ps1');
    const script = buildApplyScript({ pid: process.pid, cur, pkg: UPDDL.msg, installDir: path.dirname(cur), isPortable, tmpDir: tmp, psPath: ps });
    fs.writeFileSync(ps, '\ufeff' + script, 'utf8'); // BOM 让 Windows PowerShell 5.1 按 UTF-8 读中文路径
    const { spawn } = require('child_process');
    const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const psExe = path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // 实测(Electron 44/Win11):主进程直接 spawn 的 detached 子进程会随本进程退出被一并杀掉(Chromium 把浏览器进程
    // 放在 kill-on-close 的 Job 里),助手脚本一行日志都来不及写——这就是 v0.0.2/v0.0.3 "重启并安装"悄悄没动静的原因。
    // 经 cmd.exe 的 start 中转能脱离 Job 存活;cmd 本身仍在 Job 里,所以等它退出(start 已派生完)再 quit,兜底 3s
    const cmdExe = path.join(sys32, 'cmd.exe');
    const launcher = spawn(cmdExe, ['/d', '/c', 'start', '""', '/min', psExe, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ps], { detached: true, stdio: 'ignore', windowsHide: true });
    let quitting = false;
    const quit = () => { if (quitting) return; quitting = true; app.quit(); };
    launcher.on('exit', quit);
    launcher.on('error', quit);
    setTimeout(quit, 3000);
    return true;
  }
  function dialogShowUpdate() { // 启动发现更新:一次温和的弹窗(去下载 / 用当前版继续)
    const win = getWin();
    if (!win || win.isDestroyed()) return;
    dialog.showMessageBox(win, {
      type: 'info', title: ui('upd.dlg.title'), message: ui('upd.dlg.title'),
      detail: ui('upd.dlg.msg', { v: UPD.version }),
      buttons: [ui('upd.dlg.go'), ui('upd.dlg.later')], defaultId: 0, cancelId: 1, noLink: true,
    }).then((r) => { if (r.response === 0 && UPD.url) shell.openExternal(UPD.url); });
  }
  return { UPD, UPDDL, checkUpdate, updInstall, updApplyRestart, lastCheckAt: () => lastUpdCheckAt };
}

module.exports = { createUpdater, parseRelNotes, newerVer, buildApplyScript };
