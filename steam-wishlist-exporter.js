// ==UserScript==
// @name         Steam Wishlist Exporter
// @namespace    http://tampermonkey.net
// @version      1.1
// @description  Export wishlist details, prices, reviews and tags from Steam
// @match        https://store.steampowered.com/wishlist/*
// @grant        GM_xmlhttpRequest
// @connect      api.steampowered.com
// @connect      steamcommunity.com
// ==/UserScript==

(function () {
    'use strict';

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    // ----------------------------------------
    // HTTP
    // ----------------------------------------

    function gmFetchJson(url) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                onload: res => {
                    if (res.status >= 200 && res.status < 300) {
                        try {
                            resolve(JSON.parse(res.responseText));
                        } catch {
                            reject(new Error('Invalid JSON response'));
                        }
                    } else {
                        reject(new Error('HTTP ' + res.status));
                    }
                },
                onerror: reject
            });
        });
    }

    // ----------------------------------------
    // STEAM ID
    // ----------------------------------------

    async function getSteamId() {
        const numeric = location.pathname.match(
            /\/wishlist\/profiles\/(\d{17})/
        );

        if (numeric) return numeric[1];

        if (typeof window.g_strWishlistBaseURL === 'string') {
            const match = window.g_strWishlistBaseURL.match(
                /\/profiles\/(\d{17})/
            );

            if (match) return match[1];
        }

        const html = document.body.innerHTML.match(
            /"steamid"\s*:\s*"(\d{17})"/
        );

        if (html) return html[1];

        const vanity = location.pathname.match(
            /\/wishlist\/id\/([^/?#]+)/
        );

        if (vanity) {
            const url =
                'https://steamcommunity.com/id/' +
                encodeURIComponent(vanity[1]) +
                '/?xml=1';

            const xml = await new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    onload: r => resolve(r.responseText),
                    onerror: reject
                });
            });

            const match = xml.match(
                /<steamID64>(\d{17})<\/steamID64>/
            );

            if (match) return match[1];
        }

        return null;
    }

    // ----------------------------------------
    // PRIORITY DATA
    // ----------------------------------------

    async function getPriorities(steamId) {
        const url =
            'https://api.steampowered.com/' +
            'IWishlistService/GetWishlist/v1/?steamid=' +
            steamId;

        const data = await gmFetchJson(url);
        const items = data?.response?.items || [];

        const priorities = new Map();

        for (const item of items) {
            priorities.set(
                String(item.appid),
                {
                    priority: item.priority ?? '',
                    dateAdded: item.date_added
                        ? new Date(item.date_added * 1000)
                            .toISOString().split('T')[0]
                        : ''
                }
            );
        }

        return {
            priorities,
            expectedCount: items.length
        };
    }

    // ----------------------------------------
    // FIND SCROLLABLE WISHLIST CONTAINER
    // ----------------------------------------

    function getScrollContainer() {
        const card = document.querySelector('[data-index]');

        let element = card;

        while (element && element !== document.body) {
            const style = getComputedStyle(element);

            if (
                /(auto|scroll|overlay)/.test(style.overflowY) &&
                element.scrollHeight > element.clientHeight + 100
            ) {
                return element;
            }

            element = element.parentElement;
        }

        return document.scrollingElement || document.documentElement;
    }

    // ----------------------------------------
    // EXTRACT WISHLIST CARD DATA
    // ----------------------------------------

    function extractPrice(card) {
        const labels = Array.from(
            card.querySelectorAll('[aria-label]')
        ).map(el => el.getAttribute('aria-label'));

        for (const label of labels) {
            if (!label) continue;

            const discounted = label.match(
                /discounted to\s*(.+)$/i
            );

            if (discounted) return discounted[1].trim();

            if (/free/i.test(label)) return 'Free';

            const prices = label.match(
                /[$€£]\s*[\d.,]+/g
            );

            if (prices?.length) {
                return prices[prices.length - 1];
            }
        }

        const text = card.innerText || '';

        const prices = text.match(
            /[$€£]\s*[\d.,]+/g
        );

        if (prices?.length) {
            return prices[prices.length - 1];
        }

        if (/\bFree\b/i.test(text)) return 'Free';

        return 'N/A';
    }

    function extractDiscount(card) {
        const labels = [...card.querySelectorAll('[aria-label]')]
            .map(el => el.getAttribute('aria-label') || '');

        for (const label of labels) {
            const match = label.match(/(\d{1,3})%\s*off/i);
            if (match) return `${match[1]}%`;
        }

        return '';
    }

    // Overall Reviews: find the label and read its next sibling.
    function extractOverallReviews(card) {
        const elements = card.querySelectorAll('div, span');

        for (const el of elements) {
            const label = el.textContent
                .replace(/\s+/g, ' ')
                .trim()
                .replace(/:$/, '');

            if (label !== 'Overall Reviews') continue;

            const value = el.nextElementSibling;

            if (value) {
                return value.innerText.trim();
            }
        }

        return '';
    }

    // User Tags: collect the buttons beside the User Tags label.
    function extractUserTags(card) {
        const elements = card.querySelectorAll('span');

        for (const el of elements) {
            const label = el.textContent
                .replace(/\s+/g, ' ')
                .trim()
                .replace(/:$/, '');

            if (label !== 'User Tags') continue;

            const container = el.parentElement;

            if (!container) return '';

            return [...container.querySelectorAll('button')]
                .map(button => button.innerText.trim())
                .filter(Boolean)
                .join(', ');
        }

        return '';
    }

    function extractCard(card) {
        const links = Array.from(
            card.querySelectorAll('a[href*="/app/"]')
        );

        if (!links.length) return null;

        const appLink = links[0];

        const idMatch = appLink.href.match(
            /\/app\/(\d+)/
        );

        if (!idMatch) return null;

        const appId = idMatch[1];

        // Find the actual game title, excluding injected badges.
        const nameCandidates = [...card.querySelectorAll('a[href*="/app/"]')]
            .map(a => {
                const clone = a.cloneNode(true);

                // Remove Augmented Steam badges.
                clone.querySelectorAll('.as-tags').forEach(el => el.remove());

                const text = clone.innerText.replace(/\s+/g, ' ').trim();

                return { element: a, text };
            })
            .filter(({ element, text }) =>
                text &&
                !element.hasAttribute('aria-label') &&
                !element.querySelector('[aria-label]') &&
                !/(?:[$€£]\s?\d)|\b\d{1,3}%\s*off\b/i.test(text)
            );

        // Prefer the shortest remaining non-price link.
        const name = nameCandidates.sort((a, b) =>
            a.text.length - b.text.length
        )[0]?.text || 'Unknown';

        // Date added
        const text = card.innerText || '';

        const dateMatch = text.match(
            /Added on\s+([^\r\n]+)/i
        );

        const dateAdded = dateMatch
            ? dateMatch[1].trim()
            : '';

        return {
            appId,
            name,
            price: extractPrice(card),
            discount: extractDiscount(card),
            overallReviews: extractOverallReviews(card),
            userTags: extractUserTags(card),
            dateAdded
        };
    }

    // ----------------------------------------
    // COLLECT ALL WISHLIST ITEMS
    // ----------------------------------------

    async function collectWishlist(btn, expectedCount) {
        const found = new Map();

        const container = getScrollContainer();
        const originalPosition = container.scrollTop;

        let stableAtBottom = 0;

        function scan() {
            document.querySelectorAll('[data-index]').forEach(card => {
                const item = extractCard(card);

                if (item) {
                    const existing = found.get(item.appId);

                    if (!existing) {
                        found.set(item.appId, item);
                    } else {
                        // Replace incomplete data with newly populated data.
                        for (const key of Object.keys(item)) {
                            if (
                                item[key] &&
                                item[key] !== 'Unknown' &&
                                item[key] !== 'N/A' &&
                                (
                                    !existing[key] ||
                                    existing[key] === 'Unknown' ||
                                    existing[key] === 'N/A'
                                )
                            ) {
                                existing[key] = item[key];
                            }
                        }
                    }
                }
            });
        }

        try {
            container.scrollTop = 0;
            await sleep(300);

            for (let i = 0; i < 1000; i++) {
                scan();

                btn.textContent =
                    'Reading wishlist (' + found.size +
                    (expectedCount ? '/' + expectedCount : '') +
                    ')...';

                if (
                    expectedCount > 0 &&
                    found.size >= expectedCount
                ) {
                    break;
                }

                const maxScroll =
                    container.scrollHeight - container.clientHeight;

                if (container.scrollTop >= maxScroll - 5) {
                    await sleep(400);
                    scan();

                    if (
                        container.scrollTop >=
                        container.scrollHeight -
                        container.clientHeight - 5
                    ) {
                        stableAtBottom++;
                    } else {
                        stableAtBottom = 0;
                    }

                    if (stableAtBottom >= 3) break;

                } else {
                    stableAtBottom = 0;

                    container.scrollTop = Math.min(
                        container.scrollTop +
                        Math.max(300, container.clientHeight * 0.8),
                        maxScroll
                    );

                    await sleep(250);
                }
            }

        } finally {
            container.scrollTop = originalPosition;
        }

        return Array.from(found.values());
    }

    // ----------------------------------------
    // BUILD EXPORT ROWS
    // ----------------------------------------

    function buildRows(items, priorities) {
        const rows = [
            [
                'Priority',
                'Name',
                'Current Price',
                'Discount',
                'Overall Reviews',
                'User Tags',
                'Date Added'
            ]
        ];

        for (const item of items) {
            const info = priorities.get(item.appId);

            rows.push([
                info?.priority ?? '',
                item.name,
                item.price,
                item.discount,
                item.overallReviews,
                item.userTags,
                item.dateAdded || info?.dateAdded || ''
            ]);
        }

        return rows;
    }

    // ----------------------------------------
    // CSV / CLIPBOARD FORMATTING
    // ----------------------------------------

    function escapeCsv(value) {
        const str = String(value ?? '');

        if (/[",\r\n]/.test(str)) {
            return '"' + str.replace(/"/g, '""') + '"';
        }

        return str;
    }

    function rowsToCsv(rows) {
        return rows
            .map(row => row.map(escapeCsv).join(','))
            .join('\r\n');
    }

    function rowsToTsv(rows) {
        return rows
            .map(row => row.map(value =>
                String(value ?? '')
                    .replace(/\t/g, ' ')
                    .replace(/\r?\n/g, ' ')
            ).join('\t'))
            .join('\r\n');
    }

    function downloadCsv(rows, filename) {
        const csv = rowsToCsv(rows);

        const blob = new Blob(
            ['\uFEFF', csv],
            { type: 'text/csv;charset=utf-8;' }
        );

        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');

        link.href = url;
        link.download = filename;

        document.body.appendChild(link);
        link.click();
        link.remove();

        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // ----------------------------------------
    // COPY TO CLIPBOARD
    // ----------------------------------------

    async function copyToClipboard(text) {
        // Preferred modern clipboard method.
        if (navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (err) {
                console.warn('Clipboard API failed; trying fallback.', err);
            }
        }

        // Fallback for browsers where clipboard permissions are unavailable.
        const textarea = document.createElement('textarea');

        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        textarea.style.top = '0';

        document.body.appendChild(textarea);

        textarea.focus();
        textarea.select();

        let success = false;

        try {
            success = document.execCommand('copy');
        } catch (err) {
            console.error('Clipboard fallback failed:', err);
        }

        textarea.remove();

        return success;
    }

    // ----------------------------------------
    // RESULTS WINDOW
    // ----------------------------------------

    function showResultsWindow(rows, filename, foundCount, expectedCount) {
        // Remove an existing results window, if present.
        document.getElementById('tm-wishlist-results-overlay')?.remove();

        const overlay = document.createElement('div');
        overlay.id = 'tm-wishlist-results-overlay';

        Object.assign(overlay.style, {
            position: 'fixed',
            inset: '0',
            zIndex: '1000000',
            background: 'rgba(0, 0, 0, 0.75)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
            fontFamily: 'Arial, sans-serif'
        });

        const modal = document.createElement('div');

        Object.assign(modal.style, {
            width: '100%',
            maxWidth: '460px',
            background: '#1b2838',
            color: '#c7d5e0',
            border: '1px solid #4b6478',
            borderRadius: '8px',
            padding: '24px',
            boxSizing: 'border-box',
            boxShadow: '0 12px 40px rgba(0,0,0,0.6)'
        });

        const title = document.createElement('div');
        title.textContent = 'Wishlist Scan Complete';

        Object.assign(title.style, {
            fontSize: '21px',
            fontWeight: 'bold',
            color: '#ffffff',
            marginBottom: '12px'
        });

        const summary = document.createElement('div');
        summary.textContent =
            `Found ${foundCount.toLocaleString()} wishlist items` +
            (expectedCount
                ? ` out of ${expectedCount.toLocaleString()}.`
                : '.');

        Object.assign(summary.style, {
            fontSize: '14px',
            marginBottom: '18px',
            lineHeight: '1.5'
        });

        modal.appendChild(title);
        modal.appendChild(summary);

        // Show incomplete scan warning inside the window.
        if (expectedCount > 0 && foundCount < expectedCount) {
            const warning = document.createElement('div');

            warning.textContent =
                `Warning: Only ${foundCount.toLocaleString()} of ` +
                `${expectedCount.toLocaleString()} wishlist items were found. ` +
                'Some items may have been filtered or did not load correctly.';

            Object.assign(warning.style, {
                background: '#4a3517',
                border: '1px solid #a87932',
                color: '#ffd98a',
                borderRadius: '5px',
                padding: '12px',
                fontSize: '13px',
                lineHeight: '1.5',
                marginBottom: '18px'
            });

            modal.appendChild(warning);
        }

        const buttonContainer = document.createElement('div');

        Object.assign(buttonContainer.style, {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '10px',
            marginTop: '8px'
        });

        function makeButton(label, background, color) {
            const button = document.createElement('button');

            button.textContent = label;

            Object.assign(button.style, {
                flex: '1 1 160px',
                padding: '12px 14px',
                border: 'none',
                borderRadius: '4px',
                background,
                color,
                fontSize: '14px',
                fontWeight: 'bold',
                cursor: 'pointer'
            });

            return button;
        }

        const copyButton = makeButton(
            'Copy to Clipboard',
            '#66c0f4',
            '#10202d'
        );

        const csvButton = makeButton(
            'Download CSV',
            '#5c7e10',
            '#ffffff'
        );

        buttonContainer.appendChild(copyButton);
        buttonContainer.appendChild(csvButton);

        modal.appendChild(buttonContainer);

        const status = document.createElement('div');

        Object.assign(status.style, {
            minHeight: '18px',
            marginTop: '14px',
            fontSize: '13px',
            color: '#a4d007'
        });

        modal.appendChild(status);

        const closeButton = makeButton(
            'Close',
            '#35485a',
            '#c7d5e0'
        );

        Object.assign(closeButton.style, {
            width: '100%',
            marginTop: '12px',
            flex: 'none'
        });

        closeButton.addEventListener('click', () => overlay.remove());

        copyButton.addEventListener('click', async () => {
            copyButton.disabled = true;
            copyButton.textContent = 'Copying...';

            const success = await copyToClipboard(rowsToTsv(rows));

            copyButton.disabled = false;
            copyButton.textContent = 'Copy to Clipboard';

            if (success) {
                status.textContent = 'Copied! You can now paste the results.';
            } else {
                status.textContent =
                    'Could not access the clipboard. Try downloading the CSV instead.';
                status.style.color = '#ffcc66';
            }
        });

        csvButton.addEventListener('click', () => {
            downloadCsv(rows, filename);
            status.textContent = 'CSV download started.';
        });

        modal.appendChild(closeButton);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        // Close if the user clicks the dark backdrop.
        overlay.addEventListener('click', event => {
            if (event.target === overlay) {
                overlay.remove();
            }
        });

        // Close with Escape.
        function handleEscape(event) {
            if (event.key === 'Escape') {
                overlay.remove();
                document.removeEventListener('keydown', handleEscape);
            }
        }

        document.addEventListener('keydown', handleEscape);

        // Remove the Escape listener if the modal is closed another way.
        const observer = new MutationObserver(() => {
            if (!document.body.contains(overlay)) {
                document.removeEventListener('keydown', handleEscape);
                observer.disconnect();
            }
        });

        observer.observe(document.body, {
            childList: true
        });
    }

    // ----------------------------------------
    // MAIN EXPORT / SCAN
    // ----------------------------------------

    async function runExport(btn) {
        btn.disabled = true;
        btn.style.opacity = '0.7';

        try {
            btn.textContent = 'Resolving Steam ID...';

            const steamId = await getSteamId();

            if (!steamId) {
                throw new Error('Could not resolve SteamID64.');
            }

            btn.textContent = 'Fetching wishlist information...';

            let priorityData = {
                priorities: new Map(),
                expectedCount: 0
            };

            try {
                priorityData = await getPriorities(steamId);
            } catch (e) {
                console.warn('Could not retrieve priorities:', e);
            }

            const items = await collectWishlist(
                btn,
                priorityData.expectedCount
            );

            if (!items.length) {
                throw new Error(
                    'No wishlist items found in the page.'
                );
            }

            const rows = buildRows(
                items,
                priorityData.priorities
            );

            const filename = 'wishlist_' + steamId + '.csv';

            console.log('Wishlist scan complete:', {
                exported: items.length,
                expected: priorityData.expectedCount,
                prioritiesFound: priorityData.priorities.size
            });

            // Present the choice window instead of automatically downloading.
            showResultsWindow(
                rows,
                filename,
                items.length,
                priorityData.expectedCount
            );

            btn.textContent = 'Scan Complete!';

        } catch (err) {
            console.error('Wishlist export error:', err);

            alert(
                'Wishlist scan failed:\n\n' + err.message
            );

            btn.textContent = 'Scan Failed';

        } finally {
            setTimeout(() => {
                btn.disabled = false;
                btn.style.opacity = '1';
                btn.textContent = 'Export Wishlist';
            }, 2000);
        }
    }

    // ----------------------------------------
    // BUTTON
    // ----------------------------------------

    function injectButton() {
        if (
            !document.body ||
            document.getElementById('tm-export-wishlist-btn')
        ) return;

        const btn = document.createElement('button');

        btn.id = 'tm-export-wishlist-btn';
        btn.textContent = 'Export Wishlist';

        Object.assign(btn.style, {
            position: 'fixed',
            bottom: '20px',
            right: '20px',
            zIndex: '99999',
            padding: '10px 16px',
            backgroundColor: '#1b2838',
            color: '#66c0f4',
            border: '1px solid #66c0f4',
            borderRadius: '4px',
            fontFamily: 'Arial, sans-serif',
            fontSize: '13px',
            fontWeight: 'bold',
            cursor: 'pointer',
            boxShadow: '0 4px 12px rgba(0,0,0,0.5)'
        });

        btn.addEventListener('click', () => runExport(btn));

        document.body.appendChild(btn);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', injectButton);
    } else {
        injectButton();
    }

})();
