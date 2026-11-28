const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { createCredentials } = require('../lib/credentials');
const { validateSettings } = require('../lib/settings');

assert.deepEqual(validateSettings({ uiLang: 'en', lang: 'en', mapLang: 'en', roleLang: 'en' }),
  { uiLang: 'en', lang: 'en', mapLang: 'en', roleLang: 'en' });
assert.deepEqual(validateSettings({
  theme: 'printstream', opacity: 0.4, intervalMin: 5, visualFps: 165,
  timezone: 'Asia/Hong_Kong', fontScale: 5, fxOff: ['film'],
  collapsedSections: { 'live-others': false, 'ev-done': true },
}), {
  theme: 'printstream', opacity: 0.4, intervalMin: 5, visualFps: 165,
  timezone: 'Asia/Hong_Kong', fontScale: 5, fxOff: ['film'],
  collapsedSections: { 'live-others': false, 'ev-done': true },
});
for (const input of [
  null, [], {}, { unknown: true }, { bounds: null }, { encryptedCredentials: {} },
  { twitchSecret: '' }, { theme: 'bad' }, { onTop: 'true' }, { opacity: 0.3 },
  { fontScale: 2.5 }, { intervalMin: 0 }, { timezone: 'missing/zone' },
  { collapsedSections: { upcoming: {} } }, { collapsedSections: { arbitrary: true } },
  { fxOff: ['film', 'film'] }, { fxOff: [{}] }, { opacity: 1, onTop: 1 },
  JSON.parse('{"__proto__":{"onTop":true}}'),
]) assert.equal(validateSettings(input), null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-credentials-test-'));
const file = path.join(dir, 'settings.json');
const fixture = { pandaToken: 'fixture-panda', twitchClientId: 'fixture-id', twitchSecret: 'fixture-twitch', theme: 'blue' };
const unavailable = { isEncryptionAvailable: () => false };
const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'test',
  encryptString: v => Buffer.from('stub:' + v),
  decryptString: b => {
    if (!b.toString().startsWith('stub:')) throw new Error('invalid fixture');
    return b.toString().slice(5);
  },
};

try {
  fs.writeFileSync(file, JSON.stringify(fixture));
  let store = new Store(file);
  let creds = createCredentials(store, unavailable);
  assert.equal(creds.get('pandaToken'), fixture.pandaToken);
  assert.equal(creds.publicSettings().credentialsMigrationPending, true);
  assert.equal(creds.update({ pandaToken: 'new-fixture' }), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), fixture);
  assert.equal(JSON.stringify(creds.publicSettings()).includes('fixture-'), false);

  store.replaceAtomically = () => false;
  creds = createCredentials(store, fakeSafeStorage);
  assert.equal(creds.publicSettings().credentialsMigrationPending, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), fixture);

  store = new Store(file);
  creds = createCredentials(store, fakeSafeStorage);
  assert.equal(creds.publicSettings().credentialsMigrationPending, false);
  assert.equal(creds.publicSettings().hasPandaToken, true);
  assert.equal(creds.publicSettings().hasTwitchCredentials, true);
  assert.equal(creds.publicSettings().theme, 'blue');
  assert.equal(JSON.stringify(creds.publicSettings()).includes('encryptedCredentials'), false);
  assert.equal(fs.readFileSync(file, 'utf8').includes('fixture-'), false);
  const onDisk = JSON.parse(fs.readFileSync(file));
  assert.equal(Object.hasOwn(onDisk, 'pandaToken'), false);
  assert.equal(Object.keys(onDisk.encryptedCredentials).length, 3);

  creds = createCredentials(new Store(file), fakeSafeStorage);
  assert.equal(creds.get('twitchSecret'), fixture.twitchSecret);
  assert.equal(creds.update({ twitchSecret: 'fixture-replacement' }), true);
  const before = fs.readFileSync(file, 'utf8');
  creds = createCredentials(new Store(file), unavailable);
  assert.equal(creds.get('twitchSecret'), '');
  assert.equal(creds.publicSettings().credentialsUnreadable, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(creds.update({ pandaToken: '' }), true);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file)).encryptedCredentials, 'pandaToken'), false);
  assert.equal(createCredentials(new Store(file), fakeSafeStorage).get('twitchSecret'), 'fixture-replacement');

  const afterDowngrade = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...afterDowngrade, twitchSecret: 'fixture-after-downgrade' }));
  creds = createCredentials(new Store(file), fakeSafeStorage);
  assert.equal(creds.get('twitchSecret'), 'fixture-after-downgrade');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file)), 'twitchSecret'), false);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('Settings validation and credential migration passed');
