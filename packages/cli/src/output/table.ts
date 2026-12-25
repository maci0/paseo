/**
 * Table renderer for CLI output.
 *
 * Renders structured data as aligned ASCII tables with optional color support.
 */

import chalk, { type ChalkInstance } from "chalk";
import type { AnyCommandResult, ColumnDef, OutputOptions, OutputSchema } from "./types.js";

// ANSI escape code regex for stripping colors when measuring width
const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

// Map color names to chalk methods
const COLOR_MAP: Record<string, ChalkInstance> = {
  red: chalk.red,
  green: chalk.green,
  blue: chalk.blue,
  yellow: chalk.yellow,
  cyan: chalk.cyan,
  magenta: chalk.magenta,
  white: chalk.white,
  gray: chalk.gray,
  grey: chalk.grey,
  dim: chalk.dim,
  bold: chalk.bold,
};

/** Strip ANSI escape codes from a string */
function stripAnsi(str: string): string {
  if (!str.includes("\x1b") && !str.includes("\x9b")) {
    return str;
  }
  return str.replace(ANSI_REGEX, "");
}

/** Get visible string length (excluding ANSI codes) */
function visibleLength(str: string): number {
  return stripAnsi(str).length;
}

/** Pad a cell to the specified width with alignment */
function padCell(cell: string, width: number, align: "left" | "right" | "center"): string {
  const visible = visibleLength(cell);
  const padding = Math.max(0, width - visible);

  switch (align) {
    case "right":
      return " ".repeat(padding) + cell;
    case "center": {
      const left = Math.floor(padding / 2);
      const right = padding - left;
      return " ".repeat(left) + cell + " ".repeat(right);
    }
    case "left":
    default:
      return cell + " ".repeat(padding);
  }
}

/** Apply a chalk color to a string */
function applyColor(str: string, colorName: string): string {
  const colorFn = COLOR_MAP[colorName];
  return colorFn ? colorFn(str) : str;
}

/** Extract value from item using field definition */
function getValue<T>(item: T, field: keyof T | ((item: T) => unknown)): unknown {
  return typeof field === "function" ? field(item) : item[field];
}

/** Render a single table row */
function renderRow<T>(
  item: T,
  columns: ColumnDef<T>[],
  widths: number[],
  options: OutputOptions,
  rawValues?: unknown[],
  strValues?: string[],
  rowOffset = 0,
): string {
  const colCount = columns.length;
  const parts: string[] = [];
  for (let colIndex = 0; colIndex < colCount; colIndex++) {
    const col = columns[colIndex];
    const value = rawValues ? rawValues[rowOffset + colIndex] : getValue(item, col.field);
    let cell = strValues ? strValues[rowOffset + colIndex] : String(value ?? "");
    const width = widths[colIndex];

    // Apply color if enabled
    if (col.color && !options.noColor) {
      const colorName = col.color(value, item);
      if (colorName) {
        cell = applyColor(cell, colorName);
      }
    }

    parts.push(padCell(cell, width ?? 0, col.align ?? "left"));
  }
  return parts.join("  ");
}

/** Render header row */
function renderHeader<T>(
  columns: ColumnDef<T>[],
  widths: number[],
  options: OutputOptions,
): string {
  const headerRow = columns
    .map((col, i) => padCell(col.header, widths[i] ?? 0, col.align ?? "left"))
    .join("  ");

  return options.noColor ? headerRow : chalk.bold(headerRow);
}

/** Render a list result as a table */
export function renderTable<T>(result: AnyCommandResult<T>, options: OutputOptions): string {
  const { schema } = result;
  const data = result.type === "list" ? result.data : [result.data];

  if (data.length === 0) {
    return "";
  }

  const columns = schema.columns;
  const colCount = columns.length;
  const rowCount = data.length;
  const includeHeaders = !options.noHeaders;

  const widths: number[] = [];
  const rawValues: unknown[] = [];
  const strValues: string[] = [];

  for (let c = 0; c < colCount; c++) {
    const col = columns[c];
    let maxWidth = includeHeaders ? col.header.length : 0;
    const field = col.field;
    for (let r = 0; r < rowCount; r++) {
      const idx = r * colCount + c;
      const value = getValue(data[r], field);
      const str = String(value ?? "");
      rawValues[idx] = value;
      strValues[idx] = str;
      const len = visibleLength(str);
      if (len > maxWidth) maxWidth = len;
    }
    if (col.width && col.width > maxWidth) {
      maxWidth = col.width;
    }
    widths.push(maxWidth);
  }

  const lines: string[] = [];

  // Add header row
  if (includeHeaders) {
    lines.push(renderHeader(columns, widths, options));
  }

  // Add data rows
  for (let r = 0; r < rowCount; r++) {
    lines.push(renderRow(data[r], columns, widths, options, rawValues, strValues, r * colCount));
  }

  return lines.join("\n");
}

/** Render just a table header (for streaming) */
export function renderTableHeader<T>(
  schema: OutputSchema<T>,
  options: OutputOptions,
  widths?: number[],
): string {
  const columns = schema.columns;
  const actualWidths = widths ?? columns.map((col) => col.width ?? col.header.length);
  return renderHeader(columns, actualWidths, options);
}

/** Render just a table row (for streaming) */
export function renderTableRow<T>(
  item: T,
  schema: OutputSchema<T>,
  options: OutputOptions,
  widths?: number[],
): string {
  const columns = schema.columns;
  const actualWidths = widths ?? columns.map((col) => col.width ?? col.header.length);
  return renderRow(item, columns, actualWidths, options);
}
