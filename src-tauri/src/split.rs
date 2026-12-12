//! A small, dialect-aware SQL statement splitter.
//!
//! It understands string literals, quoted identifiers, comments, PostgreSQL
//! dollar quoting, SQL Server `GO` batch separators and Oracle PL/SQL blocks
//! terminated by a line containing only `/`.

use crate::db::Driver;

pub fn split_statements(sql: &str, driver: Driver) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    // For Oracle PL/SQL blocks we ignore `;` and wait for a `/` line.
    let mut plsql_block = false;
    let mut checked_block = false;

    let is_mysql = matches!(driver, Driver::Mysql | Driver::Mariadb);
    let is_pg = matches!(driver, Driver::Postgres);
    let is_mssql = matches!(driver, Driver::Mssql);
    let is_oracle = matches!(driver, Driver::Oracle);

    let at_line_start = |pos: usize| -> bool {
        let mut p = pos;
        while p > 0 {
            let c = chars[p - 1];
            if c == '\n' {
                return true;
            }
            if c != ' ' && c != '\t' && c != '\r' {
                return false;
            }
            p -= 1;
        }
        true
    };
    // Returns the end index (exclusive) of the line if the rest of the line
    // starting at `pos` consists only of `word` (case-insensitive) + whitespace.
    let line_is_only = |pos: usize, word: &str| -> Option<usize> {
        let w: Vec<char> = word.chars().collect();
        if pos + w.len() > n {
            return None;
        }
        for (k, wc) in w.iter().enumerate() {
            if !chars[pos + k].eq_ignore_ascii_case(wc) {
                return None;
            }
        }
        let mut p = pos + w.len();
        while p < n && chars[p] != '\n' {
            if !chars[p].is_whitespace() {
                return None;
            }
            p += 1;
        }
        Some(p)
    };

    let push = |out: &mut Vec<String>, s: &str| {
        let t = s.trim();
        if !t.is_empty() && has_code(t) {
            out.push(t.to_string());
        }
    };

    while i < n {
        let c = chars[i];

        if is_oracle && !checked_block && !c.is_whitespace() && !starts_comment(&chars, i, false) {
            checked_block = true;
            let rest: String = chars[i..n.min(i + 80)].iter().collect();
            plsql_block = is_plsql_start(&rest);
        }

        // Batch / block separators that live alone on a line.
        if at_line_start(i) {
            if is_mssql {
                if let Some(end) = line_is_only(i, "GO") {
                    let s: String = chars[start..i].iter().collect();
                    push(&mut out, &s);
                    i = end;
                    start = i;
                    continue;
                }
            }
            if is_oracle {
                if let Some(end) = line_is_only(i, "/") {
                    let s: String = chars[start..i].iter().collect();
                    let s = if plsql_block { s } else { s.trim().trim_end_matches(';').to_string() };
                    push(&mut out, &s);
                    i = end;
                    start = i;
                    plsql_block = false;
                    checked_block = false;
                    continue;
                }
            }
        }

        match c {
            '\'' => {
                i = skip_quoted(&chars, i, '\'', is_mysql);
                continue;
            }
            '"' => {
                i = skip_quoted(&chars, i, '"', is_mysql);
                continue;
            }
            '`' if is_mysql => {
                i = skip_quoted(&chars, i, '`', false);
                continue;
            }
            '[' if is_mssql => {
                i = skip_quoted(&chars, i, ']', false);
                continue;
            }
            '$' if is_pg => {
                if let Some(end) = skip_dollar(&chars, i) {
                    i = end;
                    continue;
                }
            }
            _ => {}
        }

        if starts_comment(&chars, i, is_mysql) {
            i = skip_comment(&chars, i);
            continue;
        }

        if c == ';' && !plsql_block {
            let s: String = chars[start..i].iter().collect();
            push(&mut out, &s);
            i += 1;
            start = i;
            checked_block = false;
            continue;
        }
        i += 1;
    }
    let s: String = chars[start..n].iter().collect();
    push(&mut out, &s);
    out
}

fn starts_comment(chars: &[char], i: usize, hash_comments: bool) -> bool {
    let c = chars[i];
    let next = chars.get(i + 1).copied();
    (c == '-' && next == Some('-')) || (c == '/' && next == Some('*')) || (hash_comments && c == '#')
}

fn skip_comment(chars: &[char], i: usize) -> usize {
    let n = chars.len();
    if chars[i] == '/' {
        let mut j = i + 2;
        while j + 1 < n && !(chars[j] == '*' && chars[j + 1] == '/') {
            j += 1;
        }
        (j + 2).min(n)
    } else {
        let mut j = i;
        while j < n && chars[j] != '\n' {
            j += 1;
        }
        j
    }
}

fn skip_quoted(chars: &[char], i: usize, close: char, backslash: bool) -> usize {
    let n = chars.len();
    let mut j = i + 1;
    while j < n {
        let c = chars[j];
        if backslash && c == '\\' {
            j += 2;
            continue;
        }
        if c == close {
            if j + 1 < n && chars[j + 1] == close {
                j += 2;
                continue;
            }
            return j + 1;
        }
        j += 1;
    }
    n
}

fn skip_dollar(chars: &[char], i: usize) -> Option<usize> {
    let n = chars.len();
    let mut j = i + 1;
    while j < n && (chars[j].is_alphanumeric() || chars[j] == '_') {
        j += 1;
    }
    if j >= n || chars[j] != '$' {
        return None;
    }
    // `$1` style parameters are not dollar quotes.
    if j > i + 1 && chars[i + 1].is_ascii_digit() {
        return None;
    }
    let tag: Vec<char> = chars[i..=j].to_vec();
    let mut k = j + 1;
    while k + tag.len() <= n {
        if chars[k..k + tag.len()] == tag[..] {
            return Some(k + tag.len());
        }
        k += 1;
    }
    Some(n)
}

fn is_plsql_start(s: &str) -> bool {
    let words: Vec<String> = s
        .split_whitespace()
        .take(6)
        .map(|w| w.to_ascii_uppercase())
        .collect();
    let w: Vec<&str> = words.iter().map(|s| s.as_str()).collect();
    match w.as_slice() {
        ["BEGIN", ..] | ["DECLARE", ..] => true,
        ["CREATE", rest @ ..] => {
            let rest: Vec<&str> = rest
                .iter()
                .copied()
                .filter(|x| !matches!(*x, "OR" | "REPLACE" | "EDITIONABLE" | "NONEDITIONABLE"))
                .collect();
            matches!(
                rest.first().copied(),
                Some("FUNCTION" | "PROCEDURE" | "PACKAGE" | "TRIGGER" | "TYPE")
            )
        }
        _ => false,
    }
}

/// True if the text contains something other than whitespace and comments.
fn has_code(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_whitespace() {
            i += 1;
        } else if starts_comment(&chars, i, false) {
            i = skip_comment(&chars, i);
        } else {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_basic() {
        let v = split_statements("select 1; select ';' ; -- x;\nselect 2", Driver::Mysql);
        assert_eq!(v, vec!["select 1", "select ';'", "-- x;\nselect 2"]);
    }

    #[test]
    fn pg_dollar() {
        let v = split_statements("create function f() returns int as $$ select 1; $$ language sql; select 2;", Driver::Postgres);
        assert_eq!(v.len(), 2);
    }

    #[test]
    fn mssql_go() {
        let v = split_statements("select 1\nGO\nselect [a;b] from t\ngo\n", Driver::Mssql);
        assert_eq!(v, vec!["select 1", "select [a;b] from t"]);
    }

    #[test]
    fn oracle_block() {
        let v = split_statements("select 1 from dual;\nBEGIN\n  null;\nEND;\n/\nselect 2 from dual;", Driver::Oracle);
        assert_eq!(v, vec!["select 1 from dual", "BEGIN\n  null;\nEND;", "select 2 from dual"]);
    }

    #[test]
    fn comment_only_dropped() {
        let v = split_statements("select 1; -- trailing", Driver::Sqlite);
        assert_eq!(v, vec!["select 1"]);
    }
}
