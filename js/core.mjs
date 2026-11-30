// 数量拾いの中核（ブラウザ・Node 共通）。poc/takeoff_extract.py・takeoff_rules.py・takeoff_checks.py・run_project.py の移植。
// 入力は ezjww の readDxfDocument(bytes, ブロック展開あり) が返す図面データ（DXF 形式の要素一覧）。
// ブロック（設計図をまとめて貼った図面で多い）を展開した中身も読むため、readDocument ではなく DXF 形式を使う。
// 図面はどこにも送らず、この中だけで処理する。

// ---------------------------------------------------------------- 共通

export const nfkc = (s) => (s ?? "").normalize("NFKC");
const nows = (s) => nfkc(s).replace(/\s+/g, "");
const r2 = (v) => Math.round(v * 100) / 100;
const r1 = (v) => Math.round(v * 10) / 10;

/** ezjww の readDxfDocument に渡すオプション（npm 版の書き方）。ブラウザ版（vendor）は位置引数で同じ値を渡す。 */
export const DXF_OPTIONS = { explodeInserts: true, maxBlockNesting: 32 };

export function loadTexts(doc) {
  return doc.entities.filter((e) => e.type === "TEXT").map((t) => ({
    raw: t.content, text: nfkc(t.content).trim(),
    x: r2(t.x), y: r2(t.y), end_x: r2(t.end_x), end_y: r2(t.end_y),
    rot: r1(t.rotation ?? 0), layer: t.layer, size: t.height,
  }));
}

export function loadLines(doc) {
  return doc.entities.filter((e) => e.type === "LINE").map((l) => [l.x1, l.y1, l.x2, l.y2]);
}

const ev = (t) => ({ text: t.raw, x: t.x, y: t.y, rot: t.rot });
const firstMin = (arr, keyFn) => {        // Python の min(key=...) と同じく、同点なら先のもの
  let best = null, bk = null;
  for (const a of arr) { const k = keyFn(a); if (best === null || cmp(k, bk) < 0) { best = a; bk = k; } }
  return best;
};
const cmp = (a, b) => {                    // 数値・真偽値・配列（タプル）の比較
  if (Array.isArray(a)) { for (let i = 0; i < a.length; i++) { const c = cmp(a[i], b[i]); if (c) return c; } return 0; }
  return (+a) - (+b);
};

// ---------------------------------------------------------------- 規則（入力シート）

// 管種 → 外径 (m)。土被りの換算値は図面ごとに推定する（runChecks）。ここは推定できないときの既定値
export const PIPE_OD = { "VUφ150": 0.165, "VUφ200": 0.216, "VUφ250": 0.267 };
// 入力シートのコード（仮。説明会の投影画面から読んだもの）
export const PIPE_CODE = { "VUφ150": 1, "VUφ200": 2, "VUφ250": 3 };
export const MH_CODE = { "管止め": 1, "組立1号": 2, "点検孔": 3 };

export const PIPE_COLUMNS = [
  "路線番号", "測点番号(下流側)", "人孔種別(下流側)", "人孔コード(下流側)",
  "測点番号(上流側)", "人孔種別(上流側)", "人孔コード(上流側)",
  "管種・管径", "管種コード", "区間距離", "土被り(下流側)", "土被り(上流側)", "国費/単独",
  "基礎材", "外副管", "舗装幅員", "表層+プライム", "上層(瀝安)", "路盤上層(粒調)", "路盤下層(RC-40)",
  "舗装切断", "仮舗装", "バックホウ規格",
];
export const PIPE_FILLED = PIPE_COLUMNS.slice(0, 13);
// 標準横断図・舗装構成図から拾う列（図面にあれば）
export const SECTION_COLUMNS = ["基礎材", "舗装幅員", "表層+プライム", "上層(瀝安)", "路盤上層(粒調)", "路盤下層(RC-40)"];
export const PIPE_FILLED_ALL = [...PIPE_FILLED, ...SECTION_COLUMNS];
export const BASE_CODE = { "再生砂": 1 };      // 仮（入力シートの見出し「基礎材 再生砂 1」から）
export const MH_COLUMNS = ["人孔No.", "人孔種別", "人孔深",
  "接続管種(東)", "接続管種(西)", "接続管種(南)", "接続管種(北)", "荷重", "底部工", "調整", "基礎工"];
export const MH_FILLED = MH_COLUMNS.slice(0, 3);

export const pipeOd = (pipe) => PIPE_OD[nows(pipe)];
/** 外径が分かっている管種だけ外径を返す（PRP 管など未登録の管種は null）。 */
const knownOd = (pipe) => pipeOd(pipe) ?? null;
/** 呼び径 (m)。VUφ150 → 0.150 */
const nominalDia = (pipe) => parseInt(/φ(\d+)/.exec(pipe)[1], 10) / 1000;

export function mhKind(typeText) {
  const s = nows(typeText ?? "");
  if (!s) return null;
  for (const [pat, kind] of [[/レジン製?1号/, "レジン製1号"], [/組立1号|1号組立/, "組立1号"], [/組立2号|2号組立/, "組立2号"], [/組立3号|3号組立/, "組立3号"],
    [/楕円/, "組立楕円"], [/小型/, "小型"], [/点検/, "点検孔"], [/管止/, "管止め"]]) {
    if (pat.test(s)) return kind;
  }
  return s;
}

/** 管路全体の流れ。+1 = 左が上流、-1 = 左が下流。区間ごとの向きの多数決（1か所の誤記でひっくり返らない）。 */
export function flowDirection(work) {
  const mh = work.mh, spans = work.spans ?? [];
  let votes = 0;
  for (let k = 0; k < mh.length - 1; k++) {
    if (k < spans.length && spans[k].is_break) continue;       // 枝線の折り返し（実在しない区間）
    const a = mh[k].invR, b = mh[k + 1].invL;
    if (a != null && b != null && a !== b) votes += a > b ? 1 : -1;
  }
  if (votes) return votes > 0 ? 1 : -1;
  const first = mh[0].invR, last = mh[mh.length - 1].invL;
  return first != null && last != null && first < last ? -1 : 1;
}

function spanEnds(work, k, dir) {
  const a = work.mh[k], b = work.mh[k + 1];
  return dir > 0
    ? { up: a, dn: b, coverUp: a.coverR, coverDn: b.coverL, upIdx: k, dnIdx: k + 1 }
    : { up: b, dn: a, coverUp: b.coverL, coverDn: a.coverR, upIdx: k + 1, dnIdx: k };
}

const fmt = (v, dec) => (v == null ? "" : v.toFixed(dec));

/** 入力シート（管きょ・人孔）の行。値は図面から読んだものをそのまま使う。src は各セルの根拠（図面上の文字）。 */
export function buildInputSheet(work) {
  const dir = flowDirection(work);
  const pipeRows = [];
  work.spans.forEach((sp, k) => {
    if (sp.is_break) return;                // 枝線の折り返し（実在しない区間）は行にしない
    const e = spanEnds(work, k, dir);
    const kd = mhKind(e.dn.type), ku = mhKind(e.up.type);
    const row = Object.fromEntries(PIPE_COLUMNS.map((c) => [c, ""]));
    Object.assign(row, {
      "路線番号": sp.route ?? "",
      "測点番号(下流側)": e.dn.name, "人孔種別(下流側)": kd ?? "", "人孔コード(下流側)": MH_CODE[kd] ?? "",
      "測点番号(上流側)": e.up.name, "人孔種別(上流側)": ku ?? "", "人孔コード(上流側)": MH_CODE[ku] ?? "",
      "管種・管径": sp.pipe, "管種コード": PIPE_CODE[nows(sp.pipe)] ?? "",
      "区間距離": fmt(sp.length, 2),
      "土被り(下流側)": fmt(e.coverDn, 2), "土被り(上流側)": fmt(e.coverUp, 2),
      "国費/単独": sp.fund ?? "",
    });
    const dnSide = dir > 0 ? "coverL" : "coverR", upSide = dir > 0 ? "coverR" : "coverL";
    row._src = {
      "路線番号": sp.evidence?.route, "管種・管径": sp.evidence?.pipe, "区間距離": sp.evidence?.length ?? e.dn.evidence?.dist ?? e.up.evidence?.dist,
      "測点番号(下流側)": e.dn.evidence?.station, "測点番号(上流側)": e.up.evidence?.station,
      "人孔種別(下流側)": e.dn.evidence?.type, "人孔種別(上流側)": e.up.evidence?.type,
      "土被り(下流側)": e.dn.evidence?.[dnSide], "土被り(上流側)": e.up.evidence?.[upSide], "国費/単独": sp.evidence?.fund,
    };
    if (work.section) for (const col of SECTION_COLUMNS) {
      if (work.section.values[col] == null) continue;
      row[col] = work.section.values[col];
      row._src[col] = work.section.evidence[col];
    }
    row._span = k;
    pipeRows.push(row);
  });
  const mhRows = [], seen = new Set();
  work.mh.forEach((m, k) => {
    // 人孔でない点・既設人孔は除く。折り返しで2回出る人孔は1行だけ
    if (m.point_only || m.existing || seen.has(m.name)) return;
    seen.add(m.name);
    const row = Object.fromEntries(MH_COLUMNS.map((c) => [c, ""]));
    Object.assign(row, { "人孔No.": m.name, "人孔種別": mhKind(m.type) ?? "", "人孔深": fmt(m.depth, 3) });
    row._src = { "人孔No.": m.evidence?.station, "人孔種別": m.evidence?.type, "人孔深": m.evidence?.depth ?? m.evidence?.type };
    row._mh = k;
    mhRows.push(row);
  });
  return { "管きょ": pipeRows, "人孔": mhRows, direction: dir };
}

// ---------------------------------------------------------------- 縦断図の抽出

const SYNONYMS = {
  route: ["管路番号", "路線番号", "管渠番号"],
  pipe: ["管種・管径", "管種管径", "管径", "管種"],
  slope: ["勾配(‰)", "勾配", "管渠勾配"],
  length: ["延長(m)", "延長", "区間延長", "管渠延長"],
  depth: ["人孔深", "マンホール深", "MH深", "人孔深さ"],
  cover: ["土被り", "土かぶり"],
  invert: ["計画管底高", "管底高"],
  ground: ["計画地盤高", "地盤高"],
  cum: ["追加距離", "累加距離", "累計距離"],
  dist: ["単距離", "区間距離"],
  station: ["測点", "マンホール番号", "人孔番号"],
};
export const ROW_LABELS = { route: "管路番号", pipe: "管径", slope: "勾配", length: "延長", depth: "人孔深", cover: "土被り",
  invert: "管底高", ground: "地盤高", cum: "追加距離", dist: "区間距離", station: "測点" };
const LABEL_TO_KEY = Object.fromEntries(Object.entries(SYNONYMS).flatMap(([k, ns]) => ns.map((n) => [nows(n), k])));

const MH_NAME = String.raw`(?:No\.\d+|M[A-Z]?\d*(?:-\d+)?)`;   // No.3 / M3 / MA / MB / M3-1（豊川市の実図面）
const RE_ROUTE_HEAD = /^S?\d{3,5}$/;                             // 縦積みの管路番号の先頭（S100 / 200 / 1000）
const RE_ANY_PIPE = /^(?:VU|VP|HP|RM|PRP|DIP|K1|HIVP)φ\d+$/;
const RE_CONN_INV = /^(施工済)?\s*\+?(\d+\.\d{3})$/;
// 副管「副管工φ100 H=1.23」「内副管工(西) h=0.45」（管径を書かない図面もある）
const RE_SUBPIPE = /^(?:内|外)?副管工?\s*(?:[(（]([東西南北])[)）])?\s*((?:VU|VP)?φ\d+)?\s*[Hh]\s*=\s*(\d+(?:\.\d+)?)\s*m?$/;
const RE_NUM = /^\(?(-?\d+(?:\.\d+)?)\)?$/;
const RE_PIPE = /^(?:VU|VP|HP|K1|PRP)φ\d+$/;
const RE_PIPE_LABEL = /((?:VU|VP|HP|K1|PRP)φ\d+)\s*L=(\d+(?:\.\d+)?)m\s*i=(\d+(?:\.\d+)?)‰/;
const RE_LAT_LABEL = /^((?:VU|VP)φ\d+)\s*L=(\d+(?:\.\d+)?)m$/;
const RE_MH_NAME = new RegExp(`^${MH_NAME}$`);
// 「M5 組立1号マンホール H=2.345(#)」のように、人孔深の後ろに記号が付く図面がある
const RE_PROFILE_MH = new RegExp(String.raw`^(${MH_NAME})\s+(.+?)\s+H\s*=\s*(\d+(?:\.\d+)?)\s*(\([^)]*\))?\s*m?$`);
const RE_EXISTING_MH = new RegExp(String.raw`^(${MH_NAME})\s*[(（]既設[)）]$`);   // 「MC(既設)」
const RE_POINT_ONLY = /^[KS]\d+$/;        // 種類・人孔深の注記がない点（K1, S1 など。人孔ではない変化点と思われる。要確認）
const RE_ROUTE_NO = /^\d{3,5}(?:-\d+)?$/;
const RE_SUMMARY_L = /(?:管路|管渠|管きょ)\S*工\s*L\s*=\s*(\d+(?:\.\d+)?)\s*m/;
// 豊川市の実図面の見出しの書き方「汚水管路施設延長 L=100.00m 組立1号マンホール2箇所 点検孔3箇所」（数値は架空）
const RE_HEAD_L = /(?:管路|管渠|管きょ)\S*?延長\s*L\s*=\s*(\d+(?:\.\d+)?)\s*m/;
const RE_HEAD_COUNT = /((?:組立|レジン製)\d号マンホール|組立楕円マンホール|小型マンホール|点検人?孔|管止め?)\s*(\d+)\s*箇所/g;
const RE_SUMMARY_N = /(\S+?)工\s*N\s*=\s*(\d+)\s*箇所/;
const FUND_WORDS = { "国費": "国費", "補助": "国費", "単独": "単独", "単独費": "単独", "単費": "単独", "市単": "単独", "市単独": "単独" };

/** 同じ角度で、前の文字の終点のすぐ先から始まる文字をつないで1つの注記にする。
 *  （斜めの引出し注記「MA」「組立1号マンホール」「H=2.345」を1行として読むため） */
function chainTexts(texts, gap = 3.0, angleTol = 1.0) {
  const sameAngle = (a, b) => { const d = Math.abs(a.rot - b.rot) % 360; return Math.min(d, 360 - d) <= angleTol; };
  const d2 = (a, b) => (b.x - a.end_x) ** 2 + (b.y - a.end_y) ** 2;
  const nxt = new Map();
  for (const a of texts) {
    const cands = texts.filter((b) => b !== a && sameAngle(a, b) && Math.sqrt(d2(a, b)) <= gap);
    if (cands.length) nxt.set(a, firstMin(cands, (b) => d2(a, b)));
  }
  const hasPrev = new Set(nxt.values());
  const chains = [];
  for (const a of texts) {
    if (hasPrev.has(a)) continue;
    const chain = [a], seen = new Set([a]);
    let cur = a;
    while (nxt.has(cur) && !seen.has(nxt.get(cur))) { cur = nxt.get(cur); seen.add(cur); chain.push(cur); }
    chains.push(chain);
  }
  return chains;
}

/** 接続管の注記を、それで説明がつく人孔に付け直す。
 *  - 注記の管底高が、ある人孔の自分の管（invL/invR）と同じ → その人孔の管を書き直した注記。その人孔に付け、重複の印を付ける
 *  - そうでなければ、人孔深（＝地盤高 − 最低管底高、または ＋0.02）と合う人孔を選ぶ
 *  - どちらでも決まらなければ、いちばん近い人孔のまま */
function reassignConns(mh, colX, tol = 45) {
  const conns = mh.flatMap((m, k) => m.conns.map((c) => [k, c]));
  for (const m of mh) m.conns = [];
  for (const [k0, c] of conns) {
    const x = c.evidence[0].x;
    let cands = mh.map((_, j) => j).filter((j) => Math.abs(colX[j] - x) <= tol);
    if (!cands.length) cands = [k0];
    // 同じ名前の人孔が折り返しで2回描かれることがある → 両方の管を見る
    const ownInvs = (j) => mh.filter((m) => m.name === mh[j].name).flatMap((m) => [m.invL, m.invR]).filter((v) => v != null);
    const own = (j) => ownInvs(j).some((v) => Math.abs(v - c.invert) <= 0.0015);
    const consistent = (j, extra = null) => {
      const m = mh[j], oi = ownInvs(j);
      if (m.depth == null || m.ground == null || !oi.length) return null;
      const d = m.depth - (m.ground - Math.min(...oi, ...(extra != null ? [extra] : [])));
      return Math.abs(d) <= 0.006 || Math.abs(d - 0.02) <= 0.006;
    };
    const score = (j) => {
      const before = consistent(j), after = consistent(j, c.invert);
      const breaks = before === true && after === false;      // 付けると、合っていた人孔深が合わなくなる
      const explains = before === false && after === true;    // 付けると、合わなかった人孔深が合う
      return [!own(j), breaks, !explains, Math.abs(colX[j] - x)];
    };
    const best = firstMin(cands, score);
    mh[best].conns.push(own(best) ? { ...c, duplicate_of_own_pipe: true } : c);
  }
}

export function extractProfile(doc, name = "縦断図") {
  const texts = loadTexts(doc), lines = loadLines(doc), warnings = [];
  const labels = {};
  for (const t of texts) {
    const key = LABEL_TO_KEY[nows(t.text)];
    if (key && t.rot === 0) labels[key] = t;
  }
  if (!labels.station) throw new Error("縦断図の帯に『測点』行が見つかりません。縦断図のファイルか確認してください。");
  const labelX = Math.max(...Object.values(labels).map((t) => t.x));
  // 帯の横罫線 → 行の上下境界。次の2通りの描き方に対応する:
  //   (a) 見出しから値の欄まで1本の長い線（サンプル図面）
  //   (b) 見出し欄と値の欄が別々の枠で、行ごとに枠が分かれている（豊川市の実図面）→ 見出しの x 位置を横切る水平線
  const ys = [...new Set(lines.filter(([x1, y1, x2, y2]) => Math.abs(y1 - y2) < 1e-6 && (
    (Math.abs(x2 - x1) > 100 && Math.min(x1, x2) <= labelX)
    || (Math.abs(x2 - x1) > 10 && Math.min(x1, x2) <= labelX && labelX <= Math.max(x1, x2))))
    .map(([, y1]) => r2(y1)))].sort((a, b) => a - b);
  const rowOf = (y) => { for (let i = 0; i < ys.length - 1; i++) if (ys[i] - 0.01 <= y && y <= ys[i + 1] + 0.01) return [ys[i], ys[i + 1]]; return null; };
  const rowRanges = Object.fromEntries(Object.entries(labels).map(([k, t]) => [k, rowOf(t.y)]));
  const ranges = Object.values(rowRanges).filter(Boolean);
  const bandTop = Math.max(...ranges.map((r) => r[1]));
  const bandBottom = Math.min(...ranges.map((r) => r[0]));
  // 帯の右端: 見出しのある行の罫線のうち、見出し欄のすぐ右から始まる線の右端（右側の表題欄の文字を拾わないため）
  const rowYs = new Set(ranges.flat());
  let bandRight = -Infinity;
  for (const [x1, y1, x2, y2] of lines)
    if (Math.abs(y1 - y2) < 1e-6 && rowYs.has(r2(y1)) && Math.min(x1, x2) <= labelX + 60) bandRight = Math.max(bandRight, x1, x2);
  if (bandRight === -Infinity) bandRight = Infinity;
  const textsInRow = (key) => {
    const rng = rowRanges[key];
    if (!rng) return [];
    return texts.filter((t) => t !== labels[key] && rng[0] <= t.y && t.y <= rng[1] && labelX + 10 < t.x && t.x <= bandRight);
  };

  const st = textsInRow("station").sort((a, b) => a.x - b.x);
  const colX = st.map((t) => t.x);
  const nearestCol = (x, tol = 6) => {
    if (!colX.length) return null;
    let k = 0;
    for (let i = 1; i < colX.length; i++) if (Math.abs(colX[i] - x) < Math.abs(colX[k] - x)) k = i;
    return Math.abs(colX[k] - x) < tol ? k : null;
  };
  // 帯の数値（縦書き）を測点に付ける。まず最寄り（6mm 以内）。どの測点からも離れている値は、右側でいちばん近い測点（10mm 以内）
  // （左の管の値は縦線の左に書かれるため。人孔どうしが数 mm しか離れていない図面で、6mm より離れることがある）
  const valueCol = (x) => {
    const k = nearestCol(x);
    if (k != null) return k;
    const right = colX.map((_, i) => i).filter((i) => colX[i] >= x && colX[i] - x <= 10);
    return right.length ? firstMin(right, (i) => colX[i] - x) : null;
  };
  const mh = st.map((t) => ({ name: t.text, type: null, ground: null, depth: null, depth_label: null, invL: null, invR: null,
    coverL: null, coverR: null, cum: null, dist: null, conns: [], evidence: { station: ev(t) } }));

  for (const key of ["ground", "depth", "cover", "invert", "cum", "dist"]) {
    const perCol = new Map();
    for (const t of textsInRow(key)) {
      const m = RE_NUM.exec(t.text.replace(/ /g, ""));
      const k = t.rot === 90 ? valueCol(t.x) : nearestCol(t.x);
      if (!m || k == null) { warnings.push(`縦断図 ${ROW_LABELS[key]} 行で解釈できない文字: 「${t.raw}」`); continue; }
      if (!perCol.has(k)) perCol.set(k, []);
      perCol.get(k).push([t, parseFloat(m[1])]);
    }
    for (const [k, vals] of perCol) {
      vals.sort((a, b) => a[0].x - b[0].x);                 // 左の値 = 左側の区間の管
      if (key === "invert" || key === "cover") {
        const f = key === "invert" ? "inv" : "cover";
        if (vals.length > 2) warnings.push(`縦断図 ${mh[k].name} の ${ROW_LABELS[key]} に値が${vals.length}つあります`);
        const [tl, vl] = vals[0], [tr, vr] = vals[vals.length - 1];
        mh[k][f + "L"] = vl; mh[k][f + "R"] = vr;
        mh[k].evidence[f + "L"] = ev(tl); mh[k].evidence[f + "R"] = ev(tr);
      } else {
        if (vals.length > 1) warnings.push(`縦断図 ${mh[k].name} の ${ROW_LABELS[key]} に値が${vals.length}つあります`);
        const [t, v] = vals[vals.length - 1];
        mh[k][key] = v; mh[k].evidence[key] = ev(t);
      }
    }
  }

  const spans = [];
  for (let k = 0; k < mh.length - 1; k++) spans.push({ from_: mh[k].name, to: mh[k + 1].name, route: null, pipe: null, slope: null,
    length: null, length_from: null, fund: null, evidence: {} });
  const spanOf = (x) => { for (let i = 0; i < colX.length - 1; i++) if (colX[i] < x && x < colX[i + 1]) return i; return null; };
  // 管路番号は丸の中に「S100 / -1 / -1」と縦に積んで書く図面がある → 区間ごとに上から順につなぐ
  const routeParts = new Map();
  for (const t of textsInRow("route")) {
    const k = spanOf((t.x + t.end_x) / 2);
    if (k == null) continue;
    if (!routeParts.has(k)) routeParts.set(k, []);
    routeParts.get(k).push(t);
  }
  for (const [k, parts] of routeParts) {
    parts.sort((a, b) => b.y - a.y);
    spans[k].route = parts.map((p) => p.text.replace(/ /g, "")).join("");
    spans[k].evidence.route = parts.map(ev);
  }
  for (const key of ["pipe", "slope", "length"]) {
    for (const t of textsInRow(key)) {
      const k = spanOf((t.x + t.end_x) / 2);
      if (k == null) { warnings.push(`縦断図 ${ROW_LABELS[key]} 行の文字が区間に当てはまりません: 「${t.raw}」`); continue; }
      let val;
      if (key === "pipe") val = t.text.replace(/ /g, "");
      else {
        const m = /^(\d+(?:\.\d+)?)/.exec(t.text.replace(/ /g, ""));
        if (!m) { warnings.push(`縦断図 ${ROW_LABELS[key]} 行で数値が読めません: 「${t.raw}」`); continue; }
        val = parseFloat(m[1]);
      }
      spans[k][key] = val; spans[k].evidence[key] = ev(t);
    }
  }
  // 同じ値が続く区間はまとめて1回だけ書く図面がある（豊川市の実図面: 管路番号・管径・勾配）→ 隣の区間から補う
  //   同じ値の範囲は、その行の縦の区切り線で分かる → 同じ区切りの中に書かれた値だけを使う
  //   （区切り線が見つからない行は、いちばん近い区間の値を使う）
  const rowBreaks = (key) => {
    const rng = rowRanges[key];
    if (!rng) return [];
    const [lo, hi] = rng;
    return [...new Set(lines.filter(([x1, y1, x2, y2]) => Math.abs(x1 - x2) < 1e-6 && Math.min(y1, y2) <= lo + 0.3 * (hi - lo)
      && Math.max(y1, y2) >= hi - 0.3 * (hi - lo) && labelX + 10 < x1 && x1 < bandRight).map(([x1]) => r1(x1)))].sort((a, b) => a - b);
  };
  const textX = (e) => { const t = Array.isArray(e) ? e[0] : e; return t && typeof t === "object" ? t.x ?? null : null; };
  for (const key of ["route", "pipe", "slope"]) {
    const have = spans.map((s, i) => (s[key] != null ? i : -1)).filter((i) => i >= 0);
    if (!have.length || have.length === spans.length) continue;
    const brk = rowBreaks(key);
    const seg = (x) => brk.filter((b) => b <= x).length;
    spans.forEach((s, k) => {
      if (s[key] != null) return;
      let cands = have;
      if (brk.length) {
        const mid = (colX[k] + colX[k + 1]) / 2;
        const same = have.filter((j) => textX(spans[j].evidence[key]) != null && seg(textX(spans[j].evidence[key])) === seg(mid));
        if (same.length) cands = same;
      }
      const src = firstMin(cands, (j) => Math.abs(j - k));
      s[key] = spans[src][key];
      const srcEv = spans[src].evidence[key], from = `${spans[src].from_}→${spans[src].to}`;
      s.evidence[key] = Array.isArray(srcEv) ? srcEv.map((e) => ({ ...e, filled_from: from })) : { ...srcEv, filled_from: from };
    });
  }
  // 枝線の折り返し: 1枚の縦断図に2本の管路を続けて描くと、追加距離が戻り、区間距離が 0 になる
  // （例: MA, M1, M2 | M1, M3）。この「区間」は実在しないので区切りとして扱う
  spans.forEach((s, k) => {
    const a = mh[k], b = mh[k + 1];
    if (b.dist === 0 && a.cum != null && b.cum != null && b.cum < a.cum) s.is_break = true;
  });
  spans.forEach((s, k) => {                // 延長の行がない図面は、右側の測点の区間距離を使う
    if (s.length != null) s.length_from = "延長行";
    else if (mh[k + 1].dist != null) { s.length = mh[k + 1].dist; s.length_from = "区間距離行"; s.evidence.length = mh[k + 1].evidence.dist; }
  });

  const above = texts.filter((t) => t.y > bandTop);
  // 人孔の種類・人孔深（引出し注記「M3 組立1号マンホール H=2.219 m」）。1つの文字の場合と、
  // 「MA」「組立1号マンホール」「H=2.345」が斜めに並んだ別々の文字の場合がある
  for (const chain of chainTexts(above)) {
    const joined = chain.map((t) => t.text).join(" ");
    let m;
    if ((m = RE_PROFILE_MH.exec(joined))) {
      for (const x of mh) if (x.name === m[1]) {
        x.type = m[2]; x.depth_label = parseFloat(m[3]); x.depth_flag = m[4] ?? null; x.evidence.type = chain.map(ev);
      }
      continue;
    }
    if ((m = RE_EXISTING_MH.exec(joined))) {   // 既設人孔「MC(既設)」: 人孔深の注記はなく、新設の人孔の入力対象でもない
      for (const x of mh) if (x.name === m[1]) { x.existing = true; x.evidence.type = chain.map(ev); }
      continue;
    }
    if ((m = RE_SUBPIPE.exec(joined)) && colX.length) {   // 副管「副管工φ100 H=1.23」→ 最も近い人孔
      const k = nearestCol(chain[0].x, 30);
      if (k != null) (mh[k].subpipes ??= []).push({ pipe: m[2] ?? null, dir: m[1] ?? null, H: parseFloat(m[3]), evidence: chain.map(ev) });
    }
  }
  for (const x of mh) {
    if (x.depth == null && x.depth_label != null) { x.depth = x.depth_label; x.evidence.depth = x.evidence.type; }
    if (x.type == null && RE_POINT_ONLY.test(x.name)) x.point_only = true;   // 人孔深の検算・入力の対象外
  }

  // 接続管（豊川市の実図面）: 管路番号を縦に積んで書き（「S100 / -2 / -2」「200 / -3」）、
  // その右に管種（「RMφ250」など）、管種の下に管底高（「+1.234」「施工済 1.234」。数値は架空）
  const flat = above.filter((t) => t.rot === 0), used = new Set();
  for (const head of flat) {
    if (!RE_ROUTE_HEAD.test(head.text)) continue;
    const parts = [head];
    let cur = head;
    for (;;) {
      const nx = flat.filter((u) => /^-\d+$/.test(u.text) && Math.abs(u.x - cur.x) < 3 && 2 < cur.y - u.y && cur.y - u.y < 6 && !used.has(u));
      if (!nx.length) break;
      cur = nx.reduce((b, u) => (u.y > b.y ? u : b));
      parts.push(cur);
    }
    if (parts.length < 2) continue;
    const last = parts[parts.length - 1];
    const pipe = flat.find((u) => RE_ANY_PIPE.test(u.text) && 4 < u.x - head.x && u.x - head.x < 22 && Math.abs(u.y - last.y) < 2.5);
    if (!pipe) continue;
    const inv = flat.find((u) => Math.abs(u.x - pipe.x) < 1.5 && 2.5 < pipe.y - u.y && pipe.y - u.y < 9 && RE_CONN_INV.test(u.text));
    if (!inv) continue;
    const k = nearestCol(head.x, 45);
    if (k == null) continue;
    parts.forEach((p) => used.add(p));
    const mi = RE_CONN_INV.exec(inv.text);
    mh[k].conns.push({ route: parts.map((p) => p.text).join(""), pipe: pipe.text, invert: parseFloat(mi[2]), existing: !!mi[1],
      evidence: [...parts.map(ev), ev(pipe), ev(inv)] });
  }
  for (const t of above) {                 // 接続管（既設管などの引出し: 管路番号・管径・管底高。1つの文字に書く図面）
    if (!RE_ROUTE_NO.test(t.text)) continue;
    const near = above.filter((u) => u !== t && Math.abs(u.x - t.x) < 14 && Math.abs(u.y - t.y) < 8);
    const pipe = near.find((u) => RE_PIPE.test(u.text)), inv = near.find((u) => /^\d+\.\d{3}$/.test(u.text));
    const k = nearestCol(t.x, 25);
    if (pipe && inv && k != null) mh[k].conns.push({ route: t.text, pipe: pipe.text, invert: parseFloat(inv.text), evidence: [ev(t), ev(pipe), ev(inv)] });
  }
  reassignConns(mh, colX);

  const hlines = lines.filter(([, y1, , y2]) => Math.abs(y1 - y2) < 1e-6).map(([x1, y1, x2]) => [Math.min(x1, x2), Math.max(x1, x2), y1]);
  for (const t of above) {                 // 国費・単独の範囲（文字の直下の水平線の範囲に入る区間）
    const fund = FUND_WORDS[nows(t.text)];
    if (!fund) continue;
    const cx = (t.x + t.end_x) / 2;
    const cand = hlines.filter((l) => l[0] <= cx && cx <= l[1] && t.y - l[2] > 0 && t.y - l[2] < 3);
    if (!cand.length) { warnings.push(`縦断図『${t.raw}』の範囲線が見つかりません`); continue; }
    const [x0, x1] = cand.reduce((b, l) => (l[2] > b[2] ? l : b));
    spans.forEach((s, k) => {
      const mid = (colX[k] + colX[k + 1]) / 2;
      if (x0 - 1 <= mid && mid <= x1 + 1) { s.fund = fund; s.evidence.fund = ev(t); }
    });
  }

  const found = Object.keys(SYNONYMS).filter((k) => labels[k]);
  return { sheet: "縦断図", name, rows_found: found, mh, spans, warnings, band: { top: bandTop, bottom: bandBottom } };
}

// ---------------------------------------------------------------- 平面図の抽出

function squares(lines, lo = 1.0, hi = 4.0) {   // 端点を共有する短い線4本で閉じた正方形（汚水ます記号）
  const small = lines.filter(([x1, y1, x2, y2]) => { const d = Math.hypot(x2 - x1, y2 - y1); return lo <= d && d <= hi; });
  const pk = (x, y) => `${r2(x)},${r2(y)}`;
  const parent = small.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const adj = new Map();
  small.forEach(([x1, y1, x2, y2], i) => { for (const p of [pk(x1, y1), pk(x2, y2)]) { if (!adj.has(p)) adj.set(p, []); adj.get(p).push(i); } });
  for (const ids of adj.values()) for (const j of ids.slice(1)) parent[find(j)] = find(ids[0]);
  const groups = new Map();
  small.forEach((_, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });
  const centers = [];
  for (const ids of groups.values()) {
    if (ids.length !== 4) continue;
    const pts = ids.flatMap((i) => [pk(small[i][0], small[i][1]), pk(small[i][2], small[i][3])]);
    const cnt = {}; pts.forEach((p) => (cnt[p] = (cnt[p] || 0) + 1));
    if (Object.values(cnt).every((c) => c === 2)) {
      const xy = Object.keys(cnt).map((p) => p.split(",").map(Number));
      const xs = xy.map((p) => p[0]), ys = xy.map((p) => p[1]);
      centers.push([(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2]);
    }
  }
  return centers;
}

export function extractPlan(doc, name = "平面図") {
  const texts = loadTexts(doc), lines = loadLines(doc), warnings = [];
  const legend = texts.find((t) => nows(t.text) === "凡例");
  const inLegend = (x, y) => legend && legend.x - 10 <= x && x <= legend.x + 90 && legend.y - 40 <= y && y <= legend.y + 5;
  const spans = [], laterals = [], names = [], types = [], summary = {};
  for (const t of texts) {
    if (inLegend(t.x, t.y)) continue;
    const s = t.text;
    let m;
    if ((m = RE_PIPE_LABEL.exec(s))) spans.push({ pipe: m[1], length: parseFloat(m[2]), slope: parseFloat(m[3]), evidence: ev(t) });
    else if ((m = RE_LAT_LABEL.exec(s))) laterals.push({ pipe: m[1], length: parseFloat(m[2]), evidence: ev(t) });
    else if (RE_MH_NAME.test(s)) names.push(t);
    else if ((m = RE_HEAD_L.exec(s))) {       // 1枚に管路ごとの見出しが複数あることがある → 合計する
      summary.L = r2((summary.L ?? 0) + parseFloat(m[1]));
      (summary.parts ??= []).push(ev(t));
      summary.evidence = summary.parts[0];
      const cnt = (summary.counts ??= {});
      for (const mm of s.matchAll(RE_HEAD_COUNT)) cnt[mm[1]] = (cnt[mm[1]] ?? 0) + parseInt(mm[2], 10);
    } else if (RE_SUMMARY_L.test(s) || RE_SUMMARY_N.test(s)) {
      if ((m = RE_SUMMARY_L.exec(s))) { summary.L = parseFloat(m[1]); summary.evidence = ev(t); }
      if ((m = RE_SUMMARY_N.exec(s))) { summary.kind = m[1]; summary.N = parseInt(m[2], 10); summary.evidence = ev(t); }
    } else if (s.includes("MH") || s.includes("マンホール")) types.push(t);
  }
  const mh = names.map((n) => {           // 名前の近く（下 10mm 以内）にある種類注記を対応づけ
    const cand = types.filter((t) => Math.abs(t.x - n.x) < 3 && n.y - t.y > 0 && n.y - t.y < 10);
    const tt = cand.length ? firstMin(cand, (t) => n.y - t.y) : null;
    if (!tt) warnings.push(`平面図 ${n.raw} の種類注記が見つかりません`);
    return { name: n.text, type: tt ? tt.text : null, evidence: { name: ev(n), type: tt ? ev(tt) : null } };
  });
  const masu = squares(lines).filter(([x, y]) => !inLegend(x, y));
  return { sheet: "平面図", name, mh, spans, laterals, summary, masu_count: masu.length, masu_centers: masu, warnings };
}

/** 入力シートを作る材料。人孔・区間・管底高・土被りは縦断図から。人孔の種類は縦断図優先、なければ平面図。 */
export function toWork(profile, plan, section = null) {
  const planTypes = Object.fromEntries((plan?.mh ?? []).map((m) => [m.name, m.type]));
  const mh = profile.mh.map((m) => ({ ...m, type: m.type || planTypes[m.name] || null }));
  return { mh, spans: profile.spans, section };
}

// ---------------------------------------------------------------- 標準横断図・舗装構成図

/** 舗装の各層の厚さ（m）・舗装復旧幅・基礎材を拾う。どの図面にあっても読む（豊川市の図面では平面図と同じ用紙）。
 *  書き方は推測を含む（実物の図面が手に入ったら合わせる）。見つからなければ null。 */
export function extractSection(doc, sheetName) {
  const texts = loadTexts(doc), values = {}, evidence = {};
  const set = (col, v, t) => { if (values[col] == null) { values[col] = v; evidence[col] = { ...ev(t), sheet: sheetName }; } };
  for (const t of texts) {
    const s = t.text.replace(/\s+/g, "");
    let m;
    if ((m = /舗装(?:復旧)?幅(?:員)?[WＷ]?=?(\d+(?:\.\d+)?)m/.exec(s))) set("舗装幅員", (+m[1]).toFixed(2), t);
    if (/基礎/.test(s) && (m = /(再生砂|砂基礎|砂)/.exec(s))) set("基礎材", BASE_CODE[m[1] === "再生砂" ? "再生砂" : m[1]] ?? m[1], t);
    const tm = /t=(\d+(?:\.\d+)?)(cm|mm)/.exec(s);
    if (!tm) continue;
    const meters = ((+tm[1]) / (tm[2] === "cm" ? 100 : 1000)).toFixed(2);
    if (/表層/.test(s)) set("表層+プライム", meters, t);
    else if (/下層路盤|RC-?40|クラッシャラン/.test(s)) set("路盤下層(RC-40)", meters, t);
    else if (/上層路盤|粒度調整|粒調/.test(s)) set("路盤上層(粒調)", meters, t);
    else if (/(基層|上層).*(アスコン|瀝青|瀝安|安定処理)/.test(s)) set("上層(瀝安)", meters, t);
  }
  return Object.keys(values).length ? { values, evidence } : null;
}

// ---------------------------------------------------------------- 検算

export const TOL_LEVEL = 0.006, TOL_DIST = 0.02;
const f = (level, check, target, message, extra = {}) => ({ level, check, target, message, ...extra });
const label = (key) => ({ ground: "地盤高", invL: "管底高", coverL: "土被り", depth: "人孔深", cum: "追加距離", dist: "区間距離",
  pipe: "管径", slope: "勾配", length: "延長" }[key] ?? key);

/** 管種ごとに「地盤高 − 管底高 − 土被り」の値を集め、一番多くの箇所と合う換算値を選ぶ（コンサルごとに流儀が違う）。
 *  土被りが1つしか書かれていない人孔は、左右どちらかの管と合えば一致とみなす。
 *  戻り値: {管種: [換算値, 合った箇所数, 全箇所数, 合う範囲の下限, 上限]}。3か所未満の管種は推定しない。 */
export function inferCoverOffsets(profile) {
  const { mh, spans } = profile, samples = new Map();
  const add = (pipe, vs) => { if (!samples.has(pipe)) samples.set(pipe, []); samples.get(pipe).push(vs); };
  mh.forEach((m, k) => {
    if (m.ground == null) return;
    const sides = [];
    for (const [inv, cov, sp] of [[m.invL, m.coverL, k > 0 ? spans[k - 1] : null], [m.invR, m.coverR, k < spans.length ? spans[k] : null]])
      if (sp && sp.pipe && !sp.is_break && inv != null && cov != null) sides.push([sp.pipe, m.ground - inv - cov]);
    if (sides.length === 2 && m.coverL === m.coverR && sides[0][0] === sides[1][0]) add(sides[0][0], [sides[0][1], sides[1][1]]);
    else for (const [pipe, v] of sides) add(pipe, [v]);
  });
  const res = {};
  for (const [pipe, ss] of samples) {
    if (ss.length < 3) continue;
    const ref = knownOd(pipe) ?? nominalDia(pipe);
    const hits = (c) => ss.filter((cand) => cand.some((v) => Math.abs(v - c) <= 0.0051)).length;
    const grid = []; for (let c = 100; c <= 350; c++) grid.push(c / 1000);
    let best = null, bk = null;
    for (const c of grid) { const k = [hits(c), -Math.abs(c - ref)]; if (best === null || cmp(k, bk) > 0) { best = c; bk = k; } }
    const hit = bk[0];
    if (hit >= Math.max(3, ss.length * 0.6)) {           // 大半が同じ流儀なら採用
      const ok = grid.filter((c) => hits(c) === hit);
      res[pipe] = [Math.round(best * 1000) / 1000, hit, ss.length, Math.min(...ok), Math.max(...ok)];
    }
  }
  return res;
}

/** 図面の中で本来そろう値を突き合わせ、誤記・読み取りミスの疑いを出す。evidence は図面上の該当文字（強調表示に使う）。
 *  plan が null なら縦断図だけで検算する（平面図の読み取りが未対応の図面）。 */
export function runChecks(profile, plan) {
  const out = [];
  const { mh, spans } = profile, n = mh.length;
  const points = mh.filter((m) => m.point_only);
  if (points.length)
    out.push(f("info", "point_only", "縦断図", `種類・人孔深の注記がない点があります（${points.map((m) => m.name).join(", ")}）。`
      + "人孔ではない変化点として扱い、人孔深の検算・人孔の入力からは外しました。扱いを確認してください", { sheet: "縦断図", evidence: points.map((m) => m.evidence.station) }));
  for (const m of mh) for (const key of ["ground", "invL", "coverL", "depth", "cum", "dist"]) {
    if (key === "depth" && (m.point_only || m.existing)) continue;
    if (m[key] == null) out.push(f("error", "missing", `縦断図 ${m.name}`, `${label(key)} が読み取れていません`, { sheet: "縦断図", evidence: [m.evidence.station] }));
  }
  spans.forEach((s) => { for (const key of ["pipe", "slope", "length"])
    if (s[key] == null) out.push(f("error", "missing", `縦断図 ${s.from_}→${s.to}`, `${label(key)} が読み取れていません`, { sheet: "縦断図", evidence: [] })); });
  if (out.some((x) => x.check === "missing")) return out;     // 欠けがあると以降の検算は無意味

  const dir = flowDirection(profile);
  spans.forEach((s, k) => {
    const a = mh[k], b = mh[k + 1], tgt = `${a.name}→${b.name}`;
    if (s.is_break) {
      out.push(f("info", "branch_break", tgt, `${a.name} と ${b.name} の間で追加距離が戻っています。別の管路を続けて描いた区切りとして扱いました`,
        { sheet: "縦断図", evidence: [a.evidence.cum, b.evidence.cum].filter(Boolean) }));
      return;
    }
    const ia = a.invR, ib = b.invL;
    const evs = [a.evidence.invR, b.evidence.invL, s.evidence.slope, s.evidence.length].filter(Boolean);
    const drop = Math.abs(ia - ib), exp = s.length * s.slope / 1000;
    if (Math.abs(drop - exp) > TOL_LEVEL)
      out.push(f("error", "invert_vs_slope", tgt, `管底高の差 ${drop.toFixed(3)}m が 区間距離×勾配 ${exp.toFixed(3)}m と合いません（${a.name} ${ia.toFixed(3)} / ${b.name} ${ib.toFixed(3)}）`,
        { sheet: "縦断図", evidence: evs, expected: +exp.toFixed(3), actual: +drop.toFixed(3) }));
    if ((ia - ib) * dir <= 0)
      out.push(f("error", "reverse_slope", tgt, `下流側の管底高が上流側以上です（逆勾配。管路全体は${dir > 0 ? "左が上流" : "左が下流"}）`, { sheet: "縦断図", evidence: evs }));
    if (s.length_from === "延長行" && Math.abs(b.dist - s.length) > TOL_DIST)
      out.push(f("error", "dist_vs_length", tgt, `区間距離 ${b.dist} と延長 ${s.length} が違います`, { sheet: "縦断図", evidence: [b.evidence.dist, s.evidence.length] }));
    if (Math.abs((b.cum - a.cum) - b.dist) > TOL_DIST)
      out.push(f("error", "cum_distance", b.name, `追加距離の差 ${(b.cum - a.cum).toFixed(2)} が区間距離 ${b.dist} と合いません`,
        { sheet: "縦断図", evidence: [a.evidence.cum, b.evidence.cum, b.evidence.dist] }));
  });

  // 土被りの換算値を図面から推定（コンサルごとに流儀が違う）
  const coverOff = {};
  for (const [pipe, [c, hit, tot, lo, hi]] of Object.entries(inferCoverOffsets(profile))) {
    coverOff[pipe] = c;
    const od = knownOd(pipe);
    if (od == null)
      out.push(f("info", "cover_rule", "縦断図", `${pipe} は外径が未登録のため、図面から推定した「地盤高 − 管底高 − ${lo.toFixed(3)}〜${hi.toFixed(3)}」で判定します（${tot} か所中 ${hit} か所が一致）`, { sheet: "縦断図", evidence: [] }));
    else if (!(lo - 1e-9 <= od && od <= hi + 1e-9)) {
      const rng = Math.abs(hi - lo) < 1e-9 ? lo.toFixed(3) : `${lo.toFixed(3)}〜${hi.toFixed(3)}`;
      out.push(f("info", "cover_rule", "縦断図", `この図面の土被りは「地盤高 − 管底高 − ${rng}」で計算されています（${pipe}。外径 ${od.toFixed(3)} ではない）。${tot} か所中 ${hit} か所が一致`, { sheet: "縦断図", evidence: [] }));
    }
  }

  for (let k = 1; k < n - 1; k++) {         // 人孔内の落差（上流側の管 − 下流側の管）
    const m = mh[k], drop = (m.invL - m.invR) * dir, evs = [m.evidence.invL, m.evidence.invR];
    if (drop < -TOL_LEVEL)
      out.push(f("warn", "mh_drop", m.name, `人孔内の落差 ${drop.toFixed(3)}m がマイナスです（下流側の管が高い）`, { sheet: "縦断図", evidence: evs }));
    else if (drop > 0.6 && !m.subpipes?.length)
      out.push(f("warn", "mh_drop", m.name, `人孔内の落差 ${drop.toFixed(3)}m が 0.6m 以上ですが、副管の注記が見つかりません`, { sheet: "縦断図", evidence: evs }));
  }

  const plus2 = [];
  const offset = (pipe) => coverOff[pipe] ?? knownOd(pipe) ?? nominalDia(pipe);
  mh.forEach((m, k) => {
    if (m.point_only || m.existing) return;
    const invs = [m.invL, m.invR], low = Math.min(...invs, ...m.conns.map((c) => c.invert));
    const via = invs.includes(low) ? "" : "（接続管を含む）";
    const diff = m.depth - (m.ground - low);
    const connEv = m.conns.filter((c) => c.invert === low).flatMap((c) => c.evidence);
    if (Math.abs(diff - 0.02) <= TOL_LEVEL) plus2.push(m.name);
    else if (Math.abs(diff) > TOL_LEVEL)
      out.push(f("error", "depth", m.name, `人孔深 ${m.depth} が 地盤高 ${m.ground} − 最低管底高 ${low.toFixed(3)}${via} = ${(m.ground - low).toFixed(3)} と合いません`,
        { sheet: "縦断図", evidence: [m.evidence.depth, m.evidence.ground, m.evidence.invL, m.evidence.invR, ...connEv].flat().filter(Boolean), expected: +(m.ground - low).toFixed(3), actual: m.depth }));
    if (m.depth_label != null && Math.abs(m.depth_label - m.depth) > TOL_LEVEL)
      out.push(f("error", "depth_label", m.name, `帯の人孔深 ${m.depth} と注記の H=${m.depth_label} が違います`, { sheet: "縦断図", evidence: [m.evidence.depth, m.evidence.type].flat().filter(Boolean) }));
    // 土被り = 地盤高 − 管底高 − 換算値（左右それぞれ。値が1つなら、どちらかの管と合えばよい）
    const sides = [];
    if (k > 0) sides.push(["L", m.invL, spans[k - 1].pipe]);
    if (k < n - 1) sides.push(["R", m.invR, spans[k].pipe]);
    const single = m.coverL === m.coverR;
    const calc = Object.fromEntries(sides.map(([s, inv, p]) => [s, m.ground - inv - offset(p)]));
    for (const [side, inv, pipe] of sides) {   // 換算値が推定できない管種は「内径〜外径」の範囲で判定
      const cov = m["cover" + side];
      if (pipe in coverOff || cov == null) continue;
      const off = m.ground - inv - cov, upper = knownOd(pipe) ?? nominalDia(pipe) + 0.03;
      if (nominalDia(pipe) - TOL_LEVEL <= off && off <= upper + TOL_LEVEL) calc[side] = cov;
    }
    for (const [side] of sides) {
      const got = m["cover" + side];
      if (single) {
        if (Object.values(calc).every((c) => Math.abs(c - got) > TOL_LEVEL)) {
          const e = firstMin(Object.values(calc), (c) => Math.abs(c - got));
          out.push(f("error", "cover", m.name, `土被り ${got} が 地盤高 − 管底高 − 外径 = ${e.toFixed(3)} と合いません`,
            { sheet: "縦断図", evidence: [m.evidence.coverL, m.evidence.ground, m.evidence.invR].filter(Boolean), expected: r2(e), actual: got }));
        }
        break;
      }
      if (Math.abs(calc[side] - got) > TOL_LEVEL)
        out.push(f("error", "cover", `${m.name}（${side === "L" ? "左" : "右"}側の管）`, `土被り ${got} が 地盤高 − 管底高 − 外径 = ${calc[side].toFixed(3)} と合いません`,
          { sheet: "縦断図", evidence: [m.evidence["cover" + side], m.evidence.ground, m.evidence["inv" + side]].filter(Boolean), expected: r2(calc[side]), actual: got }));
    }
    if (Math.min(m.coverL, m.coverR) < 1.0)
      out.push(f("warn", "min_cover", m.name, `土被り ${Math.min(m.coverL, m.coverR)}m が 1.0m 未満です`, { sheet: "縦断図", evidence: [m.evidence.coverL] }));
  });
  if (plus2.length)
    out.push(f("info", "depth_rule", "縦断図", `人孔深が「地盤高 − 最低管底高」より 0.02m 深い人孔: ${plus2.join(", ")}。人孔内の標準落差 2cm を含める書き方とみなして合格にしました`,
      { sheet: "縦断図", evidence: [] }));

  if (plan) {
    const pNames = plan.mh.map((m) => m.name), vNames = mh.map((m) => m.name);
    if ([...pNames].sort().join() !== [...vNames].sort().join())
      out.push(f("error", "mh_names", "平面図/縦断図", `人孔番号が一致しません 平面図=${pNames.join("・")} 縦断図=${vNames.join("・")}`, { sheet: "平面図", evidence: plan.mh.map((m) => m.evidence.name) }));
    const pTypes = Object.fromEntries(plan.mh.map((m) => [m.name, m]));
    for (const m of mh) {
      const p = pTypes[m.name];
      if (m.type && p?.type && mhKind(m.type) !== mhKind(p.type))
        out.push(f("error", "mh_type", m.name, `人孔の種類が違います 平面図=${p.type} 縦断図=${m.type}`, { sheet: "平面図", evidence: [p.evidence.type] }));
    }
    const unmatched = [...plan.spans];
    for (const s of spans) {
      const idx = unmatched.findIndex((p) => Math.abs(p.length - s.length) <= TOL_DIST && Math.abs(p.slope - s.slope) < 0.05 && p.pipe === s.pipe);
      if (idx >= 0) { unmatched.splice(idx, 1); continue; }
      const near = firstMin(unmatched, (p) => Math.abs(p.length - s.length));
      out.push(f("error", "plan_vs_profile", `${s.from_}→${s.to}`,
        `縦断図の区間（${s.pipe} L=${s.length}m i=${s.slope}‰）と一致する平面図の管路注記がありません` + (near ? `。最も近いのは『${near.evidence.text}』` : ""),
        { sheet: "平面図", evidence: near ? [near.evidence] : [], expected: s.length, actual: near?.length }));
    }
    const sm = plan.summary ?? {};
    if (sm.L != null) {
      const total = r2(spans.reduce((a, s) => a + s.length, 0));
      if (Math.abs(total - sm.L) > TOL_DIST)
        out.push(f("error", "summary_length", "平面図 見出し", `見出しの L=${sm.L}m と縦断図の区間距離の合計 ${total}m が違います`, { sheet: "平面図", evidence: [sm.evidence] }));
    }
    if (sm.N != null) {
      const kind = mhKind(sm.kind), cnt = mh.filter((m) => mhKind(m.type) === kind).length;
      if (cnt !== sm.N)
        out.push(f("warn", "summary_count", "平面図 見出し", `見出しの ${sm.kind}工 N=${sm.N}箇所 と、縦断図で ${kind} と書かれた人孔 ${cnt} 基が違います（既設の人孔を含んでいないか確認）`,
          { sheet: "平面図", evidence: [sm.evidence] }));
    }
    if (plan.laterals.length !== plan.masu_count)
      out.push(f("warn", "lateral_vs_masu", "平面図", `取付管の注記 ${plan.laterals.length} 本と汚水ます記号 ${plan.masu_count} 個の数が違います`, { sheet: "平面図", evidence: [] }));
  }
  for (const w of profile.warnings.concat(plan?.warnings ?? [])) out.push(f("warn", "extract", "抽出", w, { evidence: [] }));
  return out;
}

/** 図面1組（平面図・縦断図が別ファイル）を処理する。 */
export function runTakeoff(profileDoc, planDoc, names = {}) {
  const profile = extractProfile(profileDoc, names.profile);
  const plan = planDoc ? extractPlan(planDoc, names.plan) : null;
  const section = (planDoc && extractSection(planDoc, "平面図")) || extractSection(profileDoc, "縦断図");
  const work = toWork(profile, plan, section);
  return { profile, plan, section, work, sheet: buildInputSheet(work), checks: runChecks(profile, plan) };
}

// ---------------------------------------------------------------- 工事一式（1枚に平面図・縦断図が載った図面の束）

// 豊川市の実図面は 1 枚に「平面図・縦断図・標準横断図」が載り、工事1本が 20 枚前後になる。
// 同じ人孔・同じ区間が隣の図面にも描かれるので、図面をまたいだ突き合わせができる。
const SHEET_ONLY_CHECKS = new Set(["depth", "depth_rule"]);   // 図面をまたいで判定し直すもの

/** 図面を1枚ずつ読む。縦断図のない図面（位置図・区画割平面図）は null。 */
export function readSheet(doc, name) {
  let profile;
  try { profile = extractProfile(doc, name); } catch { return null; }
  const plan = extractPlan(doc, name);
  return { name, profile, head: plan.summary ?? {} };
}

/** 図面をまたいだ検算。sheets: readSheet の結果（null を除いたもの）。 */
export function crossChecks(sheets) {
  const out = [];
  const X = (level, check, target, message, names, evidence = []) => ({ level, check, target, message, sheets: names ?? [], evidence });
  const byMh = new Map();
  for (const sh of sheets) for (const m of sh.profile.mh) { if (!byMh.has(m.name)) byMh.set(m.name, []); byMh.get(m.name).push([sh.name, m]); }
  const plus2 = [];
  for (const [name, occ] of byMh) {
    const names = occ.map(([s]) => s);
    const evOf = (k) => occ.map(([s, m]) => (m.evidence[k] ? { ...m.evidence[k], sheet: s } : null)).filter(Boolean);
    const grounds = [...new Set(occ.map(([, m]) => m.ground).filter((v) => v != null))];
    if (grounds.length > 1)
      out.push(X("error", "x_ground", name, "地盤高が図面ごとに違います: " + occ.map(([s, m]) => `${s}=${m.ground}`).join(", "), names, evOf("ground")));
    const types = [...new Set(occ.filter(([, m]) => m.type).map(([, m]) => mhKind(m.type)))];
    if (types.length > 1) out.push(X("error", "x_type", name, `人孔の種類が図面ごとに違います: ${types.sort().join(", ")}`, names));
    const labels = [...new Set(occ.map(([, m]) => m.depth_label).filter((v) => v != null))];
    if (labels.length > 1) out.push(X("error", "x_depth_label", name, `人孔深の注記が図面ごとに違います: ${labels.sort((a, b) => a - b).join(", ")}`, names));
    if (occ.some(([, m]) => m.existing || m.point_only)) continue;
    const depthOcc = occ.find(([, m]) => m.depth != null);
    const ground = grounds[0];
    const invs = occ.flatMap(([s, m]) => [m.invL, m.invR, ...m.conns.map((c) => c.invert)].filter((v) => v != null).map((v) => [s, v]));
    if (!depthOcc || ground == null || !invs.length) continue;
    const depth = depthOcc[1].depth;
    const [lowSheet, low] = firstMin(invs, (sv) => sv[1]);
    const diff = depth - (ground - low);
    if (Math.abs(diff - 0.02) <= TOL_LEVEL) plus2.push(name);
    else if (Math.abs(diff) > TOL_LEVEL)
      out.push(X("error", "x_depth", name, `人孔深 ${depth} が 地盤高 ${ground} − 最低管底高 ${low.toFixed(3)}（${lowSheet}）= ${(ground - low).toFixed(3)} と合いません`
        + `（${occ.length} 枚の図面の管をすべて見た結果）`, names, [...evOf("depth"), ...evOf("ground")]));
  }
  if (plus2.length)
    out.push(X("info", "x_depth_rule", "人孔深", `人孔深が「地盤高 − 最低管底高」より 0.02m 深い人孔 ${plus2.length} 基（人孔内の標準落差 2cm を含める書き方とみなして合格）`));

  const bySpan = new Map();                 // 同じ区間が複数の図面に出てくる場合
  for (const sh of sheets) for (const s of sh.profile.spans) {
    if (s.is_break) continue;
    const key = [s.from_, s.to].sort().join("→");
    if (!bySpan.has(key)) bySpan.set(key, []);
    bySpan.get(key).push([sh.name, s]);
  }
  for (const [tgt, occ] of bySpan) {
    if (occ.length < 2) continue;
    const names = occ.map(([n]) => n);
    for (const [field, tol] of [["length", TOL_DIST], ["slope", 0.05]]) {
      const vals = occ.map(([, s]) => s[field]).filter((v) => v != null);
      if (vals.length && Math.max(...vals) - Math.min(...vals) > tol)
        out.push(X("error", `x_span_${field}`, tgt, `${label(field)}が図面ごとに違います: ` + occ.map(([n, s]) => `${n}=${s[field]}`).join(", "), names));
    }
    const pipes = [...new Set(occ.map(([, s]) => s.pipe).filter(Boolean))];
    if (pipes.length > 1) out.push(X("error", "x_span_pipe", tgt, `管種が図面ごとに違います: ${pipes.sort().join(", ")}`, names));
  }

  for (const sh of sheets) {                // 図面ごと: 見出しの延長と、その図面の縦断図の区間距離の合計
    const L = r2(sh.profile.spans.filter((s) => !s.is_break).reduce((a, s) => a + (s.length ?? 0), 0));
    const h = sh.head.L, hev = (sh.head.parts ?? []).map((e) => ({ ...e, sheet: sh.name }));
    if (h == null)
      out.push(X("warn", "x_head_missing", sh.name, `平面図に延長の見出しが見つかりません（縦断図の区間距離の合計 ${L.toFixed(2)}m）`, [sh.name]));
    else if (Math.abs(h - L) > TOL_DIST)
      out.push(X("warn", "x_head_length", sh.name, `見出しの延長 ${h.toFixed(2)}m と縦断図の区間距離の合計 ${L.toFixed(2)}m が違います（差 ${(L - h) >= 0 ? "+" : ""}${(L - h).toFixed(2)}m。`
        + "見出しのない管路があるか、見出しの誤り）", [sh.name], hev));
  }
  const headL = sheets.reduce((a, sh) => a + (sh.head.L ?? 0), 0);
  const spanL = [...bySpan.values()].reduce((a, occ) => a + (occ[0][1].length ?? 0), 0);
  if (headL) {
    const lvl = Math.abs(headL - spanL) <= 0.05 * Math.max(sheets.length, 1) ? "info" : "warn";
    out.push(X(lvl, "x_total_length", "工事全体", `各図面の見出しの延長の合計 ${headL.toFixed(2)}m / 縦断図の区間距離の合計（重複を除く）${spanL.toFixed(2)}m`));
  }
  // 人孔の箇所数は見出しに書かれない図面が多いので、合計の比較はしない（参考として件数だけ残す）
  const headCnt = {};
  for (const sh of sheets) for (const [kind, n] of Object.entries(sh.head.counts ?? {})) headCnt[kind] = (headCnt[kind] ?? 0) + n;
  if (Object.keys(headCnt).length)
    out.push(X("info", "x_head_counts", "工事全体", "見出しに書かれた人孔の箇所数（書かれていない見出しもある）: "
      + Object.entries(headCnt).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k} ${v}`).join(", ")));
  return out;
}

/** 工事一式を処理する。docs: [{name, doc}]（name は拡張子なしの図面名）。名前順に並べ、縦断図のない図面は飛ばす。
 *  戻り値の sheet は全図面をまとめた入力シート（同じ区間・人孔は最初の図面の1行だけ。各行に「図面」列）。 */
export function runProject(docs) {
  const read = docs.map((d) => [d.name, readSheet(d.doc, d.name)]);
  return projectFromSheets(read.map(([, s]) => s).filter(Boolean), read.filter(([, s]) => !s).map(([n]) => n));
}

/** 読み込み済みの図面（readSheet の結果）から工事一式を処理する。skipped: 縦断図のない図面の名前（表示用） */
export function projectFromSheets(sheetList, skipped = []) {
  const sheets = [...sheetList].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!sheets.length) throw new Error("縦断図（測点・地盤高・管底高の帯）のある図面が見つかりません。");
  const perSheet = {}, pipes = [], mhs = [], seenP = new Set(), seenM = new Set();
  for (const sh of sheets) {
    perSheet[sh.name] = runChecks(sh.profile, null).filter((c) => !SHEET_ONLY_CHECKS.has(c.check)).map((c) => ({ ...c, sheet: sh.name }));
    sh.work = toWork(sh.profile, null);
    const s = buildInputSheet(sh.work);
    for (const r of s["管きょ"]) {
      const key = [r["測点番号(下流側)"], r["測点番号(上流側)"]].sort().join("|");
      if (seenP.has(key)) continue;
      seenP.add(key); pipes.push({ ...r, "図面": sh.name });
    }
    for (const r of s["人孔"]) {
      if (seenM.has(r["人孔No."])) continue;
      seenM.add(r["人孔No."]); mhs.push({ ...r, "図面": sh.name });
    }
  }
  const cross = crossChecks(sheets);
  const checks = [...Object.values(perSheet).flat(), ...cross.map((c) => ({ ...c, sheet: c.sheets.length === 1 ? c.sheets[0] : (c.evidence[0]?.sheet ?? c.sheets[0] ?? null) }))];
  return { mode: "project", sheets, skipped, perSheet, cross, checks, sheet: { "管きょ": pipes, "人孔": mhs } };
}


/** 入力シートの CSV（Excel で開ける UTF-8 BOM 付き）。 */
export function sheetCsv(rows, columns) {
  const esc = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [columns.join(","), ...rows.map((r) => columns.map((c) => esc(r[c])).join(","))].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- 当初と変更の差分

/** 当初と変更の入力シートを、区間（下流・上流の測点の組）と人孔番号で突き合わせる。 */
export function diffSheets(base, change) {
  const out = { "管きょ": [], "人孔": [] };
  const spec = [["管きょ", PIPE_FILLED_ALL, (r) => `${r["測点番号(下流側)"]}→${r["測点番号(上流側)"]}`], ["人孔", MH_FILLED, (r) => r["人孔No."]]];
  for (const [name, cols, keyOf] of spec) {
    const b = new Map(base[name].map((r) => [keyOf(r), r])), c = new Map(change[name].map((r) => [keyOf(r), r]));
    for (const k of new Set([...b.keys(), ...c.keys()])) {
      const rb = b.get(k), rc = c.get(k);
      if (!rb || !rc) { out[name].push({ key: k, status: rb ? "removed" : "added", base: rb, change: rc, cells: [] }); continue; }
      const cells = cols.filter((col) => String(rb[col]) !== String(rc[col])).map((col) => ({ col, from: rb[col], to: rc[col], srcBase: rb._src?.[col], srcChange: rc._src?.[col] }));
      out[name].push({ key: k, status: cells.length ? "changed" : "same", base: rb, change: rc, cells });
    }
  }
  return out;
}
