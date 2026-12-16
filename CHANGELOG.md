# Changelog

Every push to `main` is released as the next version (1.1.9 is followed by 1.2.0). Add a section for
the next version (or under `## Unreleased`) with the change: the release takes
its notes from the section matching its version, else from `Unreleased`.

## 1.1.0 — 2026-12-16

- Portable copies: hovering over the label at the top right shows the program
  file you are running, and clicking it selects that file in its folder.

## 1.0.9 — 2026-12-16

- Only one EverySQL runs per data file: starting it again brings the open
  window forward, so two windows never show or save different versions of
  `EverySQL.json`. A portable copy in another folder has its own data and can
  still run at the same time.
- Portable copies show their folder name in the window title and at the top
  right; click it to see the data file in its folder. The installed version
  no longer says "Portable".

## 1.0.8 — 2026-12-15

- Dialogs with something to fill in no longer close when you click outside
  them; use Cancel or Close.
- Every dialog has a title bar with an X button.
- Connection dialog and Settings: X or Cancel ask before discarding anything
  you changed.

## 1.0.7 — 2026-12-15

- Fixed: maximizing the window could save the full-screen size as the normal
  size, so un-maximizing after a restart still filled the screen. Only the
  normal size and position are remembered now (plus whether it was
  maximized); a file saved that way gets the default size back.

## 1.0.6 — 2026-12-14

- Grid: an empty table shows one blank "(N/A)" row to type into, like
  Navicat.
- Grid: Enter or ↓ on the last row saves the new row, then adds the next
  blank one. Tab (or ← →) moves between its columns without saving.
- Grid: a new row nothing was typed into shows "(N/A)" (it won't be saved);
  once something is typed, its other cells show "(Default)".
- Tree: **Truncate table…** on a table's right-click menu deletes all rows
  and restarts auto-increment ids (PostgreSQL `RESTART IDENTITY`; SQLite
  also resets its sequence; Oracle keeps identity numbering).
- Design table (MySQL / MariaDB): **Auto increment** box next to the table
  name sets the next id.
- Design table: ↑/↓ move between fields; ↓ on the last field adds a new one,
  and leaving it (↑ or clicking another field) drops it again if nothing was
  filled in.
- Design table (MySQL / MariaDB): the Length column is now **Length / Values**
  and shows how to enter `enum` / `set` values (`'A','B','C'`).

## 1.0.5 — 2026-12-14

- The portable data file is always `EverySQL.json`, whatever the program
  file is called, so a new `EverySQL_<version>_x64-portable.exe` in the same
  folder keeps your connections without renaming anything. (Older versions
  named it after the exe: rename such a file to `EverySQL.json` once.)

## 1.0.4 — 2026-12-14

- Connecting gives up after 20 seconds with a clear "Connection timed out"
  error, instead of showing "Connecting…" forever when a server doesn't answer.
- **Cancel** button on the "Connecting…" row (and on a database's
  "Loading…" row) stops the attempt right away.
- A slow or unreachable server no longer holds up other connections: each
  connection opens on its own.
- Grid: clear the selection by unticking the row's checkbox (or the header
  checkbox), or by pressing Esc.
- Grid: the mouse wheel moves the selected row only when a single row is
  selected. With several rows or cells selected, after clicking the scrollbar
  or the empty space beside the rows, or once the selected row is out of view,
  it scrolls normally and keeps the selection.

## 1.0.3 — 2026-12-13

- Grid: the … date picker stays on a date/datetime cell while editing it;
  F4 or Alt+↓ open it from the editor.
- Grid: a click edits multi-line values in place too (↑/↓ move between
  lines, Ctrl+Enter or Alt+Enter adds a line, Enter saves).

## 1.0.2 — 2026-12-13

- Tree: connection icons are gray until connected; databases and schemas are
  gray until opened and green after. Double-click connects or opens (a single
  click only selects).
- Tree: Tables, Views and Functions always show under a database or schema,
  with Tables open. Functions lists stored functions and procedures
  (MySQL, MariaDB, PostgreSQL, SQL Server, Oracle); double-click one to see
  its definition.
- Grid: paste copied rows (Ctrl+V) as new rows below the last row.
  Auto-increment ids stay (Default).
- Grid: unsaved new and edited rows are pink.
- Grid: Set to DEFAULT (right-click a cell, or the Edit menu).
- Grid: drag, Shift-click or Shift+arrows select a block of cells, which
  copies as tab-separated text. A quick click edits; a held click only selects.

## 1.0.1 — 2026-12-13

- More logins: MySQL `sha256_password`, plain-text (LDAP/PAM, only over SSL
  or SSH) and pre-4.1 passwords; MariaDB PAM, `ed25519` and `parsec`;
  SQL Server `DOMAIN\user` as another Windows account.
- SSL client certificates (PEM) for MySQL, MariaDB and PostgreSQL.
- Fixed: MySQL "Use SSL/TLS" failed every connection.
- A wrong user name on MySQL 8 now says "Access denied" instead of
  "Unknown authentication plugin".

## 1.0.0 — 2026-12-13

First release.

- MySQL, MariaDB, PostgreSQL, SQL Server, Oracle and SQLite.
- Saved connections in folders, SSH and HTTP tunnels, portable mode
  (one JSON file next to the exe), export and import of connections.
- Object tree, query editor with highlighting and autocompletion, results
  grid, table data editing with Filter & Sort, structure and DDL views.
- Execute SQL file, Dump SQL file, Copy table to….
- Remembers window and sidebar size; Help › Check for Updates.
