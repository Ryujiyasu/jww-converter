// HTML を PDF にする（ヘッドレス Chrome）。 node tools/html2pdf.mjs 入力.html 出力.pdf
import { chromium } from "playwright-core";
import path from "node:path";

const [src, dst] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", args: ["--no-sandbox"] });
const page = await browser.newPage();
await page.goto("file://" + path.resolve(src), { waitUntil: "networkidle" });
await page.pdf({ path: dst, preferCSSPageSize: true, printBackground: true });
await browser.close();
console.log("wrote", dst);
