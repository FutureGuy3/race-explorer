// Google ドライブへの接続と読み書き。アプリの中身には依存しない。
// 使う権限は drive.file(このアプリが作ったファイルだけ)。ドライブのほかのファイルは見えない。
import { GOOGLE_WEB_CLIENT_ID } from './config.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const failure = (code, message = code) => Object.assign(new Error(message), { code });

/** アプリの入口の URL。Google に「承認済みのリダイレクト URI」として登録する値 */
export const appBaseUrl = () => new URL('./', location.href.split(/[?#]/)[0]).href;

/* ---------- 接続(許可は約1時間で切れる。サーバーがないので延長はできない) ---------- */

export function createConnection(storageKey) {
  const PENDING = `${storageKey}.pending`; // ホーム画面のアプリでは sessionStorage が残らないことがあるので localStorage
  const TOKEN = `${storageKey}.token`;
  return {
    /** 画面ごと Google に移って許可をもらう(ポップアップは iPad のホーム画面で結果が届かないことがある) */
    start(loginHint) {
      const state = crypto.randomUUID();
      localStorage.setItem(PENDING, state);
      const q = new URLSearchParams({ client_id: GOOGLE_WEB_CLIENT_ID, redirect_uri: appBaseUrl(), response_type: 'token', scope: SCOPE, state });
      if (loginHint) q.set('login_hint', loginHint); else q.set('prompt', 'select_account');
      location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
    },
    /** Google から戻ってきた直後なら true(許可が得られなければ例外)。URL からは消す */
    takeReturn() {
      const p = new URLSearchParams(location.hash.slice(1));
      if (!p.has('state') || !(p.has('access_token') || p.has('error'))) return false;
      history.replaceState(null, '', appBaseUrl());
      const pending = localStorage.getItem(PENDING);
      localStorage.removeItem(PENDING);
      if (!pending || p.get('state') !== pending) throw failure('state-mismatch');
      if (p.has('error')) throw failure(p.get('error'));
      if (!(p.get('scope') || '').split(' ').includes(SCOPE)) throw failure('scope-missing');
      sessionStorage.setItem(TOKEN, JSON.stringify({ t: p.get('access_token'), until: Date.now() + (Number(p.get('expires_in')) - 60) * 1000 }));
      return true;
    },
    token() {
      try {
        const x = JSON.parse(sessionStorage.getItem(TOKEN));
        return x && x.until > Date.now() ? x.t : null;
      } catch { return null; }
    },
    forget() { sessionStorage.removeItem(TOKEN); },
  };
}

/* ---------- 読み書き ---------- */

export function createDrive({ token, appId, folderName, signal }) {
  async function call(url, init = {}) {
    for (let tries = 0; ; tries += 1) {
      let res;
      try {
        res = await fetch(url, { ...init, signal, headers: { ...init.headers, authorization: `Bearer ${token}` } });
      } catch (e) {
        if (signal?.aborted) throw failure('aborted');
        if (tries < 2) { await wait(tries); continue; }
        throw failure('network', e.message);
      }
      if (res.ok) return res;
      const body = await res.text();
      const busy = res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimitExceeded/i.test(body));
      if (busy && tries < 4) { await wait(tries); continue; }
      if (res.status === 401) throw failure('expired');
      if (/storageQuotaExceeded/.test(body)) throw failure('drive-full');
      if (/accessNotConfigured|SERVICE_DISABLED/.test(body)) throw failure('api-disabled');
      throw failure(`drive-${res.status}`, body.slice(0, 200));
    }
  }
  const wait = (n) => new Promise((r) => { setTimeout(r, 500 * 2 ** n); });
  const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let folder = null;

  async function folderId() {
    if (!folder) {
      folder = (await (await call(`${API}/files?fields=id`, json('POST', {
        name: folderName, mimeType: 'application/vnd.google-apps.folder', appProperties: { app: appId, kind: 'folder' },
      }))).json()).id;
    }
    return folder;
  }

  return {
    async account() {
      return (await (await call(`${API}/about?fields=user(emailAddress,permissionId)`)).json()).user;
    },
    /** このアプリが作ったファイルの一覧(ゴミ箱は除く)→ [{ id, kind, key }] */
    async list() {
      const out = [];
      let pageToken = '';
      do {
        const q = new URLSearchParams({
          q: `appProperties has { key='app' and value='${appId}' } and trashed=false`,
          fields: 'nextPageToken,files(id,appProperties,createdTime)', pageSize: '1000', orderBy: 'createdTime',
        });
        if (pageToken) q.set('pageToken', pageToken);
        const page = await (await call(`${API}/files?${q}`)).json();
        for (const f of page.files) out.push({ id: f.id, kind: f.appProperties.kind, key: f.appProperties.key });
        pageToken = page.nextPageToken;
      } while (pageToken);
      folder = out.find((f) => f.kind === 'folder')?.id || null;
      return out;
    },
    async read(id) { return (await call(`${API}/files/${id}?alt=media`)).json(); },
    /** id があれば上書き、なければ新しく作る。5MB を超えても送れる方式(resumable) */
    async write({ id, name, kind, key, data }) {
      const meta = id ? {} : { name, parents: [await folderId()], appProperties: { app: appId, kind, key } };
      const start = await call(`${UPLOAD}${id ? `/${id}` : ''}?uploadType=resumable&fields=id`, json(id ? 'PATCH' : 'POST', meta));
      const res = await call(start.headers.get('location'), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: new Blob([JSON.stringify(data)]) });
      return (await res.json()).id;
    },
    async trash(id) { await call(`${API}/files/${id}?fields=id`, json('PATCH', { trashed: true })); },
  };
}
