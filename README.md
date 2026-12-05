# <img src="assets/icon-on.svg" width="40" height="40" alt="Icon" valign="middle" style="margin-right: 8px;"> Bluesky Trend Gatherer

A lightweight, privacy-first browser extension designed to archive and analyze temporal trend data from the Bluesky network.

## Design Goal

The primary objective of this project is to enable rich, longitudinal analytics on Bluesky trending topics. Social media trends are highly ephemeral; by capturing and archiving these shifts over time, we can uncover insights about network attention, meme life-cycles, and platform dialogue.

Currently, the extension serves as a robust foundational archiver. It passively gathers data during normal browsing sessions, safely handling temporal deduplication and network syncing, and compiles it into a high-performance local database. Ultimately, the goal is to expand this project to include built-in analytics, live visualization dashboards, and deeper metric tracking.



## Project Structure

<details>
<summary><b>📁 project_root/</b> (Click to expand)</summary>

```text
├── LEXICON.md            <-- Terminology and glossary
├── LICENSE               <-- MIT License
├── README.md             <-- Main project documentation
├── TESTING.md            <-- Test suite documentation & coverage
├── .gitignore            <-- Git ignore rules
├── jest.config.js        <-- Jest testing configuration
├── manifest.json         <-- Core extension config & permissions
├── package-lock.json     <-- Dependency tree lockfile
├── package.json          <-- Node dependencies & build scripts
├── src/                  <-- Core extension logic (modular ES architecture)
│   ├── background/       <-- Background worker modules (index, db, monitor, auth, analysis, state)
│   ├── popup/            <-- Dashboard UI modules (index, components, state, utils)
│   ├── background.html   <-- Sandbox wrapper for background script
│   ├── popup.html        <-- Primary dashboard UI structure
│   ├── options.js        <-- Auth, Parquet export/import, and OPFS compaction UI logic
│   ├── options.html      <-- Settings & database management UI page
│   ├── content.js        <-- Active tab fluttering & immediate trend capture
│   ├── math_deltas.js    <-- Trend delta & rank mathematics
│   └── schemas.js        <-- Zod validation & DuckDB row schemas
├── assets/               <-- Visuals and Icons
│   ├── icon-on.svg       <-- Active state extension icon
│   └── icon-off.svg      <-- Inactive state extension icon
├── lib/                  <-- Static heavy dependencies
│   ├── duckdb-eh.wasm    <-- DuckDB WebAssembly binary engine
│   ├── duckdb-browser.mjs<-- DuckDB JS binding wrapper
│   └── duckdb-browser-eh.worker.js <-- DuckDB web worker
├── dist/                 <-- Esbuild compilation targets
│   ├── background.bundle.js <-- Compiled & CSP-scrubbed background worker
│   ├── popup.bundle.js      <-- Compiled dashboard UI bundle
│   ├── browser-polyfill.min.js <-- Mozilla WebExtension polyfill
│   └── parquet_wasm_bg.wasm <-- ZSTD Parquet WebAssembly codec
├── scripts/              <-- Maintenance utilities
│   ├── build.js          <-- Esbuild compilation script
│   ├── zod-config.js     <-- JIT suppression config for Zod
│   └── patch_*.js        <-- Various one-off utility scripts
└── tests/                <-- Jest testing suite
```

</details>

## Features

- **Passive Background Archival:** Seamlessly intercepts Bluesky API traffic (`getTrends`) to capture timeline shifts without making any external network requests or interrupting your browsing experience.
- **Privacy-First DuckDB OPFS:** Avoids third-party analytics entirely. All data is processed and stored locally on your machine using an embedded DuckDB WebAssembly engine running on the Origin Private File System (OPFS), hardened with `O(1)` incremental WAL checkpoints and automatic worker recovery.
- **Unread Session Toolbar Badge:** Displays a compact count (`1`..`999`, `1k`..`99k`, `99k+`) of newly captured trend snapshots since you last opened the panel, automatically clearing when the panel opens and staying suppressed while the panel remains open.
- **Trend Longevity & Rank Deltas:** Dynamically tracks how long each topic survives in the Top 20 (e.g. `34m in pos`). Computes live statistical diffs to show exactly how many ranks a topic has jumped (`▲3`), how many new posts it gained (`+4.2k`), or if it's completely `New`.
- **Live Actor Cohort Diffing:** Explore key drivers of a trend with a themed popover displaying the "Top Actors". The extension actively tracks cohort shifts: if an actor newly joins the Top 5, they receive a glowing green ring; if they drop out, they are banished to a red-tinted lower row.
- **Streaming ZSTD Parquet I/O & OPFS Compaction:** Stream your collected timeline to a ZSTD-compressed `.parquet` archive in bounded memory, restore `.parquet` backups idempotently with Zod schema validation, or run one-click **Compact Database** to deduplicate timestamps and reclaim fragmented OPFS disk blocks.
- **Cross-Browser MV2 Support:** Built natively for Firefox and its Gecko forks (Waterfox, LibreWolf, Zen), but fully bundled with Mozilla's WebExtension Polyfill to allow seamless installation on privacy-focused Chromium forks that continue to maintain Manifest V2 support (Brave, Vivaldi, Thorium).

---

## 🚀 Installation (For Regular Users)

You don't need any coding experience to install and use this extension! Download or clone this repository to your computer, then follow the instructions for your browser.

### Firefox / Gecko Forks
1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click the **Load Temporary Add-on...** button.
3. Select the `manifest.json` file from the downloaded folder.
4. Open a tab to `bsky.app`, click the new extension icon in your toolbar, and toggle it "On" to begin archiving!

> [!NOTE]
> **Firefox Temporary Add-on Persistence:** Restarting Firefox or rebooting your OS **does not delete** your collected OPFS database (`bluesky_trends.db`). Only the temporary add-on *registration* unloads when Firefox closes—simply click **Load Temporary Add-on...** and select `manifest.json` again in `about:debugging` to reconnect to your full historical timeline. *(Do **not** click **Remove** on the add-on card unless you have exported a `.parquet` backup first, as explicit uninstallation wipes extension storage.)*

<details>
<summary><b>Optional: Auto-Load Across Restarts (Permanent <code>.xpi</code> Installation)</b> (Click to expand)</summary>

If you want the extension to stay on your toolbar automatically across restarts without re-loading `manifest.json` in `about:debugging`, you can install it permanently via a packaged `.xpi` file:

1. Generate the `.xpi` file (see the Development section below on how to run `npm run package`), or use an existing one in the `dist/` folder.
2. **Firefox Developer Edition, Nightly, ESR, and Gecko Forks (LibreWolf, Waterfox, Zen):**
   - Navigate to `about:config`, search for `xpinstall.signatures.required`, and set it to **`false`**.
   - Navigate to `about:addons`, click the gear icon ⚙️ in the top right, select **Install Add-on From File...**, and choose `dist/bluesky-trend-gatherer.xpi`.
3. **Standard Firefox Release:** Standard release builds ignore `xpinstall.signatures.required` for unsigned `.xpi` files; either continue using `about:debugging` (your OPFS data stays intact across restarts) or submit the `.xpi` as **On your own (unlisted)** on the free [Mozilla Add-on Developer Hub](https://addons.mozilla.org/developers/) to obtain a self-signed `.xpi`.
</details>

### Chromium Forks (Brave, Vivaldi, Thorium)
Because Google Chrome and Microsoft Edge forcefully deprecated Manifest V2, this extension relies on Chromium forks that have pledged to maintain MV2 support for ad-blockers and privacy tools.
1. Open your browser (Brave, Vivaldi, Thorium, or Supermium) and navigate to the extensions page (e.g., `brave://extensions`).
2. Toggle on **Developer mode** in the top right corner.
3. Click the **Load unpacked** button.
4. Select the extension directory (the folder containing `manifest.json`).
*(Chromium browsers keep both the unpacked extension registration and your OPFS database active across browser restarts and OS reboots.)*

---

## 💾 Data Persistence Across Browser Restarts & Reboots

Because `manifest.json` declares a fixed extension ID (`"bluesky-trend-gatherer@localhost"`), the browser maps the extension to a stable internal storage origin (`moz-extension://<UUID>` on Gecko, `chrome-extension://<ID>` on Chromium) on disk.

| Event / Action | Collected OPFS Database (`bluesky_trends.db` + `.wal`) | Extension Toolbar Registration | Session Counters & Active Monitor Toggle |
| :--- | :--- | :--- | :--- |
| **Browser Restart / OS Reboot** *(Firefox `about:debugging` Temporary Add-on)* | **Preserved** on disk (DuckDB replays any uncheckpointed `.wal` rows on next open) | **Unloaded** on quit — re-select `manifest.json` in `about:debugging` to reconnect | Reset (`isActive` starts **Off**; `sessionEventCount` & unread badge reset to `0`) |
| **Browser Restart / OS Reboot** *(Permanent `.xpi` or Chromium `Load unpacked`)* | **Preserved** on disk | **Auto-loaded** at browser startup | Reset (`isActive` starts **Off**; `sessionEventCount` & unread badge reset to `0`) |
| **Reloading Extension** *(`Reload` in `about:debugging` / `brave://extensions`)* | **Preserved** on disk | Stays loaded | Reset (`isActive` starts **Off**; `sessionEventCount` & unread badge reset to `0`) |
| **Clicking `Remove` / Uninstalling Extension** | **Permanently deleted** by browser `onUninstalled` quota cleanup* | Removed | Cleared |
| **Clicking `Clear Database` (Options) or Clearing Browser Site Data** | **Permanently deleted** | Unchanged | Cumulative & session counters reset to `0` |

*\*Firefox Developer Tip: Setting both `extensions.webextensions.keepStorageOnUninstall` and `extensions.webextensions.keepUuidOnUninstall` to `true` in `about:config` prevents Firefox from wiping OPFS and `storage.local` even if you click **Remove**.*

---

## 🛠️ Development (For Coders)

If you'd like to fork the repository to build your own analytics features, the source files are ready for development. The extension relies on `esbuild` to bundle DuckDB and Apache Arrow dependencies.

**Setup Instructions:**
1. Ensure you have [Node.js](https://nodejs.org/) installed.
2. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
3. Make your modifications to the modular source files in `src/background/` or `src/popup/`. *(Do not edit `dist/*.bundle.js` directly, as they are auto-generated).*
4. Re-bundle the background and popup scripts by running:
   ```bash
   npm run build
   ```
5. Reload the extension in Firefox's `about:debugging` page to test your changes.
6. To generate a production-ready `.xpi` file for permanent installation, run:
   ```bash
   npm run package
   ```
   *(The final bundled file will be output to `dist/bluesky-trend-gatherer.xpi`)*

---

## 📤📥 Exporting & Importing Data

The extension includes a built-in database manager to easily back up, analyze, and restore your gathered trends.

### Accessing the Manager
1. Click the **⚙️** (gear icon) in the top right of the extension's popup, OR
2. Go to your browser's extension settings (e.g., `about:addons`), find **Bluesky Trend Gatherer**, and click **Preferences/Options**.

### Exporting
Click the **Export to Parquet** button to instantly download your entire local database as a highly compressed `.parquet` file. This format is perfect for loading into Python data science tools like Pandas or Jupyter Notebooks!

### Importing
If you've switched browsers, reinstalled after clicking **Remove**, or cleared your local database, you can easily restore your timeline. Click the **Import from Parquet** button and select a previously exported file. 
*(The import process is fully idempotent and validated—it will automatically ignore duplicate timestamps and skip corrupted rows, safely merging the backup into your active database).*

### Compacting
Click **Compact Database** in the Options page to verify your dataset in memory via ZSTD Parquet, collapse any duplicate timestamps, and rewrite a clean DuckDB `v1.2.0` compressed OPFS database file to reclaim fragmented disk blocks.

## License
This project is licensed under the MIT License. See the `LICENSE` file for details.
