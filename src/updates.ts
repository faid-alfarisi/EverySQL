// "Check for updates": compares this version with the latest GitHub release
// and picks the download that matches how this copy was installed.
import { invoke } from "@tauri-apps/api/core";

const LATEST_API = "https://api.github.com/repos/faid-alfarisi/EverySQL/releases/latest";

export interface UpdateInfo {
  latest: string;
  newer: boolean;
  /** Release page (notes and every file). */
  pageUrl: string;
  /** The file for this kind of install, when there is one. */
  asset?: { name: string; url: string };
}

/** Which file each kind of install should download. */
const ASSET_FOR: Record<string, RegExp> = {
  portable: /_x64-portable\.exe$/,
  setup: /_x64-setup\.exe$/,
  msi: /\.msi$/,
  "macos-aarch64": /_aarch64\.dmg$/,
  "macos-x64": /_x64\.dmg$/,
  appimage: /\.AppImage$/,
};

/** -1, 0 or 1, comparing "1.0.10" style versions numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/, "").split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

export async function checkForUpdate(current: string): Promise<UpdateInfo> {
  const res = await fetch(LATEST_API, { headers: { Accept: "application/vnd.github+json" } });
  if (res.status === 404) throw new Error("No release has been published yet.");
  if (!res.ok) throw new Error(`GitHub answered ${res.status}. Try again later.`);
  const rel = (await res.json()) as {
    tag_name: string;
    html_url: string;
    assets: { name: string; browser_download_url: string }[];
  };
  const latest = rel.tag_name.replace(/^v/, "");
  const kind = await invoke<string>("install_kind").catch(() => "");
  const pattern = ASSET_FOR[kind];
  const file = pattern ? rel.assets.find((a) => pattern.test(a.name)) : undefined;
  return {
    latest,
    newer: compareVersions(latest, current) > 0,
    pageUrl: rel.html_url,
    asset: file && { name: file.name, url: file.browser_download_url },
  };
}

export const openReleaseLink = (url: string) => invoke<void>("open_release_link", { url });
