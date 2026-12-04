const top = /^[ \t]*[┌╭┏][─━┬┯┳ ]+[┐╮┓]\s*$/;
const divider = /^[ \t]*[├┣][─━┼╂╋┿ ]+[┤┫]\s*$/;
const bottom = /^[ \t]*[└╰┗][─━┴┷┻ ]+[┘╯┛]\s*$/;

export function terminalTables(text: string): string {
  if (!/[┌╭┏]/.test(text)) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^\s*([\x60]{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) fence = fence ? "" : marker;
    if (fence || !top.test(line)) {
      out.push(line);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !bottom.test(lines[end]) && /^(?:\s*[│┃├┣])/.test(lines[end]))
      end++;
    if (!bottom.test(lines[end] ?? "")) {
      out.push(line);
      continue;
    }
    const body = lines.slice(i + 1, end);
    const rows: string[][] = [];
    let cells: string[] = [];
    const flush = () => {
      if (cells.length) rows.push(cells);
      cells = [];
    };
    for (const row of body) {
      if (divider.test(row)) {
        flush();
        continue;
      }
      const chunks = row
        .trim()
        .replace(/^[│┃]|[│┃]$/g, "")
        .split(/[│┃]/)
        .map((s) => s.trim());
      chunks.forEach((s, j) => {
        cells[j] = [cells[j], s].filter(Boolean).join(" ");
      });
    }
    flush();
    if (rows.length > 1 && rows[0].length > 1 && rows.every((r) => r.length === rows[0].length)) {
      out.push("");
      for (const [j, r] of rows.entries()) {
        out.push("| " + r.map((v) => v.replace(/\|/g, "\\|")).join(" | ") + " |");
        if (!j) out.push("|" + r.map(() => "---").join("|") + "|");
      }
    } else {
      out.push("", ...lines.slice(i, end + 1).map((s) => "    " + s), "");
    }
    out.push("");
    i = end;
  }
  return out.join("\n");
}
