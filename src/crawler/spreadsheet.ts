import * as XLSX from "xlsx";

const MAX_SHEETS = 20;
const MAX_ROWS_PER_SHEET = 1_000;
const MAX_COLUMNS_PER_SHEET = 100;
const MAX_SPREADSHEET_CHARS = 120_000;

function isSpreadsheetContentType(contentType: string): boolean {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    type === "application/vnd.openxmlformats-officedocument.spreadsheetml.template" ||
    type === "application/vnd.ms-excel" ||
    type === "application/vnd.ms-excel.sheet.macroenabled.12" ||
    type === "application/vnd.ms-excel.template.macroenabled.12" ||
    type === "application/vnd.ms-excel.sheet.binary.macroenabled.12"
  );
}

function isSpreadsheetExtension(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return /\.(?:xlsx|xlsm|xltx|xltm|xls|xlt|xlsb)$/.test(pathname);
  } catch {
    return /\.(?:xlsx|xlsm|xltx|xltm|xls|xlt|xlsb)(?:[?#]|$)/i.test(url);
  }
}

function isSpreadsheetBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  const ole =
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1;
  return zip || ole;
}

function formatCellValue(cell: XLSX.CellObject | undefined): string {
  if (!cell) return "";
  if (typeof cell.w === "string" && cell.w.trim()) {
    return cell.w.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  }
  const value = cell.v;
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function sheetToMarkdown(
  sheet: XLSX.WorkSheet
): { markdown: string; totalRows: number; totalColumns: number; truncated: boolean } {
  const reference = sheet["!ref"];
  if (!reference) return { markdown: "", totalRows: 0, totalColumns: 0, truncated: false };
  const range = XLSX.utils.decode_range(reference);
  const totalRows = range.e.r - range.s.r + 1;
  const totalColumns = range.e.c - range.s.c + 1;
  const endRow = Math.min(range.e.r, range.s.r + MAX_ROWS_PER_SHEET - 1);
  const endColumn = Math.min(
    range.e.c,
    range.s.c + MAX_COLUMNS_PER_SHEET - 1
  );
  const mergedValues = new Map<string, string>();
  for (const merge of sheet["!merges"] ?? []) {
    const topLeftValue = formatCellValue(
      sheet[XLSX.utils.encode_cell(merge.s)] as XLSX.CellObject | undefined
    );
    if (!topLeftValue) continue;
    const firstRow = Math.max(merge.s.r, range.s.r);
    const lastRow = Math.min(merge.e.r, endRow);
    const firstColumn = Math.max(merge.s.c, range.s.c);
    const lastColumn = Math.min(merge.e.c, endColumn);
    for (let row = firstRow; row <= lastRow; row += 1) {
      for (let column = firstColumn; column <= lastColumn; column += 1) {
        if (row === merge.s.r && column === merge.s.c) continue;
        mergedValues.set(XLSX.utils.encode_cell({ r: row, c: column }), topLeftValue);
      }
    }
  }
  const rows: string[][] = [];
  for (let row = range.s.r; row <= endRow; row += 1) {
    const cells: string[] = [];
    for (let column = range.s.c; column <= endColumn; column += 1) {
      const address = XLSX.utils.encode_cell({ r: row, c: column });
      cells.push(
        formatCellValue(sheet[address] as XLSX.CellObject | undefined) ||
          mergedValues.get(address) ||
          ""
      );
    }
    while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) {
    return {
      markdown: "",
      totalRows,
      totalColumns,
      truncated: totalRows > 0 || totalColumns > 0
    };
  }
  const width = Math.max(...rows.map((row) => row.length));
  const padded = rows.map((row) => [
    ...row,
    ...Array.from({ length: width - row.length }, () => "")
  ]);
  const lines = [
    `| ${padded[0]!.join(" | ")} |`,
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...padded.slice(1).map((row) => `| ${row.join(" | ")} |`)
  ];
  const truncated = endRow < range.e.r || endColumn < range.e.c;
  if (truncated) {
    lines.push(
      `\n[工作表共 ${totalRows} 行、${totalColumns} 列，已保留前 ${endRow - range.s.r + 1} 行、前 ${endColumn - range.s.c + 1} 列]`
    );
  }
  return {
    markdown: lines.join("\n"),
    totalRows,
    totalColumns,
    truncated
  };
}

export function extractSpreadsheetText(bytes: Uint8Array): string {
  const workbook = XLSX.read(bytes, {
    type: "array",
    cellDates: false,
    cellNF: true,
    cellText: true,
    cellHTML: false,
    cellStyles: false,
    cellFormula: false,
    bookVBA: false
  });
  const sections: string[] = [];
  let totalChars = 0;
  for (const sheetName of workbook.SheetNames.slice(0, MAX_SHEETS)) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const { markdown } = sheetToMarkdown(sheet);
    if (!markdown) continue;
    const section = `## 工作表：${sheetName.replace(/\r?\n/g, " ").trim() || "Sheet"}\n\n${markdown}`;
    const remaining = MAX_SPREADSHEET_CHARS - totalChars;
    if (remaining <= 0) break;
    if (section.length <= remaining) {
      sections.push(section);
      totalChars += section.length + 2;
    } else {
      const clipped = section.slice(0, Math.max(0, remaining - 40)).replace(/\n[^\n]*$/, "");
      sections.push(`${clipped}\n\n[表格内容过长，已截断]`);
      break;
    }
  }
  if (workbook.SheetNames.length > MAX_SHEETS) {
    sections.push(`[工作簿共 ${workbook.SheetNames.length} 个工作表，仅显示前 ${MAX_SHEETS} 个]`);
  }
  return sections.join("\n\n").trim();
}

export {
  isSpreadsheetBytes,
  isSpreadsheetContentType,
  isSpreadsheetExtension
};
