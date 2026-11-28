// Match identity key only. Display labels and source slugs retain their original format.
function normalizeTeamName(name) {
  return String(name || '').toLowerCase()
    .replace(/\b(team|clan|esports|e-?sports|gaming|club|the)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

if (typeof module !== 'undefined') module.exports = { normalizeTeamName };
