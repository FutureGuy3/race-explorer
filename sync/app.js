// RACE EXPLORER を同期につなぐ部分。index.html の raceStore を窓口に使う。
import { createSync } from './sync.js';

const store = window.raceStore;

// 前回の同期の状態。レースの保管庫(race-explorer)とは別にする
function stateStore(mode, act) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('race-explorer-sync', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const req = act(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}

const sync = createSync({
  appId: 'race-explorer',
  appName: 'RACE EXPLORER',
  fields: ['order', 'calib', 'manual'], // あとから変わる項目(manual = 手入力の中身)。ほかは最初の1回だけ送る
  orderField: 'order',
  ids: async () => { await store.opened; return (await store.all()).map((r) => r.id); },
  get: (id) => store.get(id),
  put: (r) => store.putRec(r),
  remove: (id) => store.delRec(id),
  sourceKey: (r) => r.key || '',
  fileName: (r) => String(r.sourceFileName || 'race').replace(/\.json$/i, ''),
  /** 同じ分析データを2台で取り込んでいたとき */
  mergeDuplicate: (mine, theirs) => ({ calib: theirs.calib || mine.calib || '' }),
  appValues: () => ({ swimOrder: store.settings().swimOrder, evOrder: store.settings().evOrder }),
  setAppValues: (v) => store.saveSettings(v),
  loadState: () => stateStore('readonly', (s) => s.get('state')),
  saveState: (state) => stateStore('readwrite', (s) => s.put(state, 'state')),
  changed: () => store.reload(),
});

window.reSync = sync;
sync.start({ button: document.getElementById('syncBtn'), statusBox: document.getElementById('syncStatus') });
