import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import pkg from "../../package.json";
import appIcon from "../../src-tauri/icons/128x128@2x.png";

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const [version, setVersion] = useState(pkg.version);
  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
    const onKey = (e: KeyboardEvent) => (e.key === "Escape" || e.key === "Enter") && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal narrow about" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="About EverySQL">
        <img className="about-logo" src={appIcon} alt="EverySQL" />
        <h2>EverySQL</h2>
        <div className="muted">Version {version}</div>
        <p>A simple, cross-platform SQL client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle and SQLite.</p>
        <p className="about-author">
          by <strong>Faid Alfarisi</strong>
        </p>
        <p className="muted small">Built with Rust, Tauri and React · © {new Date().getFullYear()}</p>
        <div className="modal-actions about-actions">
          <button className="btn primary" onClick={onClose} autoFocus>
            OK
          </button>
        </div>
      </div>
    </div>
  );
}
