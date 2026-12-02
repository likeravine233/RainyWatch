// 占位场(TBD)判定的确定性单元测试:不需要网络,直接喂合成 LP 卡片给 parseMatches
const { parseMatches } = require('../lib/parser');
const assert = require('node:assert/strict');

const now = Date.now();
const card = (aName, bName, tsOffsetMin) => `
<div class="match-info">
  <div class="match-info-header">
    <div class="match-info-header-opponent"><span class="name"><a href="/counterstrike/paiN">${aName}</a></span></div>
    <div class="match-info-header-scoreholder"><span class="score">0</span><span class="score">0</span></div>
    <div class="match-info-header-opponent"><span class="name"><a href="">${bName}</a></span></div>
  </div>
  <div class="match-info-tournament"><a href="/counterstrike/Circuit_X_Curitiba/3">Circuit X Curitiba #3</a></div>
  <span class="timer-object" data-timestamp="${Math.floor((now + tsOffsetMin * 60e3) / 1000)}"></span>
</div>`;

const html =
  card('paiN', '', -60) +      // 空对手名,开赛 1h 前 → live + pending,且永不转赛果
  card('paiN', 'TBD', -120) +  // 字面 TBD,开赛 2h 前 → live + pending
  card('paiN', 'MIBR', -7 * 60) + // 双方实名,开赛 7h 前,无 winner → 6h 兜底转 finished
  card('paiN', 'FURIA', 30);   // 双方实名,30 分钟后开赛 → upcoming

const { live, upcoming, recent } = parseMatches(html);
const all = [...live, ...upcoming, ...recent];
const find = (bName) => all.find((m) => m.teamB.name === bName && m.teamA.name === 'paiN');
const a = find(''), b = find('TBD'), c = find('MIBR');
const d = upcoming[upcoming.length - 1];
const ok = (cond, label) => { console.log(cond ? 'PASS' : 'FAIL', label); if (!cond) process.exitCode = 1; };
ok(a && a.status === 'live' && a.pending === true, 'empty-opponent: live + pending');
ok(b && b.status === 'live' && b.pending === true, 'TBD-opponent: live + pending');
ok(c && c.status === 'finished' && c.pending === undefined, 'real-teams 7h: finished (6h guard intact)');
ok(d && d.status === 'upcoming' && d.pending === undefined, 'real-teams future: upcoming, no pending key');
console.log('pending key absent on normal matches:', JSON.stringify(d.pending), JSON.stringify(c.pending));

function tickerCard(offset, status = '') {
  const completed = status === 'finished';
  const opponent = (name, fullName, score, winner = false) => `
    <div class="match-ticker-card__opponent${winner ? ' winner' : ''}">
      <span class="name"><a href="/counterstrike/${name}" title="${fullName}">
        <div class="team-shortname">${name}</div><div class="team-name">${fullName}</div>
      </a></span>
      <div class="match-ticker-card__opponent-score">${score}</div>
    </div>`;
  return `<div class="match-ticker-card">
    <div class="match-ticker-card__header">
      <span class="timer-object" data-timestamp="${Math.floor((now + offset * 60e3) / 1000)}" data-finished="${status}"></span>
      <div>Round 1 - Bo3</div>
    </div>
    ${opponent('NAVI', 'Natus Vincere', completed ? 2 : '', completed)}
    ${opponent('Legacy', 'Legacy', completed ? 0 : '')}
    <span class="match-ticker-card-tournament-name"><a href="/counterstrike/PGL/2026/Singapore/Stage_3#Round_1">PGL Major Singapore 2026</a></span>
    <div class="match-info-links"><a href="/counterstrike/Special:Stream/twitch/PGL_CS2">Watch</a></div>
  </div>`;
}

const ticker = parseMatches(tickerCard(30) + tickerCard(-30) + tickerCard(-180, 'finished'), now);
assert.equal(ticker.upcoming.length, 1);
assert.equal(ticker.live.length, 1);
assert.equal(ticker.recent.length, 1);
assert.equal(ticker.upcoming[0].teamA.name, 'NAVI');
assert.equal(ticker.upcoming[0].stage, 'Round 1');
assert.equal(ticker.upcoming[0].format, 'BO3');
assert.match(ticker.upcoming[0].eventHref, /\/Stage_3#Round_1$/);
assert.match(ticker.upcoming[0].eventTierHref, /\/PGL\/2026\/Singapore$/);
assert.match(ticker.upcoming[0].streams[0], /^https:\/\/liquipedia\.net\//);
assert.deepEqual(ticker.recent[0].score, [2, 0]);
assert.equal(ticker.recent[0].teamB.isLoser, true);
assert.throws(() => parseMatches('<div class="match-ticker-card"></div>'), /no readable match cards/);
console.log('New Liquipedia match ticker, stage links and unreadable responses passed');

const { matchStageLabel } = require('../src/i18n');
const label = (m, lang = 'zh') => matchStageLabel(m.stage, m.eventHref, lang);
const stageTwo = parseMatches(tickerCard(45).replace('/Stage_3#Round_1', '/Stage_2#Round_1'), now);
assert.equal(label(stageTwo.upcoming[0]), '第二阶段 · 第1轮');
assert.equal(label(ticker.upcoming[0]), '第三阶段 · 第1轮');
assert.equal(label(ticker.live[0], 'en'), 'Stage 3 · Round 1');
assert.equal(label(ticker.recent[0]), '第三阶段 · 第1轮');

const majorStage = ticker.upcoming[0].eventHref;
const playoffs = majorStage.replace(/Stage_3.*/, 'Playoffs');
assert.equal(matchStageLabel('Round 2', majorStage, 'zh'), '第三阶段 · 第2轮');
assert.equal(matchStageLabel('', majorStage, 'zh'), '第三阶段 · 第1轮');
assert.equal(matchStageLabel('', majorStage.replace('Round_1', 'Results'), 'zh'), '第三阶段');
assert.equal(matchStageLabel('Stage 3 · Round 1', majorStage, 'zh'), '第三阶段 · 第1轮');
assert.equal(matchStageLabel('', playoffs + '#Results', 'zh'), '淘汰赛');
assert.equal(matchStageLabel('', playoffs + '#Semi-finals', 'zh'), '半决赛');
assert.equal(matchStageLabel('Quarter-finals', playoffs, 'zh'), '四分之一决赛');
assert.equal(matchStageLabel('Semi-finals', playoffs, 'zh'), '半决赛');
assert.equal(matchStageLabel('Grand Final', playoffs, 'zh'), '总决赛');
assert.equal(matchStageLabel('Round of 16', playoffs, 'zh'), '16强赛');
assert.equal(matchStageLabel('Group A - Round 2', '', 'zh'), '小组赛A组 · 第2轮');
assert.equal(matchStageLabel('Swiss Round 2', '', 'zh'), '瑞士轮第2轮');
assert.equal(matchStageLabel('', '/counterstrike/Example#Round_2', 'zh'), '');
console.log('Numbered stages, round anchors, group stages and playoff labels passed');
