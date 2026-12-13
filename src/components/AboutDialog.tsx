import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import pkg from "../../package.json";
import appIcon from "../../src-tauri/icons/128x128@2x.png";
import { checkForUpdate, openReleaseLink, type UpdateInfo } from "../updates";
import { errorText } from "../api";

type Check = { state: "idle" } | { state: "checking" } | { state: "done"; info: UpdateInfo } | { state: "error"; text: string };

/** `checkNow`: start checking for updates as soon as it opens. */
export function AboutDialog({ onClose, checkNow = false }: { onClose: () => void; checkNow?: boolean }) {
  const [version, setVersion] = useState(pkg.version);
  const [check, setCheck] = useState<Check>({ state: "idle" });

  const runCheck = async (current: string) => {
    setCheck({ state: "checking" });
    try {
      setCheck({ state: "done", info: await checkForUpdate(current) });
    } catch (e) {
      setCheck({ state: "error", text: errorText(e) });
    }
  };

  useEffect(() => {
    getVersion()
      .catch(() => pkg.version)
      .then((v) => {
        setVersion(v);
        if (checkNow) runCheck(v);
      });
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (url: string) => openReleaseLink(url).catch((e) => setCheck({ state: "error", text: errorText(e) }));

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

        <div className="update-box">
          {check.state === "idle" && (
            <button className="btn" onClick={() => runCheck(version)}>
              Check for updates
            </button>
          )}
          {check.state === "checking" && (
            <span className="muted">
              <span className="spinner small" /> Checking for updates…
            </span>
          )}
          {check.state === "error" && (
            <>
              <span className="error-text">Couldn't check for updates: {check.text}</span>
              <button className="btn small" onClick={() => runCheck(version)}>Try again</button>
            </>
          )}
          {check.state === "done" && !check.info.newer && <span className="ok-text">✓ You have the latest version.</span>}
          {check.state === "done" && check.info.newer && (
            <>
              <strong>Version {check.info.latest} is available.</strong>
              <div className="update-actions">
                {check.info.asset ? (
                  <button className="btn primary" onClick={() => open(check.info.asset!.url)} title={check.info.asset.name}>
                    Download {check.info.asset.name}
                  </button>
                ) : null}
                <button className="btn" onClick={() => open(check.info.pageUrl)}>
                  {check.info.asset ? "What's new" : "Open the download page"}
                </button>
              </div>
            </>
          )}
        </div>

        <div className="modal-actions about-actions">
          <button className="btn primary" onClick={onClose} autoFocus={!(check.state === "done" && check.info.newer)}>
            OK
          </button>
        </div>
      </div>
    </div>
  );
}
