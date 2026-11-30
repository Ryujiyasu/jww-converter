// 自治体の数量計算書（xlsx）の入力欄を、見出しの文字から見つけて書き込む。
// 様式ごとのセル番地の対応表を作らずに済むよう、次の手がかりで判断する（様式の中身はこのアプリに含めない）:
//   管きょの入力シート … 見出しに「路線番号」「測点番号」（2つ）「区間距離」「土被り」があるシート
//   人孔の入力シート   … 見出しに「人孔No.」「人孔深」があるシート。人孔の種類はシート名から（「組立1号人孔」など）
//   コード             … 見出しの凡例（「管止め 1 / 組立1号 2 …」「VU150 1 / VU200 2 …」）から読む
//   データ行           … 見出しより下で、計算式が入っている行。「上段：当初 下段：変更」があれば 1件 2行
// 書き込むのは入力欄の値だけ。計算は様式の計算式のまま、Excel で開いたときに行われる。

const nf = (s) => String(s ?? "").normalize("NFKC");
const flat = (s) => nf(s).replace(/\s+/g, "");
const colName = (i) => { let s = "", n = i + 1; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

const text = (cell) => {
  const v = cell?.value;
  if (v == null || v === "Empty") return "";
  if (typeof v !== "object") return String(v);
  const [, x] = Object.entries(v)[0] ?? [];
  return typeof x === "string" ? x : "";
};

/** シートを 行 → 列 → {text, formula} の形にする（見出しの範囲だけ） */
function grid(sheet, maxRow) {
  const g = new Map();
  for (const r of sheet.rows) {
    if (r.index > maxRow) continue;
    const m = new Map();
    for (const c of r.cells) m.set(c.col, { text: text(c), formula: !!c.formula });
    g.set(r.index, m);
  }
  return g;
}

/** 凡例「管止め 1\n組立1号 2 …」→ {管止め: 1, 組立1号: 2, …}。名前は空白を除いた NFKC */
function legend(s) {
  const out = {};
  for (const line of nf(s).split(/\n/)) {
    const m = /^\s*(.+?)\s*(\d+)\s*$/.exec(line);
    if (m && !/^t=/.test(m[1])) out[flat(m[1])] = +m[2];
  }
  return out;
}

const find = (g, pred, rows = [...g.keys()]) => {
  const hits = [];
  for (const r of rows) for (const [c, v] of g.get(r) ?? []) if (v.text && pred(flat(v.text), v.text)) hits.push({ row: r, col: c, text: v.text });
  return hits.sort((a, b) => a.col - b.col || a.row - b.row);
};

// 計算式のあるセル。共有数式（Excel が同じ式を下の行で使い回す保存形式）の2行目以降は、
// 読み込み結果に式が残らないことがあるため、計算済みの数値・真偽値が入っていることでも判断する
const computed = (c) => !!c.formula || (c.value && typeof c.value === "object" && ("Number" in c.value || "Boolean" in c.value || "Error" in c.value));

/** 見出しより下で、計算式の入った行が続く範囲 → データ行 */
function dataRows(sheet, headerRow, cols) {
  const lo = Math.min(...cols), hi = Math.max(...cols);
  const rows = sheet.rows.filter((r) => r.index > headerRow && r.cells.some((c) => computed(c) && c.col >= lo && c.col <= hi)).map((r) => r.index).sort((a, b) => a - b);
  if (!rows.length) return null;
  let end = 0;
  while (end + 1 < rows.length && rows[end + 1] === rows[end] + 1) end++;
  return { first: rows[0], last: rows[end] };
}

const MH_SHEET_KIND = [[/組立1号人孔/, "組立1号"], [/組立楕円人孔/, "組立楕円"], [/組立2,?3号人孔/, "組立2号|組立3号"], [/レジン/, "レジン製1号|小型"], [/小型ﾏﾝﾎｰﾙ|小型マンホール/, "小型"]];

/** 様式（Oxi で読んだ workbook）から入力欄を見つける。 */
export function detectTemplate(wb) {
  const pipe = [], mh = [], codes = { mh: null, pipe: null }, notes = [];
  let fundWords = null;
  wb.sheets.forEach((sheet, index) => {
    const g = grid(sheet, 12);
    const routes = find(g, (t) => t === "路線番号"), stations = find(g, (t) => t === "測点番号");
    const lengths = find(g, (t) => t === "区間距離"), covers = find(g, (t) => t === "土被り");
    if (routes.length && stations.length >= 2 && lengths.length && covers.length) {
      const [dn, up] = stations;
      const codeAt = (st) => find(g, (t) => /組立1号\d/.test(t), [st.row]).find((h) => h.col > st.col && h.col <= st.col + 2);
      const dnCode = codeAt(dn), upCode = codeAt(up);
      const pipeCode = find(g, (t) => /VU150\d/.test(t))[0];
      const fund = find(g, (t) => /国費/.test(t))[0];
      const cover = covers[0];
      const cols = { "路線番号": routes[0].col, "測点番号(下流側)": dn.col, "測点番号(上流側)": up.col, "区間距離": lengths[0].col,
        "土被り(下流側)": cover.col, "土被り(上流側)": cover.col + 1 };
      if (dnCode) cols["人孔コード(下流側)"] = dnCode.col;
      if (upCode) cols["人孔コード(上流側)"] = upCode.col;
      if (pipeCode) cols["管種コード"] = pipeCode.col;
      if (fund) cols["国費/単独"] = fund.col;
      const headerRow = Math.max(...[routes[0], dn, up, lengths[0], cover].map((h) => h.row));
      const rng = dataRows(sheet, headerRow, Object.values(cols));
      if (!rng) return;
      const twoRows = find(g, (t) => /上段.*当初/.test(t)).length > 0;
      const per = twoRows ? 2 : 1;
      pipe.push({ index, name: sheet.name, first: rng.first, per, records: Math.floor((rng.last - rng.first + 1) / per), cols });
      if (dnCode && !codes.mh) codes.mh = legend(dnCode.text);
      if (pipeCode && !codes.pipe) codes.pipe = legend(pipeCode.text);
      if (fund && !fundWords) fundWords = { "国費": "国費", "単独": /単費/.test(flat(fund.text)) ? "単費" : "単独" };
      return;
    }
    const nos = find(g, (t) => /^人孔No\.?$/i.test(t)), depths = find(g, (t) => t === "人孔深");
    if (nos.length && depths.length) {
      const name = flat(sheet.name), kind = MH_SHEET_KIND.find(([re]) => re.test(name))?.[1];
      if (!kind) return;
      const fund = find(g, (t) => t === "予算科目").find((h) => h.col > depths[0].col);
      const cols = { "人孔No.": nos[0].col, "人孔深": depths[0].col };
      if (fund) cols["国費/単独"] = fund.col;
      const headerRow = Math.max(nos[0].row, depths[0].row);
      // 人孔の入力欄そのものには計算式がない → 人孔深の欄を参照する計算式（「=B6」など）の列が続く範囲で決める
      // （シートの下の方にある別の表を、データ行に数えないため）
      const refs = [colName(depths[0].col), colName(nos[0].col)];
      let mirror = null, depthComputed = false;
      for (const r of sheet.rows) {
        if (r.index <= headerRow || r.index > headerRow + 8 || mirror != null) continue;
        const c = r.cells.find((c) => c.formula && refs.some((L) => c.formula.replace(/[$\s+=]/g, "") === `${L}${r.index}`));
        if (c) { mirror = c.col; depthComputed = computed(r.cells.find((x) => x.col === depths[0].col) ?? {}); }
      }
      if (mirror == null) return;
      if (depthComputed) {        // 人孔深を計算で求める様式（地盤高・管底高を入力する）
        notes.push(`「${sheet.name}」は人孔深を地盤高・管底高から計算する様式のため、まだ書き込みに対応していません。`);
        return;
      }
      const rng = dataRows(sheet, headerRow, [mirror]);
      if (!rng) return;
      const per = find(g, (t) => /上段.*当初/.test(t)).length ? 2 : 1;
      mh.push({ index, name: sheet.name, kind, first: rng.first, per, records: Math.floor((rng.last - rng.first + 1) / per), cols });
    }
  });
  if (!pipe.length) throw new Error("数量計算書に、管きょの入力シート（路線番号・測点番号・区間距離・土被りの見出し）が見つかりません。");
  if (!codes.mh) notes.push("人孔種別のコード表が見出しに見つからないため、人孔コードは書き込みません。");
  if (!codes.pipe) notes.push("管種のコード表が見出しに見つからないため、管種コードは書き込みません。");
  // 様式で値・式が入っているセル（書き込まない。列の取り違えで計算式を消さないため）
  const occupied = new Set();
  for (const s of [...pipe, ...mh]) for (const r of wb.sheets[s.index].rows) for (const c of r.cells)
    if (c.formula || (c.value != null && c.value !== "Empty")) occupied.add(`${s.index}:${r.index}:${c.col}`);
  return { pipe, mh, codes, fundWords: fundWords ?? { "国費": "国費", "単独": "単独" }, notes, occupied };
}

const pipeKey = (p) => flat(p).replace("φ", "");                  // VUφ150 → VU150
const mhKey = (k) => flat(k).replace(/^レジン製1号$/, "小型レジン");

/** 人孔の予算科目: つながる区間の国費/単独がそろっていればその値 */
function mhFunds(pipes) {
  const m = new Map();
  for (const r of pipes) for (const st of [r["測点番号(下流側)"], r["測点番号(上流側)"]]) {
    if (!m.has(st)) m.set(st, new Set());
    if (r["国費/単独"]) m.get(st).add(r["国費/単独"]);
  }
  return new Map([...m].filter(([, s]) => s.size === 1).map(([k, s]) => [k, [...s][0]]));
}

/** 入力シートの値（当初・変更）を、様式の入力欄に書くセルの一覧にする。
 *  sets: { 当初: {管きょ, 人孔}, 変更?: {管きょ, 人孔} }。様式の行数に入りきらない分は overflow に返す。 */
export function planEdits(layout, sets) {
  const edits = [], written = [], skipped = [], overflow = { "管きょ": 0, "人孔": {} }, unknown = { pipe: new Set(), mh: new Set() };
  const put = (sheet, row, col, v, key, variant) => {
    if (v === "" || v == null) return;
    if (layout.occupied?.has(`${sheet.index}:${row}:${col}`)) { skipped.push(`${sheet.name}!${colName(col)}${row}`); return; }
    // 路線番号・測点番号・人孔No. は数字だけでも文字列として書く（「1490」「0012」などの番号）
    const num = !/路線番号|測点番号|人孔No/.test(key) && (typeof v === "number" || /^-?\d+(\.\d+)?$/.test(String(v)));
    edits.push({ sheet_index: sheet.index, row, col, new_value: String(v), value_type: num ? "number" : "string" });
    written.push({ sheet: sheet.name, cell: `${colName(col)}${row}`, key, value: v, variant });
  };
  const capacity = layout.pipe.reduce((a, s) => a + s.records, 0);
  for (const [variant, off] of [["当初", 0], ["変更", 1]]) {
    const data = sets[variant];
    if (!data) continue;
    const pipes = data["管きょ"];
    pipes.forEach((r, i) => {
      if (i >= capacity) return;
      let k = i, sheet = layout.pipe[0];
      for (const s of layout.pipe) { if (k < s.records) { sheet = s; break; } k -= s.records; }
      if (off && sheet.per < 2) return;                           // 下段のない様式には変更を書かない
      const row = sheet.first + k * sheet.per + off;
      const c = sheet.cols;
      const mhCode = (kind) => (kind ? layout.codes.mh?.[mhKey(kind)] : undefined);
      const pc = layout.codes.pipe?.[pipeKey(r["管種・管径"])];
      if (r["管種・管径"] && pc == null) unknown.pipe.add(r["管種・管径"]);
      for (const side of ["下流側", "上流側"]) {
        const kind = r[`人孔種別(${side})`];
        if (kind && mhCode(kind) == null) unknown.mh.add(kind);
        if (c[`人孔コード(${side})`] != null) put(sheet, row, c[`人孔コード(${side})`], mhCode(kind), `人孔コード(${side})`, variant);
        put(sheet, row, c[`測点番号(${side})`], r[`測点番号(${side})`], `測点番号(${side})`, variant);
        put(sheet, row, c[`土被り(${side})`], r[`土被り(${side})`], `土被り(${side})`, variant);
      }
      put(sheet, row, c["路線番号"], r["路線番号"], "路線番号", variant);
      if (c["管種コード"] != null) put(sheet, row, c["管種コード"], pc, "管種コード", variant);
      put(sheet, row, c["区間距離"], r["区間距離"], "区間距離", variant);
      if (c["国費/単独"] != null) put(sheet, row, c["国費/単独"], layout.fundWords[r["国費/単独"]] ?? r["国費/単独"], "国費/単独", variant);
    });
    if (off === 0) overflow["管きょ"] = Math.max(0, pipes.length - capacity);
    const funds = mhFunds(pipes);
    const byKind = new Map();
    for (const r of data["人孔"]) {
      const sheets = layout.mh.filter((s) => s.kind.split("|").includes(r["人孔種別"]));
      if (!sheets.length) continue;                                 // 点検孔など: 管きょシートの人孔コードで集計される
      const key = sheets.map((s) => s.name).join();
      const i = byKind.get(key) ?? 0;
      byKind.set(key, i + 1);
      let k = i, sheet = null;
      for (const s of sheets) { if (k < s.records) { sheet = s; break; } k -= s.records; }
      if (!sheet) { if (off === 0) overflow["人孔"][r["人孔種別"]] = (overflow["人孔"][r["人孔種別"]] ?? 0) + 1; continue; }
      if (off && sheet.per < 2) continue;
      const row = sheet.first + k * sheet.per + off;
      put(sheet, row, sheet.cols["人孔No."], r["人孔No."], "人孔No.", variant);
      put(sheet, row, sheet.cols["人孔深"], r["人孔深"], "人孔深", variant);
      const fd = funds.get(r["人孔No."]);
      if (sheet.cols["国費/単独"] != null && fd) put(sheet, row, sheet.cols["国費/単独"], layout.fundWords[fd] ?? fd, "国費/単独", variant);
    }
  }
  return { edits, written, skipped, overflow, unknown: { pipe: [...unknown.pipe], mh: [...unknown.mh] } };
}

/** 様式に書き込んだ xlsx を返す（計算は Excel で開いたときに行われる）。 */
export function fillTemplate(oxi, bytes, sets) {
  const layout = detectTemplate(oxi.parse_spreadsheet(bytes));
  const plan = planEdits(layout, sets);
  return { bytes: oxi.edit_xlsx(bytes, plan.edits), layout, ...plan };
}
