// updater 纯函数测试:node _dev/test-updater.js(仿 test-supplement 先例,零依赖)
const { parseRelNotes, newerVer } = require('../lib/updater');

let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) pass++; else { fail++; console.error('  ✗', name); } };

// newerVer:三段数字逐段比,v 前缀可省
ok(newerVer('v0.0.3', '0.0.2') === true, '1 v0.0.3 > 0.0.2');
ok(newerVer('0.0.2', '0.0.2') === false, '2 同版本不新');
ok(newerVer('0.0.10', '0.0.9') === true, '3 0.0.10 > 0.0.9(数值比,非字典序)');
ok(newerVer('0.1', '0.0.9') === true, '4 0.1 > 0.0.9(短版本补零)');
ok(newerVer('v1.0.0', '1.0.1') === false, '5 v1.0.0 < 1.0.1');
ok(newerVer('v0.0.6', '0.0.5') && newerVer('v0.0.6', '0.0.5-fix'), '公开热修版对正式版和本地热修版都可见');

// parseRelNotes:首行「代号|寄语」,解析失败回退 null
const rn = parseRelNotes('惊蛰|微雨众卉新,一雷惊蛰始。\n其余说明文字');
ok(rn && rn.code === '惊蛰' && rn.quote === '微雨众卉新,一雷惊蛰始。', '6 首行代号|寄语解析');
ok(parseRelNotes('') === null, '7 空串 → null');
ok(parseRelNotes('没有竖线的说明\n第二行') === null, '8 无竖线 → null');

// buildApplyScript:落盘助手脚本含重试/LASTEXITCODE/失败标记/环境清理,路径正确转义(空格/撇号/非ASCII)
const { buildApplyScript } = require('../lib/updater');
const args = {
  pid: 1234, cur: "D:\\Demo目录\\dir with space\\Rainy's.exe",
  pkg: "C:\\Temp\\RainyWatch-update\\pkg's.zip", installDir: "D:\\Demo目录\\dir with space",
  isPortable: false, tmpDir: 'C:\\Temp\\RainyWatch-update', psPath: 'C:\\Temp\\RainyWatch-update\\apply.ps1',
};
const s = buildApplyScript(args);
ok(s.includes('for ($i = 1; $i -le 10') && s.includes('apply.log') && s.includes('apply-failed.json'), '9 重试循环/日志/失败标记齐全');
ok(s.includes('$LASTEXITCODE -eq 0'), '10 tar 退出码检查');
ok(s.includes('Remove-Item Env:ELECTRON_RUN_AS_NODE'), '11 清 ELECTRON_RUN_AS_NODE(防新 exe 裸 Node 秒退)');
ok(s.includes("$cur = 'D:\\Demo目录\\dir with space\\Rainy''s.exe'"), '12 撇号→双撇号、非ASCII/空格路径原样入脚本');
ok(s.includes("pkg''s.zip") && s.includes("apply.ps1"), '13 包路径与脚本自删路径均转义引用');
ok(s.includes("StartsWith('D:\\Demo目录\\dir with space\\', [StringComparison]::OrdinalIgnoreCase)"), '14 文件夹版按安装目录前缀等进程退净');
const sp = buildApplyScript({ ...args, isPortable: true });
ok(sp.includes('Copy-Item') && !sp.includes('tar.exe'), '15 便携版用 Copy-Item 替换');
ok(sp.includes('$p -ieq $cur'), '16 便携版按 exe 路径等进程退净');

console.log(`\n${fail ? '✗' : '✓'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
