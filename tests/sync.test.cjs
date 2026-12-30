// Google ドライブ同期の自動テスト。node tests/sync.test.cjs [元の v3c の html](Playwright が要る)
// Google の応答だけを偽物にして、同じドライブを2台(2つのブラウザの環境)で使う。
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png' };
const server = http.createServer((req, res) => {
  if (req.url === '/original' && process.argv[2]) { res.writeHead(200, { 'content-type': 'text/html' }).end(fs.readFileSync(process.argv[2])); return; }
  const file = path.join(ROOT, new URL(req.url, 'http://x').pathname.replace(/^\/race-explorer\//, '') || 'index.html');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file).slice(1)] || 'text/plain' }).end(fs.readFileSync(file));
});

function newDrive() { return { files: new Map(), n: 0, uploads: new Map(), account: 'swimmer@example.com', consents: 0 }; }
const live = (drive, kind) => [...drive.files.values()].filter((f) => !f.trashed && f.appProperties.kind === kind);

async function device(browser, drive) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, acceptDownloads: true });
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' };
  await context.route(/^https:/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const m = req.method();
    const json = (body, status = 200, headers = {}) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'access-control-allow-headers': 'authorization,content-type' } });
    if (url.hostname === 'accounts.google.com') {
      const q = url.searchParams;
      drive.consents += 1; drive.last = q;
      const p = drive.deny ? { error: 'access_denied', state: q.get('state') } : { access_token: 'tok', expires_in: '3599', scope: drive.noScope ? '' : q.get('scope'), state: q.get('state') };
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(`${q.get('redirect_uri')}#${new URLSearchParams(p)}`)})</script>` });
    }
    if (req.headers().authorization !== 'Bearer tok' || drive.expired) return json({ error: {} }, 401);
    if (drive.failAfter !== undefined && drive.failAfter-- <= 0) return route.abort('failed');
    const p = url.pathname;
    if (p.endsWith('/about')) return json({ user: { emailAddress: drive.account, permissionId: drive.account } });
    if (p === '/drive/v3/files' && m === 'GET') return json({ files: [...drive.files.values()].filter((f) => !f.trashed).map(({ id, appProperties }) => ({ id, appProperties })) });
    if (p === '/drive/v3/files') { const id = `f${++drive.n}`; drive.files.set(id, { id, ...req.postDataJSON() }); return json({ id }); }
    if (p.startsWith('/upload/')) {
      if (m !== 'PUT') { const u = `u${++drive.n}`; drive.uploads.set(u, { id: p.split('/files/')[1], meta: req.postDataJSON() }); return json({}, 200, { location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${u}` }); }
      const { id = `f${++drive.n}`, meta } = drive.uploads.get(url.searchParams.get('upload_id'));
      drive.files.set(id, { ...(drive.files.get(id) || {}), ...meta, id, data: req.postData() });
      return json({ id });
    }
    const f = drive.files.get(p.split('/').pop());
    if (m === 'PATCH') { Object.assign(f, req.postDataJSON()); return json({ id: f.id }); }
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: f.data });
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => { throw e; });
  page.on('dialog', (d) => { (page.dialogs ||= []).push(d.message()); (page.answers?.length ? page.answers.shift() : true) ? d.accept() : d.dismiss(); });
  await page.goto(server.url); await page.locator('#syncBtn').waitFor();
  return page;
}

const race = (n, more = {}) => ({ name: `RA_${n}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
  app: 'RACE ANALYZER', version: 'v13u', saved: `2026-01-0${n}T00:00:00.000Z`, data: { sources: [{ calibType: more.calib || 'tile' }] },
  results: { meta: { date: `2026-01-0${n}`, meet: `大会${n}`, swimmer: more.swimmer || '選手1', event: more.event || '50Fr', pool: 25, distance: 50, finalTime: 25 + n / 10 },
    rows: [['スタートと全体', '公式RT', `0.6${n}`, 's'], ['スタートと全体', 'ストローク数', `${30 + n}`, '回'], ['通過時刻', '15m / 時刻', `6.${n}0`, 's'], ['通過時刻', '15m / 区分', '推定', ''], ['ターン', 'ターン損失(+ 遅い / − 速い) / 25m', `+0.${n}0`, 's'], ['ターン', '基準タイム(直前の泳速で15m) / 25m', '8.00', 's'],
      ['スタート(腰トレース・3次元推定)', '離台時の腰の位置 X / 高さ', `0.1${n} / 1.0${n}`, 'm']].map(([table, item, value, unit]) => ({ table, item, value, unit, sd: '' })) } })) });
const all = (page) => page.evaluate(() => new Promise((res) => { const o = indexedDB.open('race-explorer'); o.onsuccess = () => { const q = o.result.transaction('races').objectStore('races').getAll(); q.onsuccess = () => { o.result.close(); res(q.result.filter((r) => r.id !== '__settings__').sort((a, b) => a.order - b.order)); }; }; }));
const load = async (page, ...files) => { await page.setInputFiles('#importFile', files); await page.waitForFunction(() => /取り込み \d+件/.test(document.getElementById('msg').textContent)); };
const names = async (page) => (await all(page)).map((r) => r.sourceFileName);
const manage = async (page) => { if (await page.locator('#mngBox').isHidden()) await page.locator('#mngBtn').click(); };
const remove = async (page, date) => { const n = (await all(page)).length; await manage(page); if ((await page.locator('#delMode').innerText()) === 'レースを削除') await page.locator('#delMode').click(); const x = page.locator('thead th', { hasText: date }).locator('button'); await x.click(); await x.click(); await page.waitForFunction((k) => document.querySelectorAll('thead th').length === k, n); await page.locator('#delMode').click(); };
const wipe = async (page) => { await manage(page); await page.locator('#wipeBtn').click(); await page.locator('#wipeBtn').click(); await page.locator('.empty').waitFor(); };
const table = (page) => page.locator('#tableWrap').innerHTML().then((h) => h.replace(/data-(del|base)="[^"]*"/g, ''));

async function sync(page) {
  await page.locator('#syncBtn').click();
  const connect = page.getByRole('button', { name: 'Google に接続して同期' });
  const close = page.locator('#syncDialog button', { hasText: '閉じる' });
  await connect.or(page.locator('#syncDialog')).first().waitFor();
  if (await connect.count()) await connect.click();
  await close.waitFor({ timeout: 30000 });
  const text = await page.locator('#syncDialog p').innerText();
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/re-sync.png` });
  await close.click();
  return text;
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.url = `http://localhost:${server.address().port}/race-explorer/`;
  const browser = await chromium.launch();
  const tests = [];
  const test = (name, fn) => tests.push(async () => { const drive = newDrive(); const a = await device(browser, drive); const b = await device(browser, drive); await fn(a, b, drive); await a.context().close(); await b.context().close(); console.log('ok  ', name); });
  try {
    test('接続しなくても使える。2台目に中身と並び順がそのまま届く', async (a, b, drive) => {
      await load(a, race(1), race(2), race(3)); assert.equal(drive.consents, 0);
      await a.locator('button[data-mv="1"]').first().click(); await a.waitForFunction(() => /01-02/.test(document.querySelectorAll('thead th')[1].textContent));
      assert.match(await sync(a), /3件を送りました/);
      assert.equal(drive.last.get('redirect_uri'), server.url); assert.equal(drive.last.get('scope'), 'https://www.googleapis.com/auth/drive.file');
      assert.equal(a.url(), server.url); assert.equal(live(drive, 'folder')[0].name, 'RACE EXPLORER');
      assert.match(await sync(b), /3件を受け取りました/);
      assert.deepEqual(await all(b), await all(a)); assert.deepEqual(await names(b), ['RA_2.json', 'RA_1.json', 'RA_3.json']);
      const n = drive.n; assert.equal(await sync(a), '同期が終わりました。'); assert.equal(drive.consents, 2); assert(drive.n - n <= 1, '変わらなければ中身は送らない');
    });
    test('泳者タブと種目タブの並び順も届く', async (a, b) => {
      await load(a, race(1, { swimmer: '選手1' }), race(2, { swimmer: '選手2' })); await manage(a);
      await a.locator('#sortBtn').click(); await a.locator('#ovTabs button[data-k=swim]').click();
      const h = a.locator('.srow .h'); const p = await h.nth(0).boundingBox(); const q = await a.locator('.srow').nth(1).boundingBox();
      await a.mouse.move(p.x + 5, p.y + 5); await a.mouse.down(); await a.mouse.move(p.x + 5, q.y + q.height - 2, { steps: 5 }); await a.mouse.up(); await a.locator('#ovDone').click();
      await a.waitForFunction(() => /選手2.*選手1/.test(document.getElementById('swimTabs').textContent));
      await sync(a); await sync(b); assert.match(await b.locator('#swimTabs').innerText(), /選手2[\s\S]*選手1/);
      await sync(a); assert.match(await a.locator('#swimTabs').innerText(), /選手2[\s\S]*選手1/);
    });
    test('削除はもう1台にも届き、復活しない。ドライブではゴミ箱へ', async (a, b, drive) => {
      await load(a, race(1), race(2), race(3)); await sync(a); await sync(b);
      await remove(a, '2026-01-02'); await sync(a); assert.equal(live(drive, 'record').length, 2); assert.equal([...drive.files.values()].filter((f) => f.trashed).length, 1);
      assert.match(await sync(b), /1件を、ほかの端末での削除/); assert.deepEqual(await names(b), ['RA_1.json', 'RA_3.json']);
      await sync(a); assert.deepEqual(await names(a), ['RA_1.json', 'RA_3.json']);
      await load(b, race(2)); await sync(b); await sync(a); assert.equal((await names(a)).length, 3); // 取り込み直せば戻る
    });
    test('全データを削除:この端末だけなら次の同期で戻る。ドライブからも選べる。接続前の削除はドライブに及ばない', async (a, b, drive) => {
      await load(b, race(1)); await wipe(b); assert.equal(b.dialogs, undefined);
      await load(a, race(1), race(2)); await sync(a); assert.match(await sync(b), /2件を受け取りました/);
      b.answers = [false]; await wipe(b); await sync(b); assert.equal((await all(b)).length, 2);
      b.answers = [true]; await wipe(b); await sync(b); await sync(a);
      assert.equal((await all(a)).length, 0); assert.equal(live(drive, 'record').length, 0);
    });
    test('端末のデータがブラウザに消されても、ドライブの分は消えずに戻る', async (a, b, drive) => {
      await load(a, race(1), race(2)); await sync(a);
      await a.evaluate(() => new Promise((r) => { const o = indexedDB.open('race-explorer'); o.onsuccess = () => { const t = o.result.transaction('races', 'readwrite'); t.objectStore('races').clear(); t.oncomplete = r; }; }));
      await a.reload(); await a.locator('.empty').waitFor();
      assert.match(await sync(a), /2件を受け取りました/); assert.equal(live(drive, 'record').length, 2);
    });
    test('2台で同じ分析データを取り込んでいても1件になる。並び順の番号は重ならない', async (a, b, drive) => {
      await load(a, race(1), race(2)); await load(b, race(2), race(3)); await sync(a); await sync(b); await sync(a);
      const strip = (l) => l.map(({ importedAt, ...r }) => r); // 取り込んだ日時だけは、それぞれの端末のまま
      const [p, q] = [strip(await all(a)), strip(await all(b))]; assert.deepEqual(p, q); assert.equal(p.length, 3); assert.equal(live(drive, 'record').length, 3);
      assert.equal(new Set(p.map((s) => s.order)).size, 3);
    });
    test('校正の方式の更新も届く', async (a, b) => {
      await load(a, race(1, { calib: 'rope' })); await sync(a); await sync(b);
      await load(a, race(1, { calib: 'pole' })); await a.waitForFunction(() => /省略 1件/.test(document.getElementById('msg').textContent)); await sync(a); await sync(b); assert.equal((await all(b))[0].calib, 'pole');
    });
    test('途中で通信が切れても壊れず、次は続きから。許可の取りやめ・別のアカウントでは何も変えない', async (a, b, drive) => {
      await load(a, race(1), race(2), race(3)); drive.deny = true; assert.match(await sync(a), /取りやめ/); drive.deny = false; assert.equal(drive.files.size, 0);
      drive.failAfter = 6; assert.match(await sync(a), /通信が途切れました/); const sent = live(drive, 'record').length; assert(sent >= 1 && sent < 3);
      delete drive.failAfter; assert.match(await sync(a), new RegExp(`${3 - sent}件を送りました`)); await sync(b); assert.deepEqual(await all(b), await all(a));
      const n = drive.files.size; drive.account = 'other@example.com'; assert.match(await sync(a), /違う Google アカウント/); assert.equal(drive.files.size, n);
      await manage(a); assert.match(await a.locator('#syncStatus').innerText(), /最後の同期.*swimmer@example\.com/);
      if (process.env.SHOT) await a.screenshot({ path: `${process.env.SHOT}/re-app.png` });
      await a.getByRole('button', { name: '接続を外す' }).click(); await a.locator('#syncStatus').waitFor({ state: 'hidden' }); assert.equal((await all(a)).length, 3);
    });
    test('バックアップの書き出しと読み込みは今までどおり', async (a, b) => {
      await a.evaluate(() => { delete window.showSaveFilePicker; }); await load(a, race(1), race(2)); await manage(a);
      const [d] = await Promise.all([a.waitForEvent('download'), a.locator('#backupBtn').click()]);
      const o = JSON.parse(fs.readFileSync(await d.path(), 'utf8')); assert.deepEqual(o.races.sort((x, y) => x.order - y.order), await all(a)); assert.deepEqual(Object.keys(o), ['app', 'kind', 'version', 'exportedAt', 'count', 'settings', 'races']);
      await sync(a); await b.setInputFiles('#restoreFile', await d.path()); await b.waitForFunction(() => /2件を読み込みました/.test(document.getElementById('msg').textContent));
      await sync(b); assert.equal((await all(b)).length, 2);
    });
    test('手入力:通過だけで計算され、編集も、もう1台に届く', async (a, b, drive) => {
      const fill = (p, sel, v) => p.locator(`#mfBody ${sel}`).fill(v);
      await a.locator('#manualBtn').click(); await a.locator('#mfSave').click(); assert.match(await a.locator('#mfErr').innerText(), /1つ以上/);
      await fill(a, '[data-f=swimmer]', '選手1'); await fill(a, '[data-f=date]', '2020-05-01'); await fill(a, '[data-f=time]', '30.40');
      for (const [d, t] of [[15, '7.84'], [20, '10.94'], [25, '14.71'], [35, '20.35'], [45, '26.79']]) await fill(a, `[data-p="${d}"]`, t);
      await fill(a, '[data-p="40"]', 'abc'); await a.locator('#mfSave').click(); assert.match(await a.locator('#mfErr').innerText(), /読めません/);
      await fill(a, '[data-p="40"]', '１９．０'); await a.locator('#mfSave').click(); assert.match(await a.locator('#mfErr').innerText(), /早い時刻/);
      await fill(a, '[data-p="40"]', ''); await a.locator('#mfSave').click(); await a.locator('#mf').waitFor({ state: 'hidden' });
      const row = (p, item) => all(p).then((l) => l[0].rows.find((r) => r.item === item)?.value);
      assert.equal(await row(a, 'ターン損失(+ 遅い / − 速い) / 25m'), '+0.11'); assert.equal(await row(a, '40m / 時刻'), undefined);
      await sync(a); await sync(b); assert.deepEqual(await all(b), await all(a));
      await b.locator('button[data-edit]').click(); await fill(b, '[data-p="15"]', '7.94'); await b.locator('#mfSave').click(); await b.locator('#mf').waitFor({ state: 'hidden' });
      await sync(b); await sync(a); assert.match(await a.locator('#tableWrap').innerText(), /7\.94/); assert.equal((await all(a))[0].manual.pass[15], '7.94'); assert.equal(live(drive, 'record').length, 1);
    });
    if (process.argv[2]) test('比較表は元の v3c と同じ', async (a, b) => {
      await b.goto(`${new URL(server.url).origin}/original`);
      const files = [race(1), race(2, { calib: 'rope' }), race(3, { event: '100Fr' })];
      const out = []; // 保管庫を共有するので、1つずつ
      for (const p of [a, b]) { await load(p, ...files); await p.locator('#showPm').check(); await p.locator('button[data-det]').first().click(); out.push([await table(p), (await all(p)).map(({ id, importedAt, ...r }) => r)]); }
      assert(out[0][0].length > 2000); assert.deepEqual(out[0], out[1]);
    });
    test('表の作り直しが遅くても失敗しても、終わったことが分かり、閉じられる', async (a) => {
      await load(a, race(1)); await sync(a); await a.evaluate(() => { window.raceStore.reload = () => new Promise((_, no) => setTimeout(() => no(new Error('x')), 700)); });
      await a.locator('#syncBtn').click(); await a.locator('#syncDialog p', { hasText: '画面を更新しています' }).waitFor(); assert.equal(await a.locator('#syncDialog button').count(), 0);
      await a.locator('#syncDialog button', { hasText: '閉じる' }).waitFor(); assert.match(await a.locator('#syncDialog p').innerText(), /同期が終わりました[\s\S]*開き直して/);
    });
    // 互いに関係しないので、3つずつ並べて走らせる
    await Promise.all([0, 1, 2].map(async () => { while (tests.length) await tests.shift()(); }));
  } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
