// Inject a script into the main webpage context to safely handle fluttering and immediate bootstrap fetches
const script = document.createElement('script');
script.textContent = `
    window.addEventListener('extension-flutter', () => {
        // 1. Temporarily simulate visibility
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        
        // 2. Dispatch the native events so React Query catches them
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        
        // 3. Immediately delete our temporary overrides to restore the browser's native behavior
        delete document.visibilityState;
        delete document.hidden;
    });

    window.addEventListener('extension-fetch-trends', () => {
        try {
            let trendsUrl = null;
            const entries = (window.performance && window.performance.getEntriesByType)
                ? window.performance.getEntriesByType('resource')
                : [];
            for (let i = entries.length - 1; i >= 0; i--) {
                if (entries[i] && entries[i].name && entries[i].name.includes('app.bsky.unspecced.getTrends')) {
                    trendsUrl = entries[i].name;
                    break;
                }
            }

            let accessJwt = null;
            let pdsUrl = null;
            const rawStorage = window.localStorage ? window.localStorage.getItem('BSKY_STORAGE') : null;
            if (rawStorage) {
                try {
                    const parsed = JSON.parse(rawStorage);
                    const currentDid = (parsed && parsed.session && parsed.session.currentAccount && parsed.session.currentAccount.did)
                        || (parsed && parsed.account && parsed.account.did)
                        || null;
                    const accounts = (parsed && parsed.session && parsed.session.accounts)
                        || (parsed && parsed.accounts)
                        || [];
                    const activeAcc = accounts.find(a => a && a.did === currentDid)
                        || (parsed && parsed.account)
                        || accounts[0];
                    if (activeAcc) {
                        accessJwt = activeAcc.accessJwt || null;
                        pdsUrl = activeAcc.pdsUrl || activeAcc.service || null;
                    }
                } catch (parseErr) {}
            }

            if (!trendsUrl) {
                let base = (accessJwt && pdsUrl) ? String(pdsUrl) : 'https://public.api.bsky.app';
                while (base.endsWith('/')) base = base.slice(0, -1);
                trendsUrl = base + '/xrpc/app.bsky.unspecced.getTrends';
            }

            const headers = { 'Accept': 'application/json' };
            if (accessJwt && !trendsUrl.includes('public.api.bsky.app')) {
                headers['Authorization'] = 'Bearer ' + accessJwt;
            }

            window.fetch(trendsUrl, { method: 'GET', headers, cache: 'no-store' })
                .then(res => {
                    if ((res.status === 401 || res.status === 403) && !trendsUrl.includes('public.api.bsky.app')) {
                        return window.fetch('https://public.api.bsky.app/xrpc/app.bsky.unspecced.getTrends', {
                            method: 'GET',
                            headers: { 'Accept': 'application/json' },
                            cache: 'no-store'
                        });
                    }
                })
                .catch(() => {});
        } catch (err) {}
    });
`;
(document.head || document.documentElement).appendChild(script);
script.remove(); // Clean up the DOM

browser.runtime.onMessage.addListener((message) => {
    if (message.command === "FLUTTER") {
        window.dispatchEvent(new CustomEvent('extension-flutter'));
    } else if (message.command === "FETCH_CURRENT_TRENDS") {
        window.dispatchEvent(new CustomEvent('extension-fetch-trends'));
    }
});
