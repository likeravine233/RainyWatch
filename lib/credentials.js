const keys = ['pandaToken', 'twitchClientId', 'twitchSecret'];
const encryptedKey = 'encryptedCredentials';
const valid = value => typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);

function createCredentials(store, safeStorage) {
  const canEncrypt = () => {
    try {
      return safeStorage.isEncryptionAvailable() &&
        (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
    } catch { return false; }
  };
  let encrypted = store.get(encryptedKey) || {};
  let values = {};
  const unreadable = new Set();
  const legacy = {};
  for (const key of keys) {
    const old = store.get(key);
    if (typeof old === 'string' && old) {
      // 旧版回退后可能在加密字段旁写入新的明文值。
      legacy[key] = values[key] = old;
    } else if (Object.hasOwn(encrypted, key)) {
      try {
        if (!canEncrypt()) throw new Error('encryption unavailable');
        values[key] = safeStorage.decryptString(Buffer.from(encrypted[key], 'base64'));
      } catch { unreadable.add(key); }
    }
  }

  function update(changes) {
    const entries = Object.entries(changes);
    if (!entries.length || !entries.every(([key, value]) => keys.includes(key) && valid(value))) return false;
    if (entries.some(([, value]) => value) && !canEncrypt()) return false;
    const next = store.all(), nextEncrypted = { ...encrypted };
    try {
      for (const [key, value] of entries) {
        if (value) nextEncrypted[key] = safeStorage.encryptString(value).toString('base64');
        else delete nextEncrypted[key];
        delete next[key];
      }
    } catch { return false; }
    next[encryptedKey] = nextEncrypted;
    if (!store.replaceAtomically(next)) return false;
    encrypted = nextEncrypted;
    values = { ...values, ...changes };
    for (const [key] of entries) unreadable.delete(key);
    return true;
  }

  if (Object.keys(legacy).length) update(legacy);

  return {
    get: key => values[key] || '',
    update,
    publicSettings() {
      const snapshot = store.all();
      for (const key of keys) delete snapshot[key];
      delete snapshot[encryptedKey];
      return {
        ...snapshot,
        hasPandaToken: !!values.pandaToken,
        hasTwitchCredentials: !!(values.twitchClientId && values.twitchSecret),
        credentialsUnreadable: unreadable.size > 0,
        credentialsMigrationPending: keys.some(key => !!store.get(key)),
      };
    },
  };
}

module.exports = { createCredentials, valid };
