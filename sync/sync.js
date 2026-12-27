// 同期の本体と画面。アプリごとの違いは adapter で渡す(docs/sync.md)。
import { createConnection, createDrive } from './google.js';
import { emptyState, mergeStates, stampValues, plainValues, isDeleted } from './merge.js';

const ERRORS = {
  aborted: '中止しました。もう一度「同期」を押すと、続きから始めます。',
  network: '通信が途切れました。電波のある場所でもう一度「同期」を押すと、続きから始めます。',
  expired: 'Google の許可の時間が切れました。もう一度「同期」を押すと、続きから始めます。',
  'drive-full': 'Google ドライブの空き容量が足りません。',
  'api-disabled': 'Google Cloud で Google Drive API が有効になっていません(docs/sync.md の手順 1)。',
  'state-mismatch': '接続を終えられませんでした。もう一度「同期」を押してください。',
  'scope-missing': 'ドライブへの許可にチェックが入っていませんでした。もう一度「同期」を押し、チェックを入れて続けてください。',
  access_denied: '接続を取りやめました。',
};

export function createSync(adapter) {
  const key = (name) => `${adapter.appId}.sync.${name}`;
  const read = (name, fallback) => { try { return JSON.parse(localStorage.getItem(key(name))) ?? fallback; } catch { return fallback; } };
  const write = (name, v) => localStorage.setItem(key(name), JSON.stringify(v));
  const connection = createConnection(key('google'));
  let applying = false; // 同期そのものによる保存を、利用者の変更として数えない
  let running = false;

  /* ---------- 利用者の変更の記録(アプリの保存・削除から呼ぶ) ---------- */

  const connected = () => !!read('account', null);
  function mark(kind, id) {
    if (applying) return;
    try {
      const marks = read('marks', { a: {}, d: {} });
      marks[kind][id] = Date.now();
      write('marks', marks);
    } catch (e) { console.warn(e); }
  }
  const saved = (id) => mark('a', id);
  // 接続する前に消したものは記録しない(後で接続したときに、ドライブの分まで消してしまわないように)
  const deleted = (id) => { if (connected()) mark('d', id); };

  /* ---------- 同期 ---------- */

  const pick = (record) => Object.fromEntries(adapter.fields.map((f) => [f, record[f]]));
  const body = (record) => Object.fromEntries(Object.entries(record).filter(([k]) => !adapter.fields.includes(k)));

  /** 前回の状態に、この端末での変更を足す */
  async function localState(ids) {
    const state = mergeStates([await adapter.loadState() || emptyState()]);
    const marks = read('marks', { a: {}, d: {} });
    for (const id of ids) {
      const record = await adapter.get(id);
      const known = !!state.records[id];
      const r = state.records[id] ||= { k: adapter.sourceKey(record), a: 0, d: 0, f: {} };
      r.a = Math.max(r.a, marks.a[id] || 0);
      // 0 = いつ変えたか分からない(ドライブ側を優先)
      stampValues(r.f, pick(record), marks.a[id] || (known ? Date.now() : 0));
    }
    for (const [id, at] of Object.entries(marks.d)) {
      if (state.records[id] && !ids.has(id)) state.records[id].d = Math.max(state.records[id].d, at);
    }
    stampValues(state.app, adapter.appValues(), marks.a['#app'] || 0);
    return state;
  }

  async function run(progress, signal) {
    const done = { sent: 0, received: 0, removed: 0, missing: 0 };
    const drive = createDrive({ token: connection.token(), appId: adapter.appId, folderName: adapter.appName, signal });
    progress('Google ドライブを確かめています…');
    const account = await drive.account();
    const before = read('account', null);
    if (before && before.permissionId !== account.permissionId) {
      connection.forget();
      throw Object.assign(new Error('account'), { text: `前回と違う Google アカウント(${account.emailAddress})です。混ざらないように中止しました。アカウントを変えるときは、▼ の「接続を外す」を押してから同期してください。` });
    }
    const files = await drive.list();
    const bodies = new Map();
    for (const f of files) if (f.kind === 'record' && !bodies.has(f.key)) bodies.set(f.key, f.id);
    const others = [];
    for (const f of files) if (f.kind === 'state') others.push(await drive.read(f.id));

    const ids = new Set(await adapter.ids());
    const mine = await localState(ids);
    const remote = mergeStates(others);

    // 別の端末でも同じファイルを読み込んでいたら、ドライブにあるほうの番号にそろえて1件にする
    const waiting = new Map();
    for (const [id, r] of Object.entries(remote.records)) {
      if (r.k && !ids.has(id) && !mine.records[id] && !isDeleted(r) && bodies.has(id)) waiting.set(r.k, [...(waiting.get(r.k) || []), id]);
    }
    for (const id of [...ids]) {
      const k = mine.records[id].k;
      if (!k || remote.records[id] || !waiting.get(k)?.length) continue;
      const to = waiting.get(k).shift();
      const record = await adapter.get(id);
      const theirs = plainValues(remote.records[to].f);
      const merged = { ...record, ...theirs, ...adapter.mergeDuplicate(record, theirs), id: to };
      await adapter.put(merged);
      await adapter.remove(id);
      ids.delete(id); ids.add(to);
      delete mine.records[id];
      const r = mine.records[to] = { k, a: remote.records[to].a, d: 0, f: structuredClone(remote.records[to].f) };
      stampValues(r.f, pick(merged), Date.now());
    }

    const state = mergeStates([mine, remote]);
    const alive = Object.keys(state.records).filter((id) => !isDeleted(state.records[id]));

    // 並び順の番号が重なったら振り直す
    if (adapter.orderField) {
      const order = (id) => state.records[id].f[adapter.orderField]?.[0] || 0;
      if (new Set(alive.map(order)).size < alive.length) {
        alive.sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));
        alive.forEach((id, i) => stampValues(state.records[id].f, { [adapter.orderField]: i + 1 }, Date.now()));
      }
    }

    // 大きい中身:ないほうへ1件ずつ送る。途中で止まっても、次は残りから
    const send = alive.filter((id) => ids.has(id) && !bodies.has(id));
    for (const [i, id] of send.entries()) {
      progress(`送っています ${i + 1} / ${send.length}`, i / send.length);
      const record = await adapter.get(id);
      await drive.write({ name: `${adapter.fileName(record)}__${id}.json`, kind: 'record', key: id, data: body(record) });
      done.sent += 1;
    }
    const receive = alive.filter((id) => !ids.has(id));
    for (const [i, id] of receive.entries()) {
      if (!bodies.has(id)) { done.missing += 1; continue; }
      progress(`受け取っています ${i + 1} / ${receive.length}`, i / receive.length);
      await adapter.put({ ...await drive.read(bodies.get(id)), ...plainValues(state.records[id].f), id });
      done.received += 1;
    }

    progress('仕上げています…', 1);
    for (const id of ids) {
      const r = state.records[id];
      if (isDeleted(r)) { await adapter.remove(id); done.removed += 1; continue; }
      const record = await adapter.get(id);
      const values = plainValues(r.f);
      if (Object.entries(values).some(([k, v]) => JSON.stringify(record[k] ?? null) !== JSON.stringify(v))) await adapter.put({ ...record, ...values });
    }
    await adapter.setAppValues(plainValues(state.app));
    const device = read('device', null) || crypto.randomUUID();
    write('device', device);
    const own = files.find((f) => f.kind === 'state' && f.key === device);
    await drive.write({ id: own?.id, name: `state_${device}.json`, kind: 'state', key: device, data: state });
    await adapter.saveState(state);
    write('marks', { a: {}, d: {} });
    write('account', { ...account, lastAt: Date.now() });
    // 消したものは、状態を書き終えてからゴミ箱へ(30日以内なら Google ドライブで戻せる)
    for (const f of files) if (f.kind === 'record' && state.records[f.key] && isDeleted(state.records[f.key])) await drive.trash(f.id);
    return done;
  }

  /* ---------- 画面 ---------- */

  const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };

  function dialog(title) {
    const text = el('p');
    const bar = el('progress', { max: 1, value: 0, hidden: true });
    const buttons = el('div', { className: 'syncButtons' });
    const root = el('div', { id: 'syncDialog' }, el('div', { className: 'syncCard' }, el('h2', { textContent: title }), text, bar, buttons));
    root.setAttribute('role', 'dialog');
    document.body.append(root);
    return {
      say(message, ratio) { text.textContent = message; bar.hidden = ratio === undefined; if (ratio !== undefined) bar.value = ratio; },
      buttons(...list) { buttons.replaceChildren(...list.map(([label, onclick, main]) => el('button', { type: 'button', textContent: label, onclick, className: main ? 'syncMain' : '' }))); },
      close() { root.remove(); },
    };
  }

  function tell(message) {
    const d = dialog('Google ドライブと同期');
    d.say(message);
    d.buttons(['閉じる', () => d.close(), true]);
  }
  const errorText = (e) => e.text || ERRORS[e.code] || `同期できませんでした(${e.code || e.message})。データは消えていません。`;

  /** 入力中のメモが保存されるのを待つ */
  const settle = () => { document.activeElement?.blur(); return new Promise((r) => { setTimeout(r, 600); }); };
  const connect = async (hint) => { await settle(); connection.start(hint); };

  async function syncNow() {
    if (running) return;
    running = true;
    const abort = new AbortController();
    const d = dialog('Google ドライブと同期');
    d.buttons(['中止', () => abort.abort()]);
    d.say('準備しています…');
    let lock = null;
    let result = '';
    try {
      await settle();
      lock = await navigator.wakeLock?.request('screen').catch(() => null);
      navigator.storage?.persist?.().catch(() => {});
      applying = true;
      const r = await run((m, ratio) => d.say(m, ratio), abort.signal);
      const parts = [[r.sent, '件を送りました'], [r.received, '件を受け取りました'], [r.removed, '件を、ほかの端末での削除に合わせて消しました']]
        .filter(([n]) => n).map(([n, t]) => `${n}${t}`);
      if (r.missing) parts.push(`${r.missing}件は、ドライブに中身が見つからず受け取れませんでした`);
      result = parts.length ? `同期が終わりました。${parts.join('。')}。` : '同期が終わりました。';
    } catch (e) {
      console.warn(e);
      if (e.code === 'expired') connection.forget();
      result = errorText(e);
    } finally {
      // 件数が多いと、表の作り直しに時間がかかる。その間は「中止」を出さない
      d.say(`${result}\n\n画面を更新しています…`);
      d.buttons();
      await Promise.resolve().then(() => adapter.changed()).catch((e) => { console.warn(e); result += '\n\n画面を更新できませんでした。ページを開き直してください。'; });
      applying = false;
      running = false;
      lock?.release().catch(() => {});
      d.say(result);
      d.buttons(['閉じる', () => d.close(), true]);
      showStatus();
    }
  }

  function press() {
    if (running) return;
    if (!navigator.onLine) { tell(ERRORS.network); return; }
    if (connection.token()) { syncNow(); return; }
    const account = read('account', null);
    if (account) { connect(account.emailAddress); return; }
    const d = dialog('Google ドライブと同期');
    d.say(`この端末のデータを、あなたの Google ドライブの「${adapter.appName}」フォルダに保存し、ほかの端末と合わせます。アプリが触れるのは、このアプリが作ったファイルだけです。\n\n初めての同期の前に、「バックアップを書き出す」で控えを取っておくと安心です。`);
    d.buttons(['Google に接続して同期', () => connect(), true], ['やめる', () => d.close()]);
  }

  let status = null;
  function showStatus() {
    const a = read('account', null);
    status.hidden = !a;
    if (!a) return;
    status.replaceChildren(`最後の同期 ${new Date(a.lastAt).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })}(${a.emailAddress}) `,
      el('button', { type: 'button', textContent: '接続を外す', onclick: async () => {
        if (!confirm('Google ドライブとの接続を外しますか?この端末のデータも、ドライブのデータも消えません。')) return;
        connection.forget();
        localStorage.removeItem(key('account'));
        write('marks', { a: {}, d: {} });
        await adapter.saveState(null);
        showStatus();
      } }));
  }

  /** button: 「同期」のボタン、statusBox: 最後の同期を出す場所 */
  function start({ button, statusBox }) {
    status = statusBox;
    button.hidden = false;
    button.addEventListener('click', press);
    showStatus();
    try { if (connection.takeReturn()) syncNow(); } catch (e) { tell(errorText(e)); }
  }

  return { start, saved, deleted, connected };
}
