# EverySQL

A small, cross-platform SQL client in the spirit of Navicat, but without all the extras.
It is built with **Rust + Tauri 2** (native backend, system webview) and a **React + TypeScript** UI.

Supported databases: **MySQL, MariaDB, PostgreSQL, Microsoft SQL Server, Oracle, SQLite**.

## Features

- Saved connections. Passwords are stored in the OS keychain (Windows Credential Manager, macOS Keychain, Secret Service on Linux).
- Object tree: connection → database (Oracle: schema) → schema (PostgreSQL/SQL Server) → tables and views, with a filter box.
- Query editor (CodeMirror) with per-dialect syntax highlighting and table-name autocompletion.
  - `Ctrl+Enter` / `F5` runs the selection, or the whole editor if nothing is selected, one statement at a time.
  - `Ctrl+Shift+Enter` sends the text as a single statement, for procedure bodies or `DELIMITER`-style blocks.
  - The statement splitter understands quotes, comments, PostgreSQL `$$` bodies, SQL Server `GO` and Oracle PL/SQL blocks ended by a `/` line.
  - Open and save `.sql` files.
- Results grid: virtualized (handles thousands of rows), resizable columns, keyboard navigation, copy cell/row/CSV, export to CSV, multiple result sets plus a Messages tab.
- Table tab:
  - **Data**: paging, a `WHERE` filter, and sorting by clicking a header.
  - **Editing**: when the table has a primary key, double-click a cell to edit it, or add and delete rows.
  - **Structure**: columns, types, nullability, defaults and keys.
  - **DDL**: the table's `CREATE` statement.
- Light and dark theme follow the OS.

## Prerequisites

| | |
|---|---|
| Rust | stable, via [rustup](https://rustup.rs) |
| Node.js | 18+ |
| Windows | Visual Studio Build Tools with the "Desktop development with C++" workload, plus WebView2 (preinstalled on Windows 10/11) |
| macOS | Xcode Command Line Tools (`xcode-select --install`) |
| Linux (Debian/Ubuntu) | `sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev libayatana-appindicator3-dev librsvg2-dev` |

The full list is in [Tauri's prerequisites](https://tauri.app/start/prerequisites/).

**Oracle only:** the Oracle driver loads [Oracle Instant Client](https://www.oracle.com/database/technologies/instant-client.html) at runtime.
Install it (the "Basic" or "Basic Light" package) and put its folder on `PATH` (Windows), `DYLD_LIBRARY_PATH` (macOS) or `LD_LIBRARY_PATH` (Linux).
The other five databases need nothing extra.

## Develop

```powershell
npm install
npm run tauri dev
```

## Build installers

```powershell
npm run tauri build
```

Output goes to `src-tauri/target/release/bundle/`: `.msi`/`.exe` on Windows, `.dmg`/`.app` on macOS, `.deb`/`.rpm`/`.AppImage` on Linux.
Tauri does not cross-compile desktop bundles, so build each platform on that platform (or in CI, e.g. with `tauri-apps/tauri-action` on GitHub Actions).

## Tests

```powershell
cd src-tauri
cargo test
```

## Layout

```
src/                     React UI
  App.tsx                window layout, tabs
  dialect.ts             per-database SQL: quoting, metadata queries, paging, UPDATE/INSERT/DELETE
  api.ts                 calls into the Rust backend
  components/            Sidebar, QueryTab, TableTab, DataGrid, ResultsPanel, ConnectionDialog
src-tauri/src/
  lib.rs                 Tauri commands and the session cache
  config.rs              saved connections + keychain
  split.rs               SQL statement splitter
  db/                    one module per driver: mysql_async, tokio-postgres, rusqlite,
                         tiberius (SQL Server), oracle (ODPI-C)
```

The backend runs SQL and returns rows as text. All dialect-specific SQL lives in `src/dialect.ts`.

## Notes and limits

- With "Use SSL/TLS" turned on, connections are encrypted but the server certificate is **not verified** (same as `sslmode=require`).
- SQL Server: leave the user name empty to use Windows authentication (Windows only).
- Statements in a query tab run in autocommit mode. `BEGIN`/`COMMIT` work within one tab's session.
- Running queries can't be cancelled yet.
