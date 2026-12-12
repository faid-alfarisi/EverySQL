import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { QueryResult } from "../types";
import { DataGrid } from "./DataGrid";
import { api, errorText } from "../api";
import { toCsv } from "../csv";

export function ResultsPanel({ results, running }: { results: QueryResult[] | null; running: boolean }) {
  const grids = (results ?? []).filter((r) => r.columns.length > 0 && !r.error);
  const hasError = (results ?? []).some((r) => r.error);
  const [active, setActive] = useState<number>(-1); // -1 = messages

  useEffect(() => {
    setActive(grids.length && !hasError ? 0 : -1);
    // Pick a tab each time a new run finishes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results]);

  if (running) return <div className="results-placeholder"><span className="spinner" /> Running…</div>;
  if (!results) return <div className="results-placeholder">Run a query to see results here. <kbd>Ctrl</kbd>+<kbd>Enter</kbd></div>;

  const current = active >= 0 ? grids[active] : null;

  const exportCsv = async () => {
    if (!current) return;
    const path = await save({ defaultPath: "result.csv", filters: [{ name: "CSV", extensions: ["csv"] }] });
    if (!path) return;
    try {
      await api.writeTextFile(path, toCsv(current.columns, current.rows));
    } catch (e) {
      alert(errorText(e));
    }
  };

  return (
    <div className="results">
      <div className="results-tabs">
        {grids.map((_, i) => (
          <button key={i} className={"rtab" + (active === i ? " active" : "")} onClick={() => setActive(i)}>
            Result {grids.length > 1 ? i + 1 : ""}
          </button>
        ))}
        <button className={"rtab" + (active === -1 ? " active" : "") + (hasError ? " has-error" : "")} onClick={() => setActive(-1)}>
          Messages
        </button>
        <div className="spacer" />
        {current && (
          <>
            <span className="muted small">
              {current.rows.length.toLocaleString()} row{current.rows.length === 1 ? "" : "s"}
              {current.truncated && " (limit reached)"} · {current.elapsedMs} ms
            </span>
            <button className="btn small" onClick={exportCsv}>Export CSV</button>
          </>
        )}
      </div>
      <div className="results-body">
        {current ? (
          <DataGrid columns={current.columns} rows={current.rows} />
        ) : (
          <div className="messages">
            {results.map((r, i) => (
              <div key={i} className={"message" + (r.error ? " error" : "")}>
                <pre className="message-sql">{r.sql.length > 500 ? r.sql.slice(0, 500) + "…" : r.sql}</pre>
                <div>
                  {r.error ? (
                    <pre className="message-error">{r.error}</pre>
                  ) : r.columns.length ? (
                    <span>{r.rows.length.toLocaleString()} row(s) returned{r.truncated ? " (limit reached)" : ""}</span>
                  ) : r.rowsAffected !== null ? (
                    <span>{r.rowsAffected.toLocaleString()} row(s) affected</span>
                  ) : (
                    <span>OK</span>
                  )}
                  <span className="muted"> · {r.elapsedMs} ms</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
