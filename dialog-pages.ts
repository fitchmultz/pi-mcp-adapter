import { sanitizeTerminalDisplayText } from "./utils.ts";

const DIALOG_CHROME_ROWS = 10;

function dimension(actual: number, env: string | undefined, fallback: number): number {
  if (actual > 0) {
    return actual;
  }
  const configured = Number.parseInt(env ?? "", 10);
  return configured > 0 ? configured : fallback;
}

function wrapPlainText(text: string, columns: number): string[] {
  const segments = new Intl.Segmenter();
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let start = 0;
    let width = 0;
    for (const { index } of segments.segment(line)) {
      if (width === columns) {
        rows.push(line.slice(start, index));
        start = index;
        width = 0;
      }
      width++;
    }
    rows.push(line.slice(start));
  }
  return rows;
}

async function wrapRows(text: string, columns: number): Promise<string[]> {
  const tui = await import("@earendil-works/pi-tui").catch(() => undefined);
  return tui ? tui.wrapTextWithAnsi(text, columns) : wrapPlainText(text, columns);
}

export async function dialogPages(
  text: string,
): Promise<{ pages: string[]; rows: string[]; pageRows: number; wrapped: boolean }> {
  const columns = Math.max(1, dimension(process.stdout.columns, process.env.COLUMNS, 80) - 4);
  const pageRows = Math.max(
    1,
    dimension(process.stdout.rows, process.env.LINES, 24) - DIALOG_CHROME_ROWS,
  );
  const body = sanitizeTerminalDisplayText(text.replace(/\r\n?/g, "\n"));
  const rows = await wrapRows(body, columns);
  const pages: string[] = [];
  for (let start = 0; start < rows.length; start += pageRows) {
    pages.push(rows.slice(start, start + pageRows).join("\n"));
  }
  return { pages, rows, pageRows, wrapped: rows.length > body.split("\n").length };
}
