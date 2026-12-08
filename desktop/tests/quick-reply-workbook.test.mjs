import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";
import { quickReplyWorkbookPreview, readQuickReplyWorkbook } from "../src/lib/quickReplyWorkbook.ts";

test("Excel treats standalone @@@ rows as folders and resets the folder on each sheet", async () => {
  const workbook = XLSX.utils.book_new();
  const data = [[undefined, "@@@日常用语"], ["阿门", "Amen"], [undefined, "@@@表情包"], ["你好", "Bonjour\n👋"], ["带前缀的译文", "@@@Exemple"]];
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), "Replies");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["默认分类", "Autre"]]), "Unmarked");
  const file = new File([XLSX.write(workbook, { type: "buffer", bookType: "xlsx" })], "replies.xlsx");
  const sheets = await readQuickReplyWorkbook(file);
  assert.deepEqual(quickReplyWorkbookPreview(sheets), { rows: [
    { title: "阿门", body: "阿门", category: "日常用语", translation: "Amen" },
    { title: "你好", body: "你好", category: "表情包", translation: "Bonjour\n👋" },
    { title: "带前缀的译文", body: "带前缀的译文", category: "表情包", translation: "@@@Exemple" },
    { title: "默认分类", body: "默认分类", category: "Unmarked", translation: "Autre" },
  ], invalidRows: [] });
  sheets[0].translationColumn = null;
  assert.deepEqual(quickReplyWorkbookPreview(sheets).invalidRows, []);
});

test("Excel imports every row past the old 1000-reply limit", async () => {
  const workbook = XLSX.utils.book_new();
  const data = Array.from({ length: 1200 }, (_, i) => [`Original ${i}`, `Translation ${i}`]);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Original", "Translation"], ...data]), "Replies");
  const bytes = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  const [sheet] = await readQuickReplyWorkbook(new File([bytes], "replies.xlsx"));
  assert.deepEqual(sheet.rows, data);
});

test("Excel keeps sparse wide columns and reads past the fiftieth sheet", async () => {
  const workbook = XLSX.utils.book_new();
  for (let i = 0; i < 50; i++) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Original"], ["Text"]]), `Tab ${i}`);
  const wide = { "!ref": "A1:AB12001", A1: { t:"s", v:"Title" }, AA1: { t:"s", v:"Original" }, AB1: { t:"s", v:"Translation" },
    A12001: { t:"s", v:"Long title ".repeat(12) }, AA12001: { t:"s", v:"Original at far row" }, AB12001: { t:"s", v:"Translated" } };
  XLSX.utils.book_append_sheet(workbook, wide, "Wide");
  const sheets = await readQuickReplyWorkbook(new File([XLSX.write(workbook,{ type:"buffer",bookType:"xlsx" })],"wide.xlsx"));
  assert.equal(sheets.length, 51);
  assert.equal(sheets[50].rows.length, 1);
  assert.equal(sheets[50].sendColumn, 26);
  assert.equal(sheets[50].translationColumn, 27);
  assert.equal(sheets[50].rows[0][26], "Original at far row");
});

test("the workbook worker returns all 12,000 rows and preserves far columns across sheets", async () => {
  const count = 12000;
  const workbook = XLSX.utils.book_new();
  for (let i = 0; i < 51; i++) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Original"], [`Text ${i}`]]), `Tab ${i}`);
  const rows = [["Title", ...Array(25), "Original", "Translation"], ...Array.from({ length: count }, (_, i) => [`Title ${i}`, ...Array(25), `Body ${i}`, `Translation ${i}`])];
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Large");
  const file = new File([XLSX.write(workbook, { type: "buffer", bookType: "xlsx" })], "large.xlsx");
  const bundled = await build({ entryPoints: [fileURLToPath(new URL("../src/lib/quickReplyWorkbook.worker.ts", import.meta.url))], write: false, bundle: true, platform: "node", format: "cjs" });
  const worker = new Worker(`const { parentPort } = require('node:worker_threads'); globalThis.self = { postMessage: data => parentPort.postMessage(data) }; parentPort.on('message', data => self.onmessage({ data }));\n${bundled.outputFiles[0].text}`, { eval: true });
  try {
    const bytes = await file.arrayBuffer();
    const result = await new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.postMessage(bytes, [bytes]);
    });
    assert.equal(result.sheets?.length, 52, result.error);
    const large = result.sheets.at(-1);
    assert.equal(large.rows.length, count);
    assert.deepEqual([large.titleColumn, large.sendColumn, large.translationColumn], [0, 26, 27]);
    for (let i = 0; i < count; i++) assert.deepEqual([large.rows[i][0], large.rows[i][26], large.rows[i][27]], [`Title ${i}`, `Body ${i}`, `Translation ${i}`]);
  } finally { await worker.terminate(); }
});
