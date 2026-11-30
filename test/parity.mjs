// Python 版 POC（poc/run_takeoff.py・poc/run_project.py の出力）と、ブラウザ版の中核（js/core.mjs）の結果が一致するかを確かめる。
//
// 1. 検証用サンプル図面（poc/samples_synth）: 平面図・縦断図が別ファイルの1組
// 2. 工事一式（1枚に平面図・縦断図が載った図面の束）: 図面はこのリポジトリに含めない。手元にある場合だけ
//    HIROI_PROJECTS="図面フォルダ=Pythonの出力フォルダ;..." で指定して確かめる
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { readDxfDocument } from "ezjww";
import { runTakeoff, runProject, DXF_OPTIONS, PIPE_FILLED, MH_FILLED } from "../js/core.mjs";

const root = new URL("../../poc/", import.meta.url).pathname;
const load = (p) => readDxfDocument(readFileSync(p), DXF_OPTIONS);
const parseCsv = (s) => {
  const lines = s.replace(/^﻿/, "").trim().split(/\r?\n/);
  const head = lines[0].split(",");
  return lines.slice(1).map((l) => Object.fromEntries(l.split(",").map((v, i) => [head[i], v])));
};
const keys = (cs) => cs.map((x) => `${x.level}|${x.check}|${x.target}`).sort();
let fail = 0;

function compareSheets(label, jsSheet, outDir, extraCols = []) {
  let cells = 0;
  const diff = [];
  for (const [name, cols] of [["管きょ", PIPE_FILLED], ["人孔", MH_FILLED]]) {
    const py = parseCsv(readFileSync(path.join(outDir, `入力シート_${name}.csv`), "utf8"));
    if (py.length !== jsSheet[name].length) diff.push(`${name}: 行数 py=${py.length} js=${jsSheet[name].length}`);
    py.forEach((row, i) => [...extraCols, ...cols].forEach((col) => {
      cells++;
      const js = String(jsSheet[name][i]?.[col] ?? "");
      if (js !== row[col]) diff.push(`${name}[${i}].${col}: py=${row[col]} js=${js}`);
    }));
  }
  return { cells, diff };
}

function report(label, cells, diff, checkPairs) {
  const bad = checkPairs.filter(([, py, js]) => JSON.stringify(py) !== JSON.stringify(js));
  const n = checkPairs.reduce((a, [, , js]) => a + js.length, 0);
  console.log(`${label}: 入力シート ${cells - diff.length}/${cells} セル一致, 検算 ${bad.length ? "不一致" : "一致"}（${n}件）`);
  if (diff.length || bad.length) {
    fail++;
    diff.slice(0, 8).forEach((d) => console.log("  ", d));
    for (const [where, py, js] of bad.slice(0, 4)) {
      console.log(`   [${where}] py にだけある:`, py.filter((k) => !js.includes(k)));
      console.log(`   [${where}] js にだけある:`, js.filter((k) => !py.includes(k)));
    }
  }
}

for (const c of ["A", "B", "C", "D", "E", "T", "U"]) {
  const r = runTakeoff(load(`${root}samples_synth/工事${c}_02_縦断図.jww`), load(`${root}samples_synth/工事${c}_01_平面図.jww`));
  const out = `${root}out/工事${c}/`;
  const { cells, diff } = compareSheets(`工事${c}`, r.sheet, out);
  report(`工事${c}`, cells, diff, [["検算", keys(JSON.parse(readFileSync(`${out}検算結果.json`, "utf8"))), keys(r.checks)]]);
}

for (const pair of (process.env.HIROI_PROJECTS ?? "").split(";").filter(Boolean)) {
  const [folder, outDir] = pair.split("=");
  const docs = readdirSync(folder).filter((n) => /\.jww$/i.test(n))
    .map((n) => ({ name: n.replace(/\.jww$/i, ""), doc: load(path.join(folder, n)) }));
  const t0 = performance.now();
  const r = runProject(docs);
  const ms = Math.round(performance.now() - t0);
  const py = JSON.parse(readFileSync(path.join(outDir, "検算結果.json"), "utf8"));
  const { cells, diff } = compareSheets(folder, r.sheet, outDir, ["図面"]);
  const pairs = [["図面をまたいで", keys(py["図面をまたいで"]), keys(r.cross)]];
  for (const [name, cs] of Object.entries(py["図面ごと"])) pairs.push([name, keys(cs), keys(r.perSheet[name] ?? [])]);
  if (Object.keys(py["図面ごと"]).join() !== Object.keys(r.perSheet).join()) pairs.push(["図面の一覧", Object.keys(py["図面ごと"]), Object.keys(r.perSheet)]);
  report(`工事一式（図面 ${r.sheets.length} 枚, ${ms} ms）`, cells, diff, pairs);
}
process.exit(fail ? 1 : 0);
