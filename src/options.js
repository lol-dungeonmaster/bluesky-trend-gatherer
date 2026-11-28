// Load existing credentials
browser.storage.local.get(["bskyHandle", "bskyPassword"]).then(data => {
    if (data.bskyHandle) document.getElementById('bsky-handle').value = data.bskyHandle;
    if (data.bskyPassword) document.getElementById('bsky-password').value = data.bskyPassword;
});

const dbButtons = ['btn-export', 'btn-compact', 'btn-import', 'btn-clear'];
const dbStatusEl = document.getElementById('db-status-msg');

function setDbBusy(isBusy, statusText = "", color = "#1185fe") {
    for (const id of dbButtons) {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = isBusy;
    }
    if (dbStatusEl) {
        dbStatusEl.textContent = statusText;
        dbStatusEl.style.color = color;
    }
}

browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.command === "DB_PROGRESS" && dbStatusEl) {
        const label = msg.phase === "import" ? "Importing" : "Processing";
        const totalStr = msg.total ? ` / ${Number(msg.total).toLocaleString()}` : "";
        dbStatusEl.textContent = `${label}... ${Number(msg.current || 0).toLocaleString()}${totalStr} rows`;
    }
});

document.getElementById('btn-save-auth').addEventListener('click', async () => {
    const handle = document.getElementById('bsky-handle').value.trim();
    const password = document.getElementById('bsky-password').value.trim();
    const statusMsg = document.getElementById('auth-status-msg');
    
    if (!handle && !password) {
        await browser.storage.local.remove(["bskyHandle", "bskyPassword"]);
        statusMsg.textContent = "Cleared (Falling back to passive capability)";
        statusMsg.style.color = "#ef4444";
        browser.runtime.sendMessage({ command: "AUTH_CREDENTIALS_UPDATED" });
    } else {
        await browser.storage.local.set({ bskyHandle: handle, bskyPassword: password });
        statusMsg.textContent = "Saved! Authenticating in background...";
        statusMsg.style.color = "#4ade80";
        browser.runtime.sendMessage({ command: "AUTH_CREDENTIALS_UPDATED" });
    }
    
    setTimeout(() => { statusMsg.textContent = ""; }, 3000);
});

document.getElementById('btn-export').addEventListener('click', async () => {
    setDbBusy(true, "Preparing Parquet export...");
    try {
        const res = await browser.runtime.sendMessage({ command: "EXPORT" });
        if (res && res.success) {
            const rowInfo = res.rows !== undefined ? ` (${Number(res.rows).toLocaleString()} rows)` : "";
            setDbBusy(false, `Export complete${rowInfo}! Check your downloads folder.`, "#4ade80");
        } else {
            const errStr = res ? res.error : "Unknown error";
            setDbBusy(false, "Export failed: " + errStr, "#ef4444");
            alert("Export failed: " + errStr);
        }
    } catch (e) {
        setDbBusy(false, "Export failed: " + e.message, "#ef4444");
        alert("Export failed: " + e.message);
    }
});

const compactBtn = document.getElementById('btn-compact');
if (compactBtn) {
    compactBtn.addEventListener('click', async () => {
        setDbBusy(true, "Compacting OPFS database (processing rows & reclaiming disk blocks)...");
        try {
            const res = await browser.runtime.sendMessage({ command: "COMPACT" });
            if (res && res.success) {
                const msg = `Compacted ${Number(res.rows || 0).toLocaleString()} rows (${res.beforeSize} -> ${res.afterSize}).`;
                setDbBusy(false, msg, "#4ade80");
            } else {
                const errStr = res ? res.error : "Unknown error";
                setDbBusy(false, "Compaction failed: " + errStr, "#ef4444");
                alert("Compaction failed: " + errStr);
            }
        } catch (e) {
            setDbBusy(false, "Compaction failed: " + e.message, "#ef4444");
            alert("Compaction failed: " + e.message);
        }
    });
}

document.getElementById('btn-clear').addEventListener('click', async () => {
    if (confirm("Are you sure? This will permanently delete all gathered trends.")) {
        setDbBusy(true, "Clearing OPFS database...", "#ef4444");
        try {
            const res = await browser.runtime.sendMessage({ command: "CLEAR" });
            if (res && res.success === false) {
                setDbBusy(false, "Clear failed: " + res.error, "#ef4444");
            } else {
                setDbBusy(false, "Database cleared and disk space reclaimed!", "#4ade80");
                alert("Database cleared!");
            }
        } catch (err) {
            setDbBusy(false, "Clear failed: " + err.message, "#ef4444");
        }
    }
});

document.getElementById('btn-import').addEventListener('click', () => {
    document.getElementById('file-import').click();
});

document.getElementById('file-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setDbBusy(true, "Importing Parquet backup...");
    try {
        await browser.runtime.sendMessage({ command: "IMPORT", file: file });
        setDbBusy(false, "Import complete! Database restored.", "#4ade80");
        alert("Import complete! Database restored.");
    } catch (err) {
        setDbBusy(false, "Import failed: " + err.message, "#ef4444");
        alert("Import failed: " + err.message);
    } finally {
        e.target.value = "";
    }
});
