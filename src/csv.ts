const cell = (v: string | null) => {
  if (v === null) return "";
  return /[",\r\n]/.test(v) || /^\s|\s$/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
};

export function toCsv(columns: string[], rows: (string | null)[][]): string {
  const lines = [columns.map(cell).join(",")];
  for (const r of rows) lines.push(r.map(cell).join(","));
  return lines.join("\r\n") + "\r\n";
}
