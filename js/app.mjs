// 画面の制御。図面の読み取り・検算・Excel の計算はすべてこのブラウザの中で行う。
// AI チェックだけは、利用者が押したときに限り、図面の文字データを Claude API に送る。
import * as ez from "../vendor/ezjww/ezjww.mjs";
import { readSheet, runTakeoff, projectFromSheets, diffSheets, PIPE_FILLED, PIPE_FILLED_ALL, MH_FILLED, PIPE_COLUMNS, MH_COLUMNS, sheetCsv } from "./core.mjs";
import { DrawingView } from "./render.mjs";
import { fillWorkbook, recalc, readSummary, readCalc, summaryCsv } from "./sheet.mjs";
import { fillTemplate } from "./template.mjs";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
/** 子要素を入れ替える（null・false は飛ばす。replaceChildren は null を文字の「null」にしてしまうため） */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : String(k));
  return e;
};

const ezReady = ez.init(new URL("../vendor/ezjww/ezjww_wasm_bg.wasm", import.meta.url));
const views = new Map();          // "当初/縦断図"・"当初/図面名" → { box, doc, view }（図面は開いたときに描く）
let state = null;                 // { sets: { 当初, 変更? }, variant, drawing, calc, ai }

// ---------------------------------------------------------------- 図面の読み込み

// 図面は DXF 形式（ブロックを展開した中身まで）で読む。設計図をまとめて貼った図面は中身がブロックに入っているため
const readDxf = (bytes) => ez.readDxfDocument(bytes, true, 32, "paper_millimeters", 1);

/** 選ばれた図面を読む。2通りの持ち方に対応する:
 *   1組  … 平面図と縦断図が別のファイル（縦断図のある図面が1枚だけ）
 *   工事一式 … 1枚に平面図・縦断図が載った図面の束（豊川市の実図面。縦断図のある図面が2枚以上）。図面をまたいで検算する */
async function readSet(files) {
  await ezReady;
  const jww = files.filter((f) => /\.jww$/i.test(f.name));
  if (!jww.length) throw new Error("Jw_cad（.jww）の図面が含まれていません。");
  const t0 = performance.now();
  const docs = [];
  for (const f of jww) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!ez.isJwwFile(bytes)) throw new Error(`「${f.name}」は Jw_cad（.jww）の図面ではないようです`);
    const doc = readDxf(bytes), name = f.name.replace(/\.jww$/i, "");
    docs.push({ name, file: f.name, doc, sheet: readSheet(doc, name) });
  }
  docs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const withProfile = docs.filter((d) => d.sheet);
  if (!withProfile.length) throw new Error("縦断図が見つかりません。縦断図（測点・地盤高・管底高の帯がある図面）を含めてください。");
  if (withProfile.length >= 2 || withProfile[0].sheet.head.L != null) {
    const r = projectFromSheets(withProfile.map((d) => d.sheet), docs.filter((d) => !d.sheet).map((d) => d.name));
    return { ...r, ignored: files.length - jww.length, ms: Math.round(performance.now() - t0),
      drawings: docs.map((d) => ({ key: d.name, label: d.sheet ? d.name : `${d.name}（縦断図なし）`, doc: d.doc })) };
  }
  const profile = withProfile[0], plan = docs.find((d) => !d.sheet);
  const r = runTakeoff(profile.doc, plan?.doc, { profile: profile.file, plan: plan?.file });
  return { ...r, mode: "pair", files: { profile: { name: profile.file, doc: profile.doc }, plan: plan ? { name: plan.file, doc: plan.doc } : null },
    ms: Math.round(performance.now() - t0), drawings: [{ key: "縦断図", label: "縦断図", doc: profile.doc }, { key: "平面図", label: "平面図", doc: plan?.doc }] };
}

async function openBase(files) {
  const set = await readSet(files);
  state = { sets: { "当初": set }, variant: "当初", drawing: set.drawings.find((d) => d.doc)?.key, calc: null, ai: null };
  $("#start").hidden = true;
  $("#work").hidden = false;
  $("#viewers").replaceChildren();
  views.clear();
  mountViews("当初", set);
  renderAll();
  updateChrome();
  computeSheet();
}

async function openChange(files) {
  const set = await readSet(files);
  state.sets["変更"] = set;
  state.calc = null; state.own = null;
  mountViews("変更", set);
  state.variant = "変更";
  renderAll();
  updateChrome();
  computeSheet();
  selectTab("diff");
}

async function sampleFiles(code) {
  const get = async (n) => new File([await (await fetch(new URL(`../samples/工事${code}_${n}.jww`, import.meta.url))).arrayBuffer()], `工事${code}_${n}.jww`);
  return [await get("02_縦断図"), await get("01_平面図")];
}

async function openSample(code) {
  const [base, change] = code.split("+");
  await openBase(await sampleFiles(base));
  if (change) await openChange(await sampleFiles(change));
}

function mountViews(variant, set) {
  for (const d of set.drawings) {
    const box = h("div", { class: "viewer", hidden: true });
    $("#viewers").append(box);
    views.set(`${variant}/${d.key}`, { box, doc: d.doc, view: null, has: !!d.doc });
  }
}

/** 図面を描く（初めて表示するときだけ。1枚に十数万本の線がある図面もあるため） */
function viewOf(k) {
  const v = views.get(k);
  if (v && v.has && !v.view) { v.box.hidden = false; v.view = new DrawingView(v.box); v.view.load(v.doc); }
  return v;
}

// ---------------------------------------------------------------- 表示

const cur = () => state.sets[state.variant];
const hasChange = () => !!state.sets["変更"];

const isProject = (set = cur()) => set.mode === "project";

function renderAll() {
  const fileChip = (label, text) => h("span", {}, h("b", {}, label), text);
  const chips = [];
  for (const [v, set] of Object.entries(state.sets)) {
    const pre = hasChange() ? `${v} ` : "";
    if (isProject(set)) chips.push(fileChip(`${pre}工事一式`, `縦断図のある図面 ${set.sheets.length} 枚`
      + (set.skipped.length ? `（ほかに縦断図のない図面 ${set.skipped.length} 枚）` : "") + (set.ignored ? `・.jww 以外の ${set.ignored} ファイルは読み飛ばし` : "")));
    else chips.push(fileChip(`${pre}縦断図`, set.files.profile?.name ?? "なし"), fileChip(`${pre}平面図`, set.files.plan?.name ?? "なし"));
  }
  $("#files").replaceChildren(...chips);
  $("#vtabs").hidden = !hasChange();
  $("#tab-diff").hidden = !hasChange();
  for (const b of $$("#vtabs [data-v]")) b.classList.toggle("on", b.dataset.v === state.variant);
  renderDrawingTabs();
  showDrawing(state.drawing);
  renderSummary();
  renderChecks();
  renderPipe();
  renderMh();
  renderCalc();
  renderDiff();
  renderAi();
}

function allChecks() {
  return Object.entries(state.sets).flatMap(([v, set]) => set.checks.map((c) => ({ ...c, variant: v })));
}

function renderSummary() {
  const set = cur(), checks = allChecks();
  const errs = checks.filter((c) => c.level === "error").length, warns = checks.filter((c) => c.level === "warn").length;
  const filled = (rows, cols) => rows.reduce((n, r) => n + cols.filter((c) => r[c] !== "" && r[c] != null).length, 0);
  const cells = filled(set.sheet["管きょ"], PIPE_FILLED_ALL) + filled(set.sheet["人孔"], MH_FILLED);
  const card = (cls, k, v, small) => h("div", { class: `card ${cls}` }, h("div", { class: "k" }, k), h("div", { class: "v num" }, v, small ? h("small", {}, small) : null));
  $("#summary").replaceChildren(
    card("", `読み取った区間・人孔${hasChange() ? `（${state.variant}）` : ""}`, `${set.sheet["管きょ"].length} 区間`,
      `・ ${set.sheet["人孔"].length} 基` + (isProject(set) ? `（図面 ${set.sheets.length} 枚）` : "")),
    card("", "入力シートに入れる値", `${cells}`, "セル"),
    card(errs ? "err" : "ok", "誤りの疑い", errs ? `${errs} 件` : "なし", errs ? "要確認" : "検算はすべて一致"),
    card(warns ? "warn" : "ok", "念のため確認", warns ? `${warns} 件` : "なし", `読み取りと検算 ${set.ms} ms`));
  $("#n-check").textContent = errs + warns || "";
}

/** 図面の切り替え。1組なら「縦断図・平面図」のタブ、工事一式なら図面の一覧から選ぶ */
function renderDrawingTabs() {
  const set = cur(), box = $("#dsel");
  if (!isProject(set)) {
    box.replaceChildren(...set.drawings.map((d) => {
      const b = h("button", { "data-d": d.key, class: d.key === state.drawing ? "on" : "" }, d.label);
      b.addEventListener("click", () => showDrawing(d.key));
      return b;
    }));
    return;
  }
  const errSheets = new Set(set.checks.filter((c) => c.level === "error").map((c) => c.sheet));
  const sel = h("select", { id: "dselect", "aria-label": "表示する図面" }, set.drawings.map((d) =>
    h("option", { value: d.key, disabled: !d.doc }, (errSheets.has(d.key) ? "● " : "") + d.label)));
  sel.value = state.drawing;
  sel.addEventListener("change", () => showDrawing(sel.value));
  box.replaceChildren(sel);
}

function showDrawing(sheet, variant = state.variant) {
  if (!views.has(`${variant}/${sheet}`)) sheet = state.sets[variant].drawings.find((d) => d.doc)?.key;
  const switched = state.variant !== variant;
  state.drawing = sheet; state.variant = variant;
  if (switched) renderDrawingTabs();
  for (const b of $$("#dsel [data-d]")) b.classList.toggle("on", b.dataset.d === sheet);
  const sel = $("#dselect"); if (sel) sel.value = sheet;
  for (const b of $$("#vtabs [data-v]")) b.classList.toggle("on", b.dataset.v === variant);
  for (const [k, v] of views) v.box.hidden = k !== `${variant}/${sheet}`;
  const v = viewOf(`${variant}/${sheet}`);
  if (v?.view) requestAnimationFrame(() => v.view.fit());
}

/** 根拠の文字を図面上で示す。evidences の各要素に sheet があれば、その図面の文字だけを示す */
function point(variant, sheet, evidences, tone) {
  const evs = [evidences ?? []].flat(4).filter(Boolean);
  sheet ??= evs.find((e) => e.sheet)?.sheet ?? "縦断図";
  if (!views.get(`${variant}/${sheet}`)?.has) return;
  if (state.variant !== variant) { state.variant = variant; renderPipe(); renderMh(); renderSummary(); }
  showDrawing(sheet, variant);
  const v = viewOf(`${variant}/${sheet}`);
  requestAnimationFrame(() => v.view.highlight(evs.filter((e) => !e.sheet || e.sheet === sheet || !isProject(state.sets[variant])), tone));
}

const CHECK_TITLE = {
  invert_vs_slope: "管底高と勾配が合わない", reverse_slope: "逆勾配", dist_vs_length: "区間距離と延長が違う", cum_distance: "追加距離が合わない",
  mh_drop: "人孔内の落差", depth: "人孔深が合わない", depth_label: "人孔深の書き方が2通り", cover: "土被りが合わない", min_cover: "土被りが浅い",
  mh_names: "人孔番号が違う", mh_type: "人孔の種類が違う", plan_vs_profile: "平面図と縦断図が違う", summary_length: "見出しの延長が合わない",
  summary_count: "見出しの箇所数が合わない", lateral_vs_masu: "取付管とますの数", missing: "読み取れない値", extract: "読み取りの注意",
  point_only: "人孔ではない点", cover_rule: "土被りの計算の流儀", branch_break: "枝線の区切り", depth_rule: "人孔深の書き方（落差2cm）",
  x_ground: "地盤高が図面ごとに違う", x_type: "人孔の種類が図面ごとに違う", x_depth_label: "人孔深の注記が図面ごとに違う",
  x_depth: "人孔深が合わない（全図面の管で判定）", x_depth_rule: "人孔深の書き方（落差2cm）", x_span_length: "距離が図面ごとに違う",
  x_span_slope: "勾配が図面ごとに違う", x_span_pipe: "管種が図面ごとに違う", x_head_missing: "延長の見出しがない",
  x_head_length: "見出しの延長と縦断図が違う", x_total_length: "延長の合計", x_head_counts: "見出しの人孔の箇所数",
};
const LEVEL_NAME = { error: "誤りの疑い", warn: "確認", info: "参考" };

function select(box, item) { box.querySelectorAll(".item, td.sel").forEach((x) => x.classList.remove("sel")); item.classList.add("sel"); }

function renderChecks() {
  const box = $("#s-check"), checks = allChecks();
  box.replaceChildren();
  const main = checks.filter((c) => c.level !== "info"), info = checks.filter((c) => c.level === "info");
  main.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
  if (!main.length) box.append(h("div", { class: "okbox" }, "検算で食い違いは見つかりませんでした。"));
  const item = (c) => {
    const proj = isProject(state.sets[c.variant]);
    const el = h("div", { class: `item ${c.level}` },
      h("div", {}, hasChange() ? h("span", { class: `tag ${c.variant === "変更" ? "chg" : ""}` }, c.variant) : null,
        proj && c.sheet ? h("span", { class: "tag" }, c.sheets?.length > 1 ? `${c.sheets.length} 枚の図面` : c.sheet) : null,
        h("span", { class: "lvl" }, LEVEL_NAME[c.level] ?? c.level), h("span", { class: "t" }, `${c.target}：${CHECK_TITLE[c.check] ?? c.check}`)),
      h("div", { class: "m" }, c.message));
    el.addEventListener("click", () => { select(box, el); point(c.variant, c.sheet ?? (proj ? null : "縦断図"), c.evidence, c.level === "error" ? "error" : "warn"); });
    return el;
  };
  box.append(...main.map(item));
  if (info.length) box.append(h("details", { class: "info-list" }, h("summary", {}, `自動で判断したこと（${info.length} 件）`), ...info.map(item)));
  const items = ["区間ごとの管底高の差 ＝ 区間距離 × 勾配", "人孔深 ＝ 地盤高 − 最も低い管底高（接続管を含む。人孔内の落差 2cm を含む書き方も可）",
    "土被り ＝ 地盤高 − 管底高 − 換算値（管の外径。図面ごとの流儀を推定）", "追加距離 ＝ 区間距離の累計"];
  if (isProject()) items.push("同じ人孔の地盤高・種類・人孔深が、図面ごとに同じか", "人孔深を、全図面に描かれた管のうち最も低いもので判定",
    "同じ区間の距離・勾配・管種が、図面ごとに同じか", "各図面の見出し（汚水管路施設延長 L=）と、その図面の縦断図の区間距離の合計");
  else items.push("平面図の管路注記（延長・勾配・管径）と縦断図", "平面図の見出し（L=、N=箇所）と縦断図の合計", "取付管の本数と汚水ますの数");
  box.append(h("div", { class: "done" }, "突き合わせた内容", h("ul", {}, items.map((t) => h("li", {}, t)))));
}

function badNames(set) {
  return new Set(set.checks.filter((c) => c.level === "error").flatMap((c) => c.target.split(/[→（ ]/)));
}

function table(rows, cols, onCell, { bad = new Set(), changed = new Map() } = {}) {
  return h("table", { class: "grid" },
    h("thead", {}, h("tr", {}, cols.map((c) => h("th", {}, c)))),
    h("tbody", {}, rows.map((r, i) => h("tr", { class: cols.some((c) => bad.has(String(r[c]))) ? "bad" : "" },
      cols.map((c) => {
        const v = r[c], src = r._src?.[c], chg = changed.get(`${i}/${c}`);
        const td = h("td", { class: `${/^-?\d+(\.\d+)?$/.test(String(v)) ? "n" : ""} ${src ? "src" : ""} ${v === "" ? "empty" : ""} ${chg ? "chg" : ""}`,
          title: chg ? `当初 ${chg}` : null }, v === "" ? "—" : v);
        if (src) td.addEventListener("click", () => { $$("td.sel").forEach((x) => x.classList.remove("sel")); td.classList.add("sel"); onCell(src, r); });
        return td;
      })))));
}

function changedCells(name) {
  const m = new Map();
  if (!hasChange() || state.variant !== "変更") return m;
  const d = diffSheets(state.sets["当初"].sheet, state.sets["変更"].sheet)[name];
  const rows = state.sets["変更"].sheet[name];
  for (const r of d) for (const c of r.cells) {
    const i = rows.indexOf(r.change);
    if (i >= 0) m.set(`${i}/${c.col}`, c.from);
  }
  return m;
}

function variantNote() {
  return hasChange() ? h("p", { class: "note" }, h("span", { class: `tag ${state.variant === "変更" ? "chg" : ""}` }, state.variant),
    state.variant === "変更" ? "変更図面の値です（数量計算書の下段に入れます）。当初から変わったセルを色付けしています。" : "当初図面の値です（数量計算書の上段に入れます）。図面の上の「当初／変更」で切り替えます。") : null;
}

/** 入力シートのセルの根拠を示す図面。工事一式なら行の「図面」列 */
const srcSheet = (src, r) => (!Array.isArray(src) && src?.sheet) || r?.["図面"] || "縦断図";

function renderPipe() {
  const set = cur(), rows = set.sheet["管きょ"], proj = isProject(set);
  const cols = proj ? ["図面", ...PIPE_FILLED] : PIPE_FILLED_ALL;
  fill($("#s-pipe"), 
    variantNote(),
    h("p", { class: "note" }, "数量計算書の入力シートに入れる値です。値を押すと、図面上の根拠の文字を示します。",
      proj ? "同じ区間が複数の図面に描かれている場合は、最初の図面の1行だけにしています。流れの向きは図面ごとに管底高から判断しました。"
        : `管路は${set.sheet.direction > 0 ? "図面の左が上流" : "図面の左が下流"}と判断しました。`),
    table(rows, cols, (src, r) => point(state.variant, srcSheet(src, r), [src], "info"), { bad: badNames(set), changed: changedCells("管きょ") }),
    h("p", { class: "note" }, proj ? "標準横断図・舗装構成図からの拾い（基礎材・舗装幅員・舗装厚）は、工事一式の図面にはまだ対応していません。" : set.section
      ? "基礎材・舗装幅員・舗装厚は、標準横断図・舗装構成図から拾いました（工事全体に同じ値を入れています）。"
      : "標準横断図・舗装構成図が見つからなかったため、基礎材・舗装幅員・舗装厚の列は空欄です。",
      "まだ拾っていない列：", PIPE_COLUMNS.filter((c) => !PIPE_FILLED_ALL.includes(c)).join("・"), "（人孔構造図・施工条件から決まるもの）。"),
    h("div", { class: "dl" }, h("button", { class: "btn small", onclick: () => download(sheetCsv(rows, proj ? ["図面", ...PIPE_COLUMNS] : PIPE_COLUMNS), `入力シート_管きょ_${state.variant}.csv`, "text/csv") }, "CSVで保存")));
}

function renderMh() {
  const set = cur(), rows = set.sheet["人孔"], proj = isProject(set);
  fill($("#s-mh"), 
    variantNote(),
    h("p", { class: "note" }, "人孔の種類と人孔深です。人孔深は縦断図の帯、なければ人孔の注記（H=）から読みます。接続管種（東西南北）・荷重・底部工などは人孔構造図から拾う予定です（未対応）。"),
    proj ? h("p", { class: "note" }, "既設の人孔（「MC(既設)」など）と、種類・人孔深の注記がない点（K1・S1 など）は除いています。") : null,
    table(rows, proj ? ["図面", ...MH_FILLED] : MH_FILLED, (src, r) => point(state.variant, srcSheet(src, r), [src], "info"), { changed: changedCells("人孔") }),
    h("div", { class: "dl" }, h("button", { class: "btn small", onclick: () => download(sheetCsv(rows, proj ? ["図面", ...MH_COLUMNS] : MH_COLUMNS), `入力シート_人孔_${state.variant}.csv`, "text/csv") }, "CSVで保存")));
}

// ---------------------------------------------------------------- Excel の計算（Oxi）

let oxiPromise = null, template = null;
function loadOxi(onProgress) {
  if (oxiPromise) return oxiPromise;
  oxiPromise = (async () => {
    const oxi = await import("../vendor/oxi/oxicells_lite.js");
    const res = await fetch(new URL("../vendor/oxi/oxicells_lite_bg.wasm", import.meta.url));
    const total = Number(res.headers.get("content-length")) || 4.3e6;
    const reader = res.body.getReader(), chunks = [];
    let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onProgress?.(got / total); }
    const bytes = new Uint8Array(got);
    let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
    await oxi.default({ module_or_path: bytes });
    const [tb, map] = await Promise.all([
      fetch(new URL("../template/数量計算書_模擬版.xlsx", import.meta.url)).then((r) => r.arrayBuffer()),
      fetch(new URL("../template/template_map.json", import.meta.url)).then((r) => r.json())]);
    template = { bytes: new Uint8Array(tb), map };
    return oxi;
  })();
  return oxiPromise;
}

async function computeSheet() {
  const mine = state;
  try {
    const oxi = await loadOxi((p) => { const bar = document.getElementById("oxi-bar"); if (bar) bar.style.width = `${Math.round(p * 100)}%`; });
    const t0 = performance.now();
    const base = fillWorkbook(oxi, template.bytes, template.map, mine.sets["当初"].sheet, 0);
    let bytes = base.bytes, written = base.written.length, changeSummary = null;
    if (mine.sets["変更"]) {
      const ch = fillWorkbook(oxi, bytes, template.map, mine.sets["変更"].sheet, 1);   // 下段＝変更
      bytes = ch.bytes; written += ch.written.length;
      // 変更後の数量: 変更の値で計算式を回す（模擬版の計算書は上段から計算するため、別のコピーで計算する）
      const alt = fillWorkbook(oxi, template.bytes, template.map, mine.sets["変更"].sheet, 0);
      changeSummary = readSummary(recalc(oxi, alt.bytes, template.map).wb, template.map);
    }
    const { wb, xlsx } = recalc(oxi, bytes, template.map);
    mine.calc = { calc: readCalc(wb, template.map), summary: readSummary(wb, template.map), changeSummary, xlsx, written,
      ms: Math.round(performance.now() - t0) };
  } catch (e) {
    console.error(e);
    mine.calc = { error: `数量計算書の計算でエラーが出ました: ${e.message ?? e}` };
  }
  if (state === mine) { renderCalc(); renderDiff(); }
}

const SUM_COLS = ["区分", "工種", "種別・規格", "単位", "数量"];

// ---------------------------------------------------------------- 自治体の様式への書き込み

/** 利用者が持っている数量計算書の様式（xlsx）に、図面から拾った値を書き込む。様式はこの端末の外に出さない。
 *  計算は様式の計算式のまま、Excel で開いたときに行われる（ここでは入力欄に値を書くだけ）。 */
async function fillOwnTemplate(file) {
  const mine = state;
  mine.own = { busy: true, name: file.name };
  renderCalc();
  try {
    const oxi = await loadOxi();
    const t0 = performance.now();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sets = Object.fromEntries(Object.entries(mine.sets).map(([v, set]) => [v, set.sheet]));
    const r = fillTemplate(oxi, bytes, sets);
    mine.own = { name: file.name, ...r, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    console.error(e);
    mine.own = { name: file.name, error: `様式への書き込みでエラーが出ました: ${e.message ?? e}` };
  }
  if (state === mine) renderCalc();
}

function ownTemplateBox() {
  const own = state.own;
  const input = h("input", { type: "file", accept: ".xlsx", hidden: true });
  input.addEventListener("change", () => input.files[0] && fillOwnTemplate(input.files[0]));
  const parts = [h("h3", { style: "margin-top:0" }, "お使いの数量計算書（様式）に書き込む"),
    h("p", { class: "note" }, "数量計算書の様式（.xlsx）を選ぶと、見出しの文字から入力欄（路線番号・測点番号・人孔種別・管種・区間距離・土被り・国費/単費、人孔No.・人孔深）を見つけ、",
      "図面から拾った値を書き込みます", hasChange() ? "（上段＝当初、下段＝変更）" : "", "。コードは様式の凡例から読みます。様式はこの端末の外に送りません。計算は様式の計算式のまま、Excel で開いたときに行われます。"),
    h("div", { class: "dl" }, h("label", { class: "btn primary small" }, "様式を選んで書き込む", input))];
  if (own?.busy) parts.push(h("p", { class: "note" }, `「${own.name}」を読み込んで書き込んでいます（大きな様式では数十秒かかります）…`));
  if (own?.error) parts.push(h("div", { class: "err-msg" }, own.error));
  if (own?.bytes) {
    const L = own.layout, warn = [];
    if (own.overflow["管きょ"]) warn.push(`管きょ ${own.overflow["管きょ"]} 区間が、様式の行数（${L.pipe.reduce((a, x) => a + x.records, 0)} 区間）に入りきりませんでした`);
    for (const [k, n] of Object.entries(own.overflow["人孔"])) warn.push(`${k} ${n} 基が、様式の行数に入りきりませんでした`);
    if (own.unknown.pipe.length) warn.push(`様式のコード表にない管種: ${own.unknown.pipe.join("、")}（管種コードは空欄）`);
    if (own.unknown.mh.length) warn.push(`様式のコード表にない人孔種別: ${own.unknown.mh.join("、")}（人孔コードは空欄）`);
    if (own.skipped.length) warn.push(`様式で計算式・値が入っているため書き込まなかったセル ${own.skipped.length} か所（${own.skipped.slice(0, 4).join("、")}${own.skipped.length > 4 ? " ほか" : ""}）`);
    warn.push(...L.notes);
    parts.push(
      h("div", { class: "okbox" }, `「${own.name}」に ${own.written.length} セルを書き込みました（${own.ms} ms）。`),
      h("p", { class: "note" }, "見つけた入力欄：", [...L.pipe.map((x) => `${x.name}（${x.records} 区間）`), ...L.mh.map((x) => `${x.name}（${x.records} 基）`)].join("・")),
      warn.length ? h("div", { class: "err-msg" }, h("b", {}, "確認してください"), h("ul", {}, warn.map((w) => h("li", {}, w)))) : null,
      h("div", { class: "dl" }, h("button", { class: "btn primary small",
        onclick: () => download(own.bytes, own.name.replace(/\.xlsx$/i, "") + "_図面から入力.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") }, "書き込んだ数量計算書を保存")));
  }
  return h("div", { class: "ai-box own-template" }, ...parts);
}

function renderCalc() {
  const s = $("#s-calc");
  if (!state.calc) {
    $("#calc-state").textContent = "…"; $("#calc-state").className = "busy";
    fill(s, ownTemplateBox(), h("p", { class: "note" }, "模擬版の数量計算書を計算するため、Excel の計算エンジン（Oxi）を読み込んでいます。"), h("div", { class: "progress" }, h("i", { id: "oxi-bar" })));
    return;
  }
  if (state.calc.error) { fill(s, ownTemplateBox(), h("div", { class: "err-msg" }, state.calc.error)); return; }
  const { calc, summary, ms, written } = state.calc;
  const noCode = Object.entries(Object.values(state.sets).flatMap((x) => x.sheet["管きょ"]).filter((r) => r["管種コード"] === "")
    .reduce((a, r) => ((a[r["管種・管径"]] = (a[r["管種・管径"]] ?? 0) + 1), a), {}));
  $("#calc-state").textContent = "✓"; $("#calc-state").className = "ok";
  fill(s,
    ownTemplateBox(),
    h("h3", {}, "模擬版の数量計算書で計算した結果"),
    h("p", { class: "note" }, `図面から拾った値 ${written} セルを数量計算書（模擬版）の入力シートに書き込み${hasChange() ? "（上段＝当初、下段＝変更）" : ""}、様式の計算式のまま、このブラウザの中で再計算しました（${ms} ms）。`),
    noCode.length ? h("div", { class: "err-msg" }, "管種コードが未登録の管種があり、その区間は模擬版の数量計算書では計算されません（#VALUE! と表示）：",
      noCode.map(([p, n]) => `${p} ${n} 区間`).join("、"), "。管種コードは市の様式で確認してから登録します。") : null,
    h("div", { class: "dl" },
      h("button", { class: "btn primary small", onclick: () => download(state.calc.xlsx, "数量計算書_計算済み.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") }, "数量計算書（計算済み）を保存"),
      h("button", { class: "btn small", onclick: () => download(summaryCsv(summary), "取込用_集計_当初.csv", "text/csv") }, "取込用CSV（模擬）を保存")),
    h("h3", {}, `集計（積算システムへの取込用CSVの元）${hasChange() ? "・当初" : ""}`),
    h("table", { class: "grid" }, h("thead", {}, h("tr", {}, SUM_COLS.map((c) => h("th", {}, c)))),
      h("tbody", {}, summary.map((r) => h("tr", {}, SUM_COLS.map((c) => h("td", { class: c === "数量" ? "n" : "" }, r[c])))))),
    h("h3", {}, `第1号計算書 土工計算書${hasChange() ? "・当初" : ""}`),
    h("div", { style: "overflow:auto" }, h("table", { class: "grid" }, h("thead", {}, h("tr", {}, calc.header.map((c) => h("th", {}, c)))),
      h("tbody", {}, calc.rows.map((r) => h("tr", {}, r.map((v) => h("td", { class: typeof v === "number" ? "n" : "" }, typeof v === "number" ? +v.toFixed(3) : v))))))),
    h("p", { class: "note" }, "※ 数量計算書は豊川市の様式を説明会の投影画面から再現した模擬版で、計算式の係数は仮の値です。実物の様式に差し替えると、市の計算式どおりの数量になります。積算システムの取込用CSVの形式も、採択後に実際の仕様に合わせます。"));
}

// ---------------------------------------------------------------- 当初と変更

function renderDiff() {
  const s = $("#s-diff");
  if (!hasChange()) { s.replaceChildren(); return; }
  const d = diffSheets(state.sets["当初"].sheet, state.sets["変更"].sheet);
  const rows = [];
  for (const name of ["管きょ", "人孔"]) for (const r of d[name]) {
    if (r.status === "same") continue;
    if (r.status !== "changed") rows.push({ name, key: r.key, col: r.status === "added" ? "（区間の追加）" : "（区間の削除）", from: "", to: "", r });
    for (const c of r.cells) rows.push({ name, key: r.key, col: c.col, from: c.from, to: c.to, c });
  }
  $("#n-diff").textContent = rows.length || "";
  $("#n-diff").className = "busy";
  const sumDiff = [];
  if (state.calc?.changeSummary) {
    const key = (r) => `${r["区分"]}|${r["工種"]}|${r["種別・規格"]}|${r["単位"]}`;
    const a = new Map(state.calc.summary.map((r) => [key(r), r])), b = new Map(state.calc.changeSummary.map((r) => [key(r), r]));
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const ra = a.get(k), rb = b.get(k), qa = Number(ra?.["数量"] ?? 0), qb = Number(rb?.["数量"] ?? 0);
      const [kubun, kind, spec, unit] = k.split("|");
      sumDiff.push({ kubun, kind, spec, unit, qa, qb, dq: Math.round((qb - qa) * 1000) / 1000 });
    }
  }
  fill(s,
    h("p", { class: "note" }, "当初図面と変更図面から拾った値を、区間（下流・上流の測点の組）と人孔番号で突き合わせました。行を押すと、変更図面の該当箇所を示します。変更の値は数量計算書の下段に入ります。"),
    rows.length ? h("table", { class: "grid" },
      h("thead", {}, h("tr", {}, ["区分", "区間・人孔", "項目", "当初", "変更"].map((c) => h("th", {}, c)))),
      h("tbody", {}, rows.map((x) => {
        const tr = h("tr", {}, h("td", {}, x.name), h("td", {}, x.key), h("td", {}, x.col), h("td", { class: "n" }, x.from), h("td", { class: "n chg" }, x.to));
        tr.style.cursor = "pointer";
        tr.addEventListener("click", () => {
          const ev = x.c ? [x.c.srcChange] : Object.values(x.r.change?._src ?? x.r.base?._src ?? {});
          const row = x.r?.change ?? x.r?.base;
          point(x.c || x.r.change ? "変更" : "当初", isProject() ? row?.["図面"] : "縦断図", ev, "warn");
        });
        return tr;
      }))) : h("div", { class: "okbox" }, "当初と変更で、入力シートに入れる値の違いはありません。"),
    h("h3", {}, "数量の増減（模擬版の計算式による）"),
    !state.calc ? h("p", { class: "note" }, "計算エンジンの読み込みを待っています。") :
      h("table", { class: "grid" }, h("thead", {}, h("tr", {}, ["区分", "工種", "種別・規格", "単位", "当初", "変更", "増減"].map((c) => h("th", {}, c)))),
        h("tbody", {}, sumDiff.map((r) => h("tr", {}, h("td", {}, r.kubun), h("td", {}, r.kind), h("td", {}, r.spec), h("td", {}, r.unit),
          h("td", { class: "n" }, r.qa), h("td", { class: "n" }, r.qb), h("td", { class: `n ${r.dq > 0 ? "up" : r.dq < 0 ? "down" : ""}` }, r.dq > 0 ? `+${r.dq}` : r.dq || "—"))))),
    h("div", { class: "dl" }, h("button", { class: "btn small", onclick: () => download(diffCsv(rows, sumDiff), "当初と変更の差分.csv", "text/csv") }, "差分をCSVで保存")));
}

function diffCsv(rows, sumDiff) {
  const lines = [["区分", "区間・人孔", "項目", "当初", "変更"].join(",")];
  for (const x of rows) lines.push([x.name, x.key, x.col, x.from, x.to].join(","));
  lines.push("", ["区分", "工種", "種別・規格", "単位", "当初", "変更", "増減"].join(","));
  for (const r of sumDiff) lines.push([r.kubun, r.kind, r.spec, r.unit, r.qa, r.qb, r.dq].join(","));
  return "﻿" + lines.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- AI チェック（任意）

const JUDGE_CLASS = { "図面の誤記": "typo", "抽出ミス": "miss", "問題なし": "ok", "判断不能": "" };

function renderAi() {
  const s = $("#s-ai");
  const ai = state.ai;
  if (isProject()) {
    s.replaceChildren(h("div", { class: "ai-box" }, h("p", { style: "margin-top:0" }, h("b", {}, "工事一式の図面の AI チェックは準備中です。")),
      h("p", { class: "note" }, "縦断図には取付管の注記として個人名が書かれていることがあるため、名前を伏せてから送る仕組みを入れたうえで使えるようにします。図面の読み取りと検算は、このブラウザの中だけで行っています。")));
    return;
  }
  const keyInput = h("input", { type: "password", placeholder: "Claude API キー（sk-ant-…）", autocomplete: "off" });
  const content = h("pre", {});
  const details = h("details", {}, h("summary", {}, "送る内容を確認する"), content);
  details.addEventListener("toggle", async () => {
    if (!details.open || content.textContent) return;
    const { buildContent } = await import("./ai.mjs");
    content.textContent = buildContent(cur()).join("\n\n").slice(0, 20000) + "\n…";
  });
  const go = h("button", { class: "btn primary small" }, "AIで二重チェックする");
  go.addEventListener("click", async () => {
    const key = keyInput.value.trim();
    if (!key) { keyInput.focus(); return; }
    state.ai = { busy: true, variant: state.variant };
    renderAi();
    try {
      const { review } = await import("./ai.mjs");
      const result = await review(cur(), key);
      state.ai = { result, variant: state.variant };
    } catch (e) {
      state.ai = { error: e.message ?? String(e), variant: state.variant };
    }
    renderAi();
  });
  const intro = h("div", { class: "ai-box" },
    h("p", { style: "margin-top:0" }, h("b", {}, "任意の追加機能です。"), "押したときだけ、", h("b", {}, "図面の文字データ（文字・座標）と抽出・検算の結果"), "を Claude API（Anthropic）に送り、",
      "検算の指摘ごとに「図面の誤記」か「読み取りの誤り」かを判定し、拾い漏れの疑いを探します。図面の線や画像は送りません。数量の計算は AI にさせません。"),
    h("p", { class: "note" }, "API キーはこの操作にだけ使い、保存しません。発注前の図面には使わないでください（市の許可がある場合のみ）。"),
    keyInput, h("div", { class: "dl" }, go, hasChange() ? h("span", { class: "note" }, `対象：${state.variant}図面`) : null), details);
  const parts = [intro];
  if (ai?.busy) parts.push(h("p", { class: "note" }, "AI が確認しています（30秒〜2分ほど）…"));
  if (ai?.error) parts.push(h("div", { class: "err-msg" }, ai.error));
  if (ai?.result) {
    const r = ai.result, set = state.sets[ai.variant];
    parts.push(h("h3", {}, `判定：${r.overall}`), h("p", {}, r.summary));
    if (r.check_assessment?.length) {
      parts.push(h("h3", {}, "検算の指摘ごとの判断"));
      for (const a of r.check_assessment) {
        const c = set.checks.find((x) => x.check === a.check && x.target === a.target);
        const item = h("div", { class: `item ${c?.level ?? "warn"}` },
          h("div", {}, h("span", { class: `judge ${JUDGE_CLASS[a.judgement] ?? ""}` }, a.judgement), "　", h("span", { class: "t" }, `${a.target}：${CHECK_TITLE[a.check] ?? a.check}`)),
          h("div", { class: "m" }, a.reason, a.suggested_value ? h("div", {}, h("b", {}, "正しい値の候補："), a.suggested_value) : null));
        if (c) item.addEventListener("click", () => point(ai.variant, c.sheet ?? "縦断図", c.evidence, "error"));
        parts.push(item);
      }
    }
    parts.push(h("h3", {}, "AI が見つけた点"));
    if (!r.findings?.length) parts.push(h("p", { class: "note" }, "追加の指摘はありません。"));
    for (const f of r.findings ?? []) parts.push(h("div", { class: `item ${f.severity === "error" ? "error" : "warn"}` },
      h("div", {}, h("span", { class: "lvl" }, f.category), h("span", { class: "t" }, f.target)), h("div", { class: "m" }, f.description), h("div", { class: "note" }, "根拠：", f.evidence)));
    parts.push(h("p", { class: "note" }, `モデル ${r._meta.model}・入力 ${r._meta.input_tokens.toLocaleString()} トークン・出力 ${r._meta.output_tokens.toLocaleString()} トークン`));
  }
  s.replaceChildren(...parts);
}

// ---------------------------------------------------------------- 共通

function download(data, name, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  h("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fail(e) {
  console.error(e);
  $$(".err-msg.top").forEach((x) => x.remove());
  const msg = h("div", { class: "err-msg top" }, e.message ?? String(e));
  if (state) $("#work").prepend(msg); else $("#start").before(msg);
}

function selectTab(name) {
  for (const x of $$("#stabs [data-s]")) x.classList.toggle("on", x.dataset.s === name);
  for (const n of ["check", "pipe", "mh", "calc", "diff", "ai"]) $(`#s-${n}`).hidden = n !== name;
}

$("#file").addEventListener("change", (ev) => openBase([...ev.target.files]).catch(fail));
$("#file2").addEventListener("change", (ev) => openChange([...ev.target.files]).catch(fail).finally(() => (ev.target.value = "")));
for (const b of $$("[data-sample]")) b.addEventListener("click", () => openSample(b.dataset.sample).catch(fail));
const drop = $("#drop");
drop.addEventListener("dragover", (ev) => { ev.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (ev) => { ev.preventDefault(); drop.classList.remove("over"); openBase([...ev.dataTransfer.files]).catch(fail); });
$("#again").addEventListener("click", () => {
  $("#work").hidden = true; $("#start").hidden = false; $("#file").value = ""; $("#dir").value = ""; state = null;
  $("#summary").replaceChildren(h("span", { class: "ready" }, "準備完了"));
  updateChrome();
});
$("#dir").addEventListener("change", (ev) => openBase([...ev.target.files]).catch(fail));
$("#fit").addEventListener("click", () => views.get(`${state.variant}/${state.drawing}`)?.view?.fit());
for (const b of $$("#vtabs [data-v]")) b.addEventListener("click", () => { showDrawing(state.drawing, b.dataset.v); renderSummary(); renderPipe(); renderMh(); });
for (const b of $$("#stabs [data-s]")) b.addEventListener("click", () => selectTab(b.dataset.s));
// ---------------------------------------------------------------- メニュー・ツールバー

/** 図面を開いているかどうかで、タイトルとボタンの状態を切り替える */
function updateChrome() {
  const open = !!state;
  for (const el of $$(".needs-work")) {
    if (el.tagName === "BUTTON") el.disabled = !open; else el.classList.toggle("disabled", !open);
  }
  const names = open ? Object.values(state.sets).flatMap((s) => [s.files?.profile?.name, s.files?.plan?.name, ...(s.sheets ?? []).map((x) => x.name)]).filter(Boolean) : [];
  const uniq = [...new Set(names)];
  $("#doc-title").textContent = open
    ? `— ${uniq[0] ?? ""}${uniq.length > 1 ? ` ほか ${uniq.length - 1} 件` : ""}${state.sets["変更"] ? "（当初・変更）" : ""}`
    : "— Jw_cad 図面から数量計算書へ";
}

const ACTIONS = {
  "open-file": () => $("#file").click(),
  "open-dir": () => $("#dir").click(),
  "add-change": () => state && $("#file2").click(),
  close: () => state && $("#again").click(),
  fit: () => state && $("#fit").click(),
  about: () => $("#about").showModal(),
};
function act(name) {
  if (name.startsWith("tab:")) { if (state) selectTab(name.slice(4)); return; }
  ACTIONS[name]?.();
}

// メニューバー: 押すと開き、開いている間は隣へマウスを動かすだけで切り替わる
const menus = $$("#menubar .menu");
const closeMenus = () => { for (const m of menus) m.classList.toggle("open", false); };
for (const b of $$("[data-act]")) b.addEventListener("click", () => { closeMenus(); act(b.dataset.act); });
for (const m of menus) {
  m.firstElementChild.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const was = m.classList.contains("open");
    closeMenus();
    m.classList.toggle("open", !was);
  });
  m.addEventListener("mouseenter", () => { if (menus.some((x) => x.classList.contains("open"))) { closeMenus(); m.classList.toggle("open", true); } });
}
document.addEventListener("click", (ev) => { if (!ev.target.closest("#menubar")) closeMenus(); });
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closeMenus();
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "o") { ev.preventDefault(); act("open-file"); }
});
updateChrome();

loadOxi();   // 図面を選んでいる間に計算エンジンを読み込んでおく
