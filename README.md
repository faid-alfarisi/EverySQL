# EverySQL

A small, cross-platform SQL client in the spirit of Navicat, but without all the extras.
It is built with **Rust + Tauri 2** (native backend, system webview) and a **React + TypeScript** UI.

Supported databases: **MySQL, MariaDB, PostgreSQL, Microsoft SQL Server, Oracle, SQLite**.

[![Latest release](https://img.shields.io/github/v/release/faid-alfarisi/EverySQL?label=download&sort=date)](https://github.com/faid-alfarisi/EverySQL/releases/latest)

## Download

Get the latest build from **[Releases](https://github.com/faid-alfarisi/EverySQL/releases/latest)**:

| | File |
|---|---|
| Windows | `EverySQL_<version>_x64-portable.exe` (no install, just run it), or the `-setup.exe` / `.msi` installer |
| macOS | `EverySQL_<version>_aarch64.dmg` (Apple Silicon) or `EverySQL_<version>_x64.dmg` (Intel) |
| Linux | `.AppImage`, `.deb` or `.rpm` |

Every change is released as the next patch version (1.0.0, 1.0.1, 1.0.2, ...); see [CHANGELOG.md](CHANGELOG.md) for what changed in each. *Help › Check for Updates* in the app tells you when a newer one is out and downloads the right file for your copy (portable, setup or MSI). The builds are not code-signed: on Windows choose *More info → Run anyway* in SmartScreen, and on macOS right-click the app and choose *Open* the first time.

## Features

- Saved connections, grouped in **folders**. Nest folders with `/` (e.g. `Clients/Acme`). Drag connections and folders to move them, or right-click → *Move to folder…*.
- **Portable**: connections, folders and settings live in one JSON file named after the executable (`EverySQL.exe` → `EverySQL.json`), next to it (see below).
- **SSH tunnel** (password or private key) and **HTTP tunnel** for MySQL, MariaDB and PostgreSQL. The HTTP tunnel works with the `ntunnel_mysql.php` / `ntunnel_pgsql.php` scripts Navicat uses, so servers already set up for Navicat work as they are.
- **Logins**: MySQL `caching_sha2_password`, `mysql_native_password`, `sha256_password`, plain-text (LDAP/PAM, only over SSL or SSH) and pre-4.1 passwords; MariaDB `ed25519`, `parsec` and PAM; PostgreSQL password, MD5 and SCRAM-SHA-256; SQL Server logins, your Windows login (empty user) or another Windows account (`DOMAIN\user`).
- **SSL client certificates** (PEM) for MySQL, MariaDB and PostgreSQL, for servers that require one (`REQUIRE X509`, `clientcert`).
- Menu bar, **Settings** (theme Auto/Light/Dark, page size, font size, ...), and **export / import** of connections.
- Object tree: connection → database (Oracle: schema) → schema (PostgreSQL/SQL Server) → Tables, Views and Functions (stored functions and procedures; double-click one to see its definition), with a filter box. Double-click to connect or open; icons are gray until connected or opened.
- Query editor (CodeMirror) with per-dialect syntax highlighting and table-name autocompletion.
  - `Ctrl+Enter` / `F5` runs the selection, or the whole editor if nothing is selected, one statement at a time.
  - `Ctrl+Shift+Enter` sends the text as a single statement, for procedure bodies or `DELIMITER`-style blocks.
  - The statement splitter understands quotes, comments, PostgreSQL `$$` bodies, SQL Server `GO` and Oracle PL/SQL blocks ended by a `/` line.
  - Open and save `.sql` files.
- Results grid: virtualized (handles thousands of rows), resizable columns, keyboard navigation, copy cell/row/CSV, export to CSV, multiple result sets plus a Messages tab.
- Table tab:
  - **Data**: paging, plus **Filter & Sort**. Its *Builder* mode has conditions (=, ≠, <, >, contains, begins with, in list, between, is NULL, …) matched with AND/OR, and multi-column sort. *Text* mode takes raw `WHERE` and `ORDER BY`. You can also click a header to sort, or right-click a cell → *Filter: equals this value*.
  - **Editing**: when the table has a primary key, click a cell to edit it, or add and delete rows. Edits stay pending (pink) until you leave the row or press Ctrl+S. Drag or Shift+arrows select a block of cells to copy; copied rows paste below the last row as new rows. *Set to NULL / empty string / DEFAULT* on right-click.
  - **Structure**: columns, types, nullability, defaults and keys.
  - **DDL**: the table's `CREATE` statement.
- **Execute SQL file**: right-click a connection or database. Runs a `.sql` file statement by statement, with progress and an error list. It understands MySQL `DELIMITER`, SQL Server `GO` and Oracle `/`.
- **Dump SQL file**: right-click a table, schema or database. Writes structure and/or data, optionally with `DROP` statements first. The dump can be loaded back with *Execute SQL file*.
- **Copy table to…**: right-click a table. Copies to another database, on the same or another connection, with or without rows.
  - When source and target are on the same server, the rows are copied by the server itself.
  - Between different database types, column types are converted.
- Light and dark theme: follow the OS (Auto), or pick one in Tools › Settings.

## Portable mode

Connections, folders and settings are stored in one file named after the program, in the same folder as the program:

| | |
|---|---|
| Windows | `EverySQL.json` next to `EverySQL.exe` |
| macOS | `EverySQL.json` next to `EverySQL.app` |
| Linux | `<name>.json` next to the `.AppImage` |

Copy the folder to another computer or a USB stick and the connections come along.
Copies of the program under other names in the same folder (`EverySQL Work.exe`, `EverySQL Home.exe`) each keep their own file and settings.
An `everysql-connections.json` from before 1.0 is copied to the new name on first start.

Passwords (database, SSH and HTTP) are **encrypted** in that file with AES-256-GCM. The key is built into EverySQL so the file still works on another computer, which means anyone with EverySQL can use it: keep the folder private.

If the program's folder isn't writable (e.g. installed under `Program Files`), EverySQL falls back to the per-user config folder.
In that case passwords go to the OS keychain.
The top-right corner of the window shows which file is in use.

For a portable Windows build, run `build.bat portable` and take `release\EverySQL.exe`. It's a single file and only needs WebView2, which ships with Windows 10/11.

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

## Build

```powershell
.\build.bat            # Windows: EverySQL.exe + MSI and setup.exe installers
.\build.bat portable   # Windows: EverySQL.exe only
```

```sh
./build.sh             # Linux: AppImage, .deb, .rpm; macOS: .app, .dmg
./build.sh portable    # the bare executable only
```

Everything ends up in `release/` (not committed).

Every push to `main` also builds Windows, macOS (Apple Silicon and Intel) and Linux on GitHub Actions and publishes them as a release (`.github/workflows/release.yml`), each push as the next patch version. The version in `tauri.conf.json` sets major.minor: change it to `1.1.0` and the next push is released as v1.1.0, then v1.1.1, and so on. It can be started by hand from the Actions tab too, for a chosen commit and version. The builds are not code-signed, so Windows SmartScreen and macOS Gatekeeper warn on first start.
Tauri does not cross-compile desktop bundles, so build each platform on that platform (or in CI, e.g. with `tauri-apps/tauri-action` on GitHub Actions).

## Tests

```powershell
cd src-tauri
cargo test
```

`cargo test -- --ignored` also runs the SSH tunnel test (needs `ssh-keygen`) and, with `EVERYSQL_TEST_TUNNEL` set to a URL folder serving the tunnel scripts, the HTTP tunnel test.

## Layout

```
src/                     React UI
  App.tsx                window layout, tabs
  dialect.ts             per-database SQL: quoting, metadata queries, paging, UPDATE/INSERT/DELETE
  api.ts                 calls into the Rust backend
  components/            Sidebar, QueryTab, TableTab, DataGrid, ResultsPanel, ConnectionDialog
src-tauri/src/
  lib.rs                 Tauri commands and the session cache
  config.rs              saved connections, settings, export/import
  secret.rs              password encryption
  split.rs               SQL statement splitter
  db/                    one module per driver: mysql_async, tokio-postgres, rusqlite,
                         tiberius (SQL Server), oracle (ODPI-C); ssh.rs and http.rs tunnels
```

The backend runs SQL and returns rows as text. All dialect-specific SQL lives in `src/dialect.ts`.

## Notes and limits

- With "Use SSL/TLS" turned on, connections are encrypted but the server certificate is **not verified** (same as `sslmode=require`).
- SSH tunnel: the server's host key is not checked against a known list (Navicat doesn't either).
- HTTP tunnel: every request is a new database connection on the web server, so session state (variables, an open transaction) only lasts within one run.
- SQL Server: leave the user name empty to use Windows authentication (Windows only).
- Statements in a query tab run in autocommit mode. `BEGIN`/`COMMIT` work within one tab's session.
- Running queries can't be cancelled yet.
- Dumps:
  - For MySQL/MariaDB and SQLite, the database's own `CREATE TABLE` is used.
  - For PostgreSQL, the structure is generated, and indexes, constraints and foreign keys are added.
  - For SQL Server and Oracle, the structure is generated from column metadata (columns, defaults, identity, primary key); other indexes and foreign keys are not included.
