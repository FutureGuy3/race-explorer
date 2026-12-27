// 端末ごとの状態を合わせる計算だけ(通信も保存もしない)。
// 状態 = {
//   records: { id: { k: 同じ元データかを見分ける文字列, a: 最後に保存した時刻, d: 消した時刻, f: { 項目: [値, 変えた時刻] } } },
//   app: { 名前: [値, 変えた時刻] },
// }
// 項目ごとに新しいほうを採るので、端末 A でメモ、端末 B で並び順を変えても両方残る。
// どの順番で合わせても同じ結果になるので、端末ごとに自分の状態ファイルだけを書けばよい(上書きの競合が起きない)。

export const emptyState = () => ({ v: 1, records: {}, app: {} });
export const isDeleted = (r) => (r.d || 0) > (r.a || 0);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 時刻が同じなら、内容の多いほう(初回の同期で、空のメモが書いたメモを消さないように) */
function newer(a, b) {
  if (!a || !b) return a || b;
  if (a[1] !== b[1]) return a[1] > b[1] ? a : b;
  const x = JSON.stringify(a[0]);
  const y = JSON.stringify(b[0]);
  if (x.length !== y.length) return x.length > y.length ? a : b;
  return x >= y ? a : b;
}

function mergeValues(a = {}, b = {}) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = newer(a[k], b[k]);
  return out;
}

export function mergeStates(states) {
  const out = emptyState();
  for (const s of states) {
    for (const [id, r] of Object.entries(s.records || {})) {
      const o = out.records[id];
      out.records[id] = o
        ? { k: o.k || r.k, a: Math.max(o.a, r.a), d: Math.max(o.d, r.d), f: mergeValues(o.f, r.f) }
        : { k: r.k, a: r.a || 0, d: r.d || 0, f: { ...r.f } };
    }
    out.app = mergeValues(out.app, s.app);
  }
  return out;
}

/** values のうち、前回から変わった項目だけに時刻 at を付けて足す */
export function stampValues(target, values, at) {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) { if (target[k] && target[k][0] !== null) target[k] = [null, at]; continue; }
    if (!target[k] || !same(target[k][0], v)) target[k] = [v, at];
  }
}

export const plainValues = (f) => Object.fromEntries(Object.entries(f).map(([k, [v]]) => [k, v]));
