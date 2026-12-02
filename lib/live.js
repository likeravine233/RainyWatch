// PandaScore 增强:回合/图号实时数据 + Liquipedia 被限流时的比赛列表兜底(可选,需免费 token)
// 实测模型:csgo/matches/running → matches[].games[]: {position, status} 有;
// round_score 免费档不返回(付费字段),缺失时降级为只给图号
const { isFinalText } = require('../src/phase'); // 决赛语境判定(Grand Final/总决赛/决赛),供冠军点升级
const { netFetch } = require('./fetcher'); // 统一走 Electron net.fetch:跟随系统代理,国内代理环境下开播/兜底检测才通
const { normalizeTeamName: norm } = require('../src/team-normalize');

/**
 * @param {string} token PandaScore API token
 * @returns {Array<{key:string, t1:string, t2:string, mapNum:number, ra:number|null, rb:number|null, maps:number[][], series:[number,number]|null, mapName:string, mapNames:string[]}>}
 */
async function fetchPandaRunning(token) {
  if (!token) return [];
  const res = await netFetch('https://api.pandascore.co/csgo/matches/running?per_page=50', {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 401 || res.status === 403) throw new Error('TOKEN_INVALID');
  if (res.status === 429) throw new Error('RATE_LIMIT');
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const arr = await res.json();
  if (!Array.isArray(arr)) return [];

  const out = [];
  for (const m of arr) {
    try {
      const opps = (m.opponents || []).map(o => o.opponent || o).filter(Boolean);
      if (opps.length < 2) continue;
      const t1 = opps[0].name || opps[0].acronym || '';
      const t2 = opps[1].name || opps[1].acronym || '';
      if (!t1 || !t2) continue;
      const games = (m.games || []).filter(g => g && (g.status === 'finished' || g.status === 'running'));
      const running = games.find(g => g.status === 'running') || games[games.length - 1];
      if (!running) continue;
      const rs = running.round_score || {};
      const ra = Number(rs.team1 ?? rs.t1 ?? NaN);
      const rb = Number(rs.team2 ?? rs.t2 ?? NaN);
      const hasRounds = Number.isFinite(ra) && Number.isFinite(rb);
      if (!hasRounds && !running.position) continue; // 既无回合分也无图号,没有可增强的内容
      // 当前图号:按已完成图数+1(与 LP 图序同源可靠);running.position 语义存疑(0 基?曾致图2显示"第1图"),只作 games 缺失时的兜底
      const mapNum = games.length ? games.filter(g => g.status === 'finished').length + 1 : Number(running.position || 1);
      // 地图名接口:PandaScore 免费档不下发 game.map;付费档给 {id, name}。将来接 LPDB match2games
      // 时填同一字段。mapName=当前图名(渲染层"第N图"自动升级为图名),mapNames=各图名(与 games 平行)
      const nameOf = (g) => String((g && g.map && (g.map.name || g.map.display_name)) || (g && g.map_name) || '').trim();
      const mapName = nameOf(running);
      const maps = hasRounds
        ? games.map(g => {
            const s = g.round_score || {};
            return [Number(s.team1 ?? s.t1 ?? 0), Number(s.team2 ?? s.t2 ?? 0)];
          })
        : []; // 免费档无回合分:只带图号,ra/rb 置空由渲染层降级显示
      // 大比分(图胜场):running 接口的 results 免费档就有且实时;回合小分 round_score 才是付费字段
      const byId = new Map((m.results || []).map(r => [r.team_id, r.score]));
      const wA = Number(byId.get(opps[0].id)), wB = Number(byId.get(opps[1].id));
      const series = Number.isFinite(wA) && Number.isFinite(wB) ? [wA, wB] : null;
      out.push({
        id: m.id == null ? '' : `panda-${m.id}`,
        scheduledAt: Date.parse(m.scheduled_at || '') || 0,
        beginAt: Date.parse(m.begin_at || '') || 0,
        key: matchKey(t1, t2),
        t1, t2, mapNum, ra: hasRounds ? ra : null, rb: hasRounds ? rb : null, maps, series,
        mapName, mapNames: games.map(nameOf),
        // 阶段名兜底:仅取决胜阶段的 tournament 名(Grand Final/Playoffs);小组赛等由 LP 卡片后缀提供
        pStage: /final|playoff/i.test((m.tournament && m.tournament.name) || '') ? (m.tournament && m.tournament.name) || '' : '',
        // 决赛语境:决胜阶段的 tournament 名(PandaScore 决赛常单独叫 "Grand Final")或系列赛名命中
        isFinal: isFinalText(m.tournament && m.tournament.name, m.serie && (m.serie.full_name || m.serie.name), m.league && m.league.name, m.name),
      });
    } catch { /* 单场解析失败不影响其余 */ }
  }
  return out;
}

function matchKey(a, b) {
  return [norm(a), norm(b)].sort().join('|');
}

// Liquipedia 被限流时的比赛列表兜底:PandaScore 拉基础字段(队名/队标/时间/比分/BO/赛事名)
// 返回与 parseMatches 同构的 {live, upcoming, recent};字段比 Liquipedia 少(VRS/阶段/赛事图标/直播链接等)
async function fetchPandaMatchList(token) {
  if (!token) return null;
  const H = { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' };
  const get = async (kind, sort, extra = '', perPage = 30) => {
    const res = await netFetch(`https://api.pandascore.co/csgo/matches/${kind}?per_page=${perPage}&sort=${sort}${extra}`, {
      headers: H, signal: AbortSignal.timeout(20000),
    });
    if (res.status === 429) throw new Error('PandaScore 限流,下个整点恢复');
    if (res.status === 401 || res.status === 403) throw new Error('TOKEN_INVALID');
    if (!res.ok) throw new Error('PandaScore HTTP ' + res.status);
    return res.json();
  };
  // past 必须带 status=finished + begin_at 时间窗:否则按 -begin_at 排序时 begin_at=null 的
  // canceled/forfeited 场次霸占整页,真实赛果被挤出分页;页大小拉到 100(免费档上限,单请求):
  // 48h 窗内一个比赛日就能打完 30+ 场,per_page=30 的滑动窗口会把更早的赛果(NAVI vs Aurora 实例)挤出去
  const pastRange = `&filter%5Bstatus%5D=finished&range%5Bbegin_at%5D=${
    encodeURIComponent(new Date(Date.now() - 48 * 3600e3).toISOString())
  },${encodeURIComponent(new Date(Date.now() + 3600e3).toISOString())}`;
  const [run, up, past] = await Promise.all([
    get('running', 'begin_at'), get('upcoming', 'begin_at'), get('past', '-begin_at', pastRange, 100),
  ]);
  const norm1 = (m) => {
    try {
      if (!m || !Array.isArray(m.opponents) || m.opponents.length < 2) return null;
      const opps = m.opponents.map(o => o.opponent || o).filter(Boolean);
      if (opps.length < 2 || !opps[0].name || !opps[1].name) return null;
      const status = m.status === 'running' ? 'live' : m.status === 'finished' ? 'finished' : m.status === 'not_started' ? 'upcoming' : '';
      if (!status) return null; // canceled/postponed 等不进列表
      const ts = Date.parse(m.begin_at || m.scheduled_at || '') || 0;
      if (status !== 'live' && !ts) return null;
      const endedAt = Date.parse(m.end_at || '') || 0;
      const score = (status !== 'upcoming' && Array.isArray(m.results) && m.results.length >= 2)
        ? (() => {
            const byId = new Map(m.results.map(r => [r.team_id, r.score]));
            const a = byId.get(opps[0].id), b = byId.get(opps[1].id);
            return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
          })()
        : null;
      const logoOf = (o) => { const u = (o && o.image_url) || ''; return /hltv\.org/i.test(u) ? '' : u; }; // PandaScore 个别队标 URL 指向 HLTV CDN:不加载,回落字母牌
      return {
        id: `panda-${m.id}`, ts, endedAt, status, timerText: '', score,
        format: m.number_of_games ? `BO${m.number_of_games}` : '',
        teamA: { name: opps[0].name || '', href: '', logo: logoOf(opps[0]), isWinner: m.winner_id === opps[0].id, isLoser: !!m.winner_id && m.winner_id !== opps[0].id },
        teamB: { name: opps[1].name || '', href: '', logo: logoOf(opps[1]), isWinner: m.winner_id === opps[1].id, isLoser: !!m.winner_id && m.winner_id !== opps[1].id },
        event: (m.league && m.league.name) || (m.serie && m.serie.name) || (m.tournament && m.tournament.name) || '',
        stage: '', eventHref: '', eventIcon: '', streams: [], hltv: '',
      };
    } catch { return null; } // 单场解析失败不影响其余
  };
  const all = [...(Array.isArray(run) ? run : []), ...(Array.isArray(up) ? up : []), ...(Array.isArray(past) ? past : [])]
    .map(norm1).filter(Boolean);
  const now = Date.now();
  return {
    live: all.filter(m => m.status === 'live'),
    upcoming: all.filter(m => m.status === 'upcoming').sort((a, b) => a.ts - b.ts).slice(0, 20),
    // 100 = past 分页上限:48h 窗内一个比赛日可打满 30+ 场,slice(0,30) 曾把更早的赛果(NAVI vs Aurora)切在管线里
    recent: all.filter(m => m.status === 'finished' && now - (m.endedAt || m.ts) < 48 * 3600e3)
      .sort((a, b) => (b.endedAt || b.ts) - (a.endedAt || a.ts)).slice(0, 100),
  };
}

const ENRICHMENT_WINDOW = 30 * 60e3;

// 原生 Panda 行用 ID，跨源时要求对阵和开赛时间都吻合。
// 关键:返回 swap 标记——PandaScore 的 team1/team2 顺序与调用方的 teamA/teamB 不保证一致,
// 调用方需在 swap 时交换 ra/rb 与 maps,否则比分会挂反队
function findRunningMatch(runningList, match) {
  const teamA = match.teamA?.name, teamB = match.teamB?.name;
  const ka = norm(teamA);
  const want = matchKey(teamA, teamB);
  const hits = runningList.filter((r) => r.key === want && (
    match.id?.startsWith('panda-')
      ? r.id === match.id
      : match.ts && [r.scheduledAt, r.beginAt].some((ts) => ts && Math.abs(ts - match.ts) <= ENRICHMENT_WINDOW)
  ));
  if (hits.length !== 1) return null;
  const [r] = hits;
  return { ...r, swap: norm(r.t1) !== ka };
}

function carryEnrichment(oldLive, freshLive) {
  const prev = new Map((oldLive || []).filter((m) => m.id).map((m) => [m.id, m]));
  for (const m of freshLive || []) {
    const old = prev.get(m.id);
    if (!old || (old.eventHref && m.eventHref && old.eventHref !== m.eventHref)) continue;
    if (old.score) m.score = old.score;
    if (old.live2) m.live2 = old.live2;
    if (!m.stage) {
      if (old.stage) m.stage = old.stage;
      if (old.isFinal) m.isFinal = old.isFinal;
    } else if (old.isFinal && m.stage === old.stage) {
      m.isFinal = true;
    }
  }
}

// LP 限流兜底时的元数据合并:PandaScore 新表只补实时字段,LP 已查实的慢变元数据
// (阶段/赛事链接/图标/直播流/HLTV/队名链接/队标)只沿用能确认是同场的记录。
function mergeFallback(pandaList, oldMatches) {
  if (!pandaList || !oldMatches) return pandaList;
  const prev = [...(oldMatches.live || []), ...(oldMatches.upcoming || []), ...(oldMatches.recent || [])];
  for (const k of ['live', 'upcoming', 'recent']) {
    for (const m of (pandaList[k] || [])) {
      const sources = prev.filter((candidate) => m.ts && candidate.ts
        && !candidate.id?.startsWith('panda-')
        && Math.abs(candidate.ts - m.ts) <= ENRICHMENT_WINDOW && isSameMatch(candidate, m));
      const old = prev.find((candidate) => m.id && candidate.id === m.id)
        || (sources.length === 1 ? sources[0] : null);
      if (!old) continue;
      m.event = old.event || m.event;
      m.stage = old.stage || m.stage || '';
      m.eventHref = old.eventHref || '';
      if (old.eventTierHref) m.eventTierHref = old.eventTierHref;
      m.eventIcon = old.eventIcon || '';
      m.streams = (old.streams && old.streams.length) ? old.streams : (m.streams || []);
      m.hltv = old.hltv || m.hltv || '';
      const sameOrder = eqName(m.teamA?.name, old.teamA?.name);
      const oldA = sameOrder ? old.teamA : old.teamB;
      const oldB = sameOrder ? old.teamB : old.teamA;
      if (m.teamA && oldA) { m.teamA.href = m.teamA.href || oldA.href || ''; m.teamA.logo = m.teamA.logo || oldA.logo || ''; }
      if (m.teamB && oldB) { m.teamB.href = m.teamB.href || oldB.href || ''; m.teamB.logo = m.teamB.logo || oldB.logo || ''; }
    }
  }
  return pandaList;
}
// —— 跨源同场判定与 LP 缺口补充(recent 覆盖增强,需用户配置 PandaScore token)——
// 队名宽松等价:归一后剥 jr/junior 词根(NAVI Jr. ↔ NAVI Junior),或子串互含(Natus Vincere ↔ NAVI)
function looseName(s) {
  return norm(s).replace(/(junior|jr)$/, '');
}
// 品牌缩写 ↔ 全名的知名对(归一+互含都抓不住的,如 NAVI=Natus Vincere 的品牌更名);按需增补
const NAME_ALIASES = [['navi', 'natusvincere']];
// 学习式别名(展示名键→页链身份键):teampool 学到后同步过来,判重与队伍池显示同源。
// 不同步的后果:LG↔Luminosity、EYE↔Eyeballers 这类缩写在判重时配不上,同场行会被补成两条(重复条目实例)
let LEARNED = {};
const setLearnedAliases = (obj) => { LEARNED = obj || {}; }; // 存引用而非拷贝:teampool 的别名表原地增删(load/learn),判重侧实时同源
function eqName(x, y) {
  const a = looseName(x), b = looseName(y);
  if (!a || !b) return false;
  const la = LEARNED[a] || a, lb = LEARNED[b] || b; // 缩写键先经学习别名路由到身份键再比
  if (la === lb) return true;
  if (a === b || (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a)))) return true;
  return NAME_ALIASES.some(([p, q]) => (a === p || a === q) && (b === p || b === q));
}
function pairEq(la, lb, ra, rb) {
  return (eqName(la, ra) && eqName(lb, rb)) || (eqName(la, rb) && eqName(lb, ra));
}
// 同场判定:同队对(matchKey 全等或宽松互含)且开赛时刻相差 ≤6h。时间窗只用于判重——
// 同队再战在现实赛程里 ≥6h 才会出现(GSL 决胜局同日再战属极罕见,接受并排显示);
// 信息覆盖量由 past 接口自身的 48h 窗决定,与本窗口无关
const SAME_MATCH_MAX_DT = 6 * 3600e3;
function isSameMatch(lp, panda) {
  if (lp.id && lp.id === panda.id) return true; // 同一 Panda 行的两份拷贝:列表里那份可能已被池子装饰改了名,名字比对失手会把同场行再补一条(重复条目实例);id 相等即同场
  const dt = Math.abs((lp.ts || 0) - (panda.ts || 0));
  if (dt > SAME_MATCH_MAX_DT) return false;
  return matchKey(lp.teamA?.name, lp.teamB?.name) === matchKey(panda.teamA?.name, panda.teamB?.name)
    || pairEq(lp.teamA?.name, lp.teamB?.name, panda.teamA?.name, panda.teamB?.name);
}
// Panda recent 行配对核实(结束时刻回填 auditRecentEnded / 僵死直播清理 confirmStaleLive 共用)。
// 名字键全等 → 开赛差 ≤6h:同队再战(隔日及以上)不在此窗,严禁把新场结束时刻盖到旧场键上
// (2026-09-20 实例:FURIA/Vitality 前日场的 endedAt 被 39 分钟前的新场覆盖,显示刚结束、排序却按
// 开赛时刻落进昨天)。名字模糊(别名/变名,调用方注入 fuzzyFn,两侧别名体系不同源)→ ≤30min;
// 双方缺任一开赛时刻则不设窗(与旧判据兼容)。
// 模糊分支还须过 pairEq(NAME_ALIASES + teampool 学习别名):LP 写品牌缩写、Panda 写全名(NAVI ↔
// Natus Vincere)时,精确键配不上,调用方 fuzzyFn(子串互含且短边≥5 字符,'navi' 只有 4 字符)也
// 配不上 → confirmStaleLive 摘不掉已结束的直播行,与赛果补位行并存成"同场两区重复"
// (2026-10-26 实例:FURIA 0:2 NAVI 已结束 2h,LP 页面仍挂直播区)
function pandaRecentPair(m, r, fuzzyFn) {
  const dts = Math.abs((r.ts || 0) - (m.ts || 0));
  const windowed = !!m.ts && !!r.ts;
  const loose = !windowed || dts <= 30 * 60e3;
  return (matchKey(r.teamA?.name, r.teamB?.name) === matchKey(m.teamA?.name, m.teamB?.name) && (!windowed || dts <= SAME_MATCH_MAX_DT))
    || (loose && (fuzzyFn(m.teamA?.name, m.teamB?.name, r.teamA?.name, r.teamB?.name)
      || pairEq(m.teamA?.name, m.teamB?.name, r.teamA?.name, r.teamB?.name)));
}
// recent 缺口补充:LP 主页 Results 区块容量有限,LP 未收录的已结束场次由 Panda 行补位
// (LP 行永远优先,只增不删;补位行带 panda 标记,按结束时刻归位排序)
function supplementRecent(lpRecent, pandaRecent) {
  if (!Array.isArray(lpRecent)) return lpRecent;
  const add = (pandaRecent || []).filter((r) => r.ts && !lpRecent.some((m) => isSameMatch(m, r)));
  if (!add.length) return lpRecent;
  for (const m of add) m.panda = true;
  return [...lpRecent, ...add].sort((a, b) => (b.endedAt || b.ts || 0) - (a.endedAt || a.ts || 0));
}

module.exports = { fetchPandaRunning, matchKey, findRunningMatch, carryEnrichment, fetchPandaMatchList, mergeFallback, isSameMatch, pandaRecentPair, supplementRecent, setLearnedAliases, norm, NAME_ALIASES };
