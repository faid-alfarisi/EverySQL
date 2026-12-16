//! Helpers for "Check for updates": which download fits this copy, and
//! opening the release page in the browser.

/// Where new versions are published.
pub const RELEASES_URL: &str = "https://github.com/faid-alfarisi/EverySQL/releases";

/// How this copy was installed, so the update offers the same kind of file:
/// "setup" (setup.exe), "msi", "portable" (bare exe), "macos-aarch64",
/// "macos-x64", "appimage" or "linux" (.deb/.rpm: see the release page).
pub fn install_kind() -> String {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().ok();
        let dir = exe.as_deref().and_then(|p| p.parent());
        // The setup.exe installer leaves its uninstaller next to the program.
        if dir.is_some_and(|d| d.join("uninstall.exe").exists()) {
            return "setup".into();
        }
        // The MSI installs under Program Files.
        let under = |var: &str| {
            std::env::var_os(var).is_some_and(|pf| {
                let pf = std::path::PathBuf::from(pf).to_string_lossy().to_lowercase();
                dir.is_some_and(|d| d.to_string_lossy().to_lowercase().starts_with(&pf))
            })
        };
        if under("ProgramFiles") || under("ProgramW6432") || under("ProgramFiles(x86)") {
            return "msi".into();
        }
        "portable".into()
    }
    #[cfg(target_os = "macos")]
    {
        if cfg!(target_arch = "aarch64") { "macos-aarch64".into() } else { "macos-x64".into() }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if std::env::var_os("APPIMAGE").is_some() { "appimage".into() } else { "linux".into() }
    }
}

/// Opens an EverySQL release page or download in the default browser.
/// Only links under the project's GitHub releases are accepted.
pub fn open_release_link(url: &str) -> Result<(), String> {
    let ok = url == RELEASES_URL || url.starts_with(&format!("{RELEASES_URL}/"));
    if !ok || url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"') {
        return Err("Not an EverySQL release link".into());
    }
    #[cfg(windows)]
    let result = std::process::Command::new("explorer").arg(url).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(url).spawn();
    result.map(|_| ()).map_err(|e| format!("Could not open the browser: {e}"))
}

/// Shows the data file in the file manager.
pub fn show_in_folder(file: &std::path::Path) -> Result<(), String> {
    let dir = file.parent().unwrap_or(file);
    #[cfg(windows)]
    let result = {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer");
        // Explorer wants the quotes after "/select,", so no automatic quoting.
        // The file is gone (moved or renamed): just open the folder.
        if file.exists() {
            cmd.raw_arg(format!("/select,\"{}\"", file.display()));
        } else {
            cmd.arg(dir);
        }
        cmd.spawn()
    };
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(dir).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(dir).spawn();
    result.map(|_| ()).map_err(|e| format!("Could not open the folder: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_release_links_open() {
        assert!(open_release_link("https://example.com/").is_err());
        assert!(open_release_link("https://github.com/faid-alfarisi/EverySQLevil").is_err());
        assert!(open_release_link("file:///C:/Windows/System32/calc.exe").is_err());
        assert!(open_release_link("https://github.com/faid-alfarisi/EverySQL/releases/x y").is_err());
    }
}
