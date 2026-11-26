// Spreadsheet formula-injection escaping and CSV serialization (spec §15).

const FORMULA_TRIGGER = /^[=+\-@\t\r＝＋－＠]/;

/** Prefix user-entered text that a spreadsheet could interpret as a formula. */
export function escapeFormula(value) {
  if (typeof value !== 'string') return value;
  return FORMULA_TRIGGER.test(value) ? `'${value}` : value;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Serialize rows to RFC 4180 CSV with a UTF-8 BOM (so Excel detects accents).
 * columns: [{ key, header, text?: true }] — text columns are formula-escaped (user-entered content).
 */
export function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvCell(c.header)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => csvCell(c.text ? escapeFormula(row[c.key]) : row[c.key])).join(','));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}
