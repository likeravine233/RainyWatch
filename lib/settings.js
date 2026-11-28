const oneOf = (...values) => value => values.includes(value);
const between = (min, max, integer = false) => value =>
  Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
const bool = value => typeof value === 'boolean';
const sectionKeys = new Set(['live-others', 'upcoming', 'recent', 'ev-ongoing', 'ev-upcoming', 'ev-done']);

const rules = {
  onTop: bool, hideTaskbar: bool, deskPin: bool, captureGlass: bool,
  notifyTransfers: bool, autostart: bool, notifyPreMatch: bool,
  preMatchStarredOnly: bool, notifyResults: bool, lowPower: bool, flexMode: bool,
  theme: oneOf('blue', 'tactical', 'clear', 'versus', 'crt', 'poster', 'printstream'),
  dateFormat: oneOf('smart', 'weekday', 'date'),
  zhFont: oneOf('misans', 'noto', 'yahei'),
  uiLang: oneOf('zh', 'en'), lang: oneOf('zh', 'en'), roleLang: oneOf('zh', 'en'),
  mapLang: oneOf('zh', 'zhShort', 'en'), storyStyle: oneOf('pro', 'fun'),
  mapStripMode: oneOf('band', 'cur'), minTier: oneOf('all', 'C', 'B', 'A', 'S'),
  bo1Score: oneOf('raw', 'series'), upcomingTime: oneOf('start', 'cd', 'both'),
  eventNameMode: oneOf('abbr', 'full', 'zh'), rowClickAction: oneOf('none', 'pin', 'open'),
  fontScale: between(1, 5, true), opacity: between(0.4, 1), glassBlur: between(8, 48, true),
  intervalMin: oneOf(1, 2, 3, 5, 10), preMatchMin: oneOf(5, 10, 15, 30),
  visualFps: oneOf(0, 30, 60, 90, 165, 240), idleFps: oneOf(15, 24, 30, 60),
  timezone(value) {
    if (typeof value !== 'string' || value.length > 64) return false;
    if (!value) return true;
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
    catch { return false; }
  },
  collapsedSections: value => record(value) &&
    Object.entries(value).every(([key, val]) => sectionKeys.has(key) && bool(val)),
  fxOff: value => Array.isArray(value) && value.length <= 32 &&
    Array.from(value).every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id)) &&
    new Set(value).size === value.length,
};

function record(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateSettings(value) {
  if (!record(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || !entries.every(([key, val]) => Object.hasOwn(rules, key) && rules[key](val))) return null;
  return Object.fromEntries(entries);
}

module.exports = { validateSettings };
