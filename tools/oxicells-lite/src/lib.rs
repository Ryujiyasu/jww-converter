//! Oxi（https://github.com/Ryujiyasu/oxi）の表計算部分だけを WebAssembly にしたもの。
//! 関数の中身は oxidocs-wasm の同名関数と同じ（文書・スライド・PDF・フォントの部分を含めないため小さい）。
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

/// .xlsx を読み、ブックの中間表現を返す。
#[wasm_bindgen]
pub fn parse_spreadsheet(data: &[u8]) -> Result<JsValue, JsError> {
    let workbook = oxicells_core::parse_xlsx(data).map_err(|e| JsError::new(&e.to_string()))?;
    serde_wasm_bindgen::to_value(&workbook).map_err(|e| JsError::new(&e.to_string()))
}

#[derive(Deserialize)]
struct JsCellEdit {
    sheet_index: usize,
    row: u32,
    col: u32,
    new_value: String,
    #[serde(default)]
    value_type: Option<String>,
}

/// セルの値を書き換えた .xlsx を返す。行は1始まり、列は0始まり。
#[wasm_bindgen]
pub fn edit_xlsx(data: &[u8], edits: JsValue) -> Result<Vec<u8>, JsError> {
    use oxicells_core::editor::CellEditValue;
    let js_edits: Vec<JsCellEdit> = serde_wasm_bindgen::from_value(edits).map_err(|e| JsError::new(&e.to_string()))?;
    let mut editor = oxicells_core::XlsxEditor::new(data).map_err(|e| JsError::new(&e.to_string()))?;
    for edit in js_edits {
        let value = match edit.value_type.as_deref() {
            None | Some("string") => CellEditValue::String(edit.new_value),
            Some("number") => CellEditValue::Number(edit.new_value.parse().map_err(|_| JsError::new("invalid numeric spreadsheet edit"))?),
            Some("boolean") => match edit.new_value.to_ascii_lowercase().as_str() {
                "true" | "1" => CellEditValue::Boolean(true),
                "false" | "0" => CellEditValue::Boolean(false),
                _ => return Err(JsError::new("invalid boolean spreadsheet edit")),
            },
            Some("formula") => CellEditValue::Formula(edit.new_value),
            Some("empty") => CellEditValue::Empty,
            Some(other) => return Err(JsError::new(&format!("unsupported spreadsheet edit type: {other}"))),
        };
        editor.set_cell_value(edit.sheet_index, edit.row, edit.col, value);
    }
    editor.save().map_err(|e| JsError::new(&e.to_string()))
}

/// ブック全体の数式を再計算して返す。now はTODAY()などに使う時刻（ミリ秒）。
#[wasm_bindgen]
pub fn recalculate_spreadsheet(workbook: JsValue, now: Option<f64>) -> Result<JsValue, JsError> {
    let mut workbook: oxicells_core::ir::Workbook = serde_wasm_bindgen::from_value(workbook).map_err(|e| JsError::new(&e.to_string()))?;
    match now {
        Some(moment) => oxicells_core::formula::evaluate_workbook_formulas_at(&mut workbook, moment),
        None => oxicells_core::formula::evaluate_workbook_formulas(&mut workbook),
    }
    serde_wasm_bindgen::to_value(&workbook).map_err(|e| JsError::new(&e.to_string()))
}

fn recalc_in_wasm(data: &[u8], now: Option<f64>) -> Result<(Vec<u8>, oxicells_core::ir::Workbook), JsError> {
    let mut editor = oxicells_core::XlsxEditor::new(data).map_err(|e| JsError::new(&e.to_string()))?;
    let mut workbook = editor.workbook().clone();
    match now {
        Some(moment) => oxicells_core::formula::evaluate_workbook_formulas_at(&mut workbook, moment),
        None => oxicells_core::formula::evaluate_workbook_formulas(&mut workbook),
    }
    editor.apply_workbook(&workbook).map_err(|e| JsError::new(&e.to_string()))?;
    let bytes = editor.save().map_err(|e| JsError::new(&e.to_string()))?;
    Ok((bytes, workbook))
}

/// 読み込み・再計算・保存を wasm の中で済ませ、計算済みの .xlsx を返す。
/// ブック全体を JS に渡さないので、数式の多いブックでも JS のガベージコレクションに時間を取られない。
#[wasm_bindgen]
pub fn recalc_xlsx(data: &[u8], now: Option<f64>) -> Result<Vec<u8>, JsError> {
    Ok(recalc_in_wasm(data, now)?.0)
}

#[derive(Serialize)]
struct RecalcResult<'a> {
    #[serde(with = "serde_bytes")]
    xlsx: Vec<u8>,
    /// 指定したシートだけの中間表現（名前の順。見つからない名前は飛ばす）
    sheets: Vec<&'a oxicells_core::ir::Sheet>,
}

/// recalc_xlsx と同じく wasm の中で再計算し、計算済みの .xlsx と、画面に出すシートの値だけを返す。
#[wasm_bindgen]
pub fn recalc_xlsx_with_values(data: &[u8], now: Option<f64>, sheet_names: Vec<String>) -> Result<JsValue, JsError> {
    let (xlsx, workbook) = recalc_in_wasm(data, now)?;
    let sheets = sheet_names.iter().filter_map(|n| workbook.sheets.iter().find(|s| &s.name == n)).collect();
    let out = RecalcResult { xlsx, sheets };
    // parse_spreadsheet と同じ形で返す
    serde_wasm_bindgen::to_value(&out).map_err(|e| JsError::new(&e.to_string()))
}

/// 中間表現（再計算後の値を含む）を元の .xlsx に書き戻す。
#[wasm_bindgen]
pub fn edit_xlsx_from_workbook(data: &[u8], workbook: JsValue) -> Result<Vec<u8>, JsError> {
    let workbook: oxicells_core::ir::Workbook = serde_wasm_bindgen::from_value(workbook).map_err(|e| JsError::new(&e.to_string()))?;
    let mut editor = oxicells_core::XlsxEditor::new(data).map_err(|e| JsError::new(&e.to_string()))?;
    editor.apply_workbook(&workbook).map_err(|e| JsError::new(&e.to_string()))?;
    editor.save().map_err(|e| JsError::new(&e.to_string()))
}
