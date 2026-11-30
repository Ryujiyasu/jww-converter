// 図面（ezjww の DXF 形式の読み取り結果）を SVG で描く。拡大・移動と、根拠になった文字の強調表示。
const SVGNS = "http://www.w3.org/2000/svg";
const el = (name, attrs = {}) => {
  const e = document.createElementNS(SVGNS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};
// DXF の色番号（ACI）→ 表示の色。白い背景で読める程度に、緑・青・灰だけ色を付ける
const colorClass = (c) => (c === 3 ? "pen3" : c === 5 || c === 4 ? "pen5" : c === 8 || c === 9 || (c >= 250 && c <= 255) ? "pen2" : "pen1");
const key = (x, y) => `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;

export class DrawingView {
  constructor(host) {
    this.host = host;
    this.svg = el("svg", { class: "drawing" });
    this.content = el("g");
    this.marks = el("g", { class: "marks" });
    this.svg.append(this.content, this.marks);
    host.append(this.svg);
    this.texts = new Map();
    this.view = null;
    this.#bindPanZoom();
    new ResizeObserver(() => this.view && this.#apply()).observe(host);
  }

  /** doc: ezjww の readDxfDocument（ブロック展開あり）の結果。線は色ごとに1本の path にまとめて描く（1枚に十数万本ある図面のため）。 */
  load(doc) {
    this.content.replaceChildren();
    this.marks.replaceChildren();
    this.texts.clear();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x, y) => { if (x < minX) minX = x; if (x > maxX) maxX = x; if (-y < minY) minY = -y; if (-y > maxY) maxY = -y; };
    const paths = new Map();          // 色の class → path の d
    const add = (cls, d) => { const a = paths.get(cls); if (a) a.push(d); else paths.set(cls, [d]); };
    const n = (v) => Math.round(v * 100) / 100;
    const frag = document.createDocumentFragment();
    for (const e of doc.entities) {
      const cls = colorClass(e.color);
      if (e.type === "LINE") {
        add(cls, `M${n(e.x1)} ${n(-e.y1)}L${n(e.x2)} ${n(-e.y2)}`);
        grow(e.x1, e.y1); grow(e.x2, e.y2);
      } else if (e.type === "CIRCLE") {
        const r = e.radius, cx = e.center_x, cy = -e.center_y;
        add(cls, `M${n(cx - r)} ${n(cy)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0`);
        grow(e.center_x - r, e.center_y - r); grow(e.center_x + r, e.center_y + r);
      } else if (e.type === "ARC") {
        const r = e.radius, a0 = (e.start_angle * Math.PI) / 180;
        let sweep = e.end_angle - e.start_angle; if (sweep <= 0) sweep += 360;
        const a1 = a0 + (sweep * Math.PI) / 180;
        const p = (a) => [n(e.center_x + r * Math.cos(a)), n(-(e.center_y + r * Math.sin(a)))];
        const [x0, y0] = p(a0), [x1, y1] = p(a1);
        add(cls, `M${x0} ${y0}A${n(r)} ${n(r)} 0 ${sweep > 180 ? 1 : 0} 0 ${x1} ${y1}`);
        grow(e.center_x - r, e.center_y - r); grow(e.center_x + r, e.center_y + r);
      } else if (e.type === "SOLID") {
        add(cls, `M${n(e.x1)} ${n(-e.y1)}L${n(e.x2)} ${n(-e.y2)}L${n(e.x4 ?? e.x3)} ${n(-(e.y4 ?? e.y3))}L${n(e.x3)} ${n(-e.y3)}Z`);
      } else if (e.type === "TEXT") {
        const len = Math.hypot(e.end_x - e.x, e.end_y - e.y);
        const h = e.height || 2.5, rot = e.rotation ?? 0;
        const g = el("g", { transform: `translate(${e.x},${-e.y}) rotate(${-rot})` });
        const t = el("text", { x: 0, y: 0, "font-size": h });
        if (len > 0) { t.setAttribute("textLength", len); t.setAttribute("lengthAdjust", "spacingAndGlyphs"); }
        t.textContent = e.content;
        g.append(t);
        frag.append(g);
        this.texts.set(key(e.x, e.y), { e: { x: e.x, y: e.y, rot }, len: len || h * e.content.length * 0.6, h });
        grow(e.x, e.y); grow(e.end_x, e.end_y);
      }
    }
    for (const [cls, ds] of paths) this.content.append(el("path", { d: ds.join(""), class: cls }));
    this.content.append(frag);
    this.bounds = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    this.fit();
  }

  fit() {
    const b = this.bounds, pad = 6;
    this.view = { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
    this.#apply();
  }

  #apply() {
    const { clientWidth: W, clientHeight: H } = this.host;
    if (!W || !H) return;
    const v = this.view, s = Math.min(W / v.w, H / v.h);
    const w = W / s, h = H / s;
    this.svg.setAttribute("viewBox", `${v.x + (v.w - w) / 2} ${v.y + (v.h - h) / 2} ${w} ${h}`);
    this.scale = s;
  }

  /** 根拠の文字を赤枠で囲み、そこへ寄る。evidences: [{x, y, text}]。tone: "error" | "warn" | "info" */
  highlight(evidences, tone = "error", { zoom = true } = {}) {
    this.marks.replaceChildren();
    const boxes = [];
    for (const ev of [evidences ?? []].flat(4).filter(Boolean)) {
      const hit = this.texts.get(key(ev.x, ev.y));
      if (!hit) continue;
      const { e, len, h } = hit, m = 0.9;
      const g = el("g", { transform: `translate(${e.x},${-e.y}) rotate(${-e.rot})` });
      g.append(el("rect", { x: -m, y: -h - m, width: len + 2 * m, height: h + 2 * m, rx: 0.8, class: `mark ${tone}` }));
      this.marks.append(g);
      const a = (-e.rot * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
      for (const [px, py] of [[0, 0], [len, 0], [0, -h], [len, -h]]) boxes.push([e.x + px * cs - py * sn, -e.y + px * sn + py * cs]);
    }
    if (zoom && boxes.length) {
      const xs = boxes.map((p) => p[0]), ys = boxes.map((p) => p[1]);
      const w = Math.max(...xs) - Math.min(...xs), hh = Math.max(...ys) - Math.min(...ys);
      const pad = Math.max(25, w * 0.6, hh * 0.6);
      this.view = { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: w + 2 * pad, h: hh + 2 * pad };
      this.#apply();
    }
    return boxes.length;
  }

  clear() { this.marks.replaceChildren(); }

  #bindPanZoom() {
    let drag = null;
    this.svg.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      if (!this.view) return;
      const r = this.svg.getBoundingClientRect(), vb = this.svg.viewBox.baseVal;
      const px = vb.x + ((ev.clientX - r.left) / r.width) * vb.width, py = vb.y + ((ev.clientY - r.top) / r.height) * vb.height;
      const k = Math.exp(ev.deltaY * 0.0015);
      const v = this.view;
      this.view = { x: px - (px - v.x) * k, y: py - (py - v.y) * k, w: v.w * k, h: v.h * k };
      this.#apply();
    }, { passive: false });
    this.svg.addEventListener("pointerdown", (ev) => { drag = { x: ev.clientX, y: ev.clientY, v: { ...this.view } }; this.svg.setPointerCapture(ev.pointerId); });
    this.svg.addEventListener("pointermove", (ev) => {
      if (!drag) return;
      const r = this.svg.getBoundingClientRect(), vb = this.svg.viewBox.baseVal;
      const dx = ((ev.clientX - drag.x) / r.width) * vb.width, dy = ((ev.clientY - drag.y) / r.height) * vb.height;
      this.view = { ...drag.v, x: drag.v.x - dx, y: drag.v.y - dy };
      this.#apply();
    });
    this.svg.addEventListener("pointerup", () => (drag = null));
  }
}
