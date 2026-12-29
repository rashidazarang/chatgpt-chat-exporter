const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { readZip } = require('../test-support/read-zip');
const root = path.resolve(__dirname, '..');
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==';
const answer = `<h2>Compatibility fixture</h2><p>OK</p>
    <pre><code class="language-javascript">console.log("hello");</code></pre>
    <table><thead><tr><th>Item</th><th>Value</th></tr></thead><tbody><tr><td>Price</td><td>$10</td></tr></tbody></table>
    <span data-math="x^2 + y^2 = z^2"><span class="katex">formula</span></span>
    <p><a href="https://example.com">Example source</a></p>`;

function fixture(provider, extra = '', turnsOverride) {
    const user = `<p>Synthetic prompt 👍</p><button aria-label="Preview image"><img alt="Fixture image" src="${png}"></button>`;
    const turns = provider === 'gemini'
        ? `<user-query><div class="query-text">${user}</div></user-query><model-response><message-content>${answer}</message-content></model-response><user-query><div class="query-text">OK</div></user-query>`
        : `<section data-testid="conversation-turn-1"><div data-message-author-role="user" data-message-id="u">${user}</div></section>
           <section data-testid="conversation-turn-2"><div data-message-author-role="assistant" data-message-id="a">${answer}</div></section>
           <section data-testid="conversation-turn-3"><div data-message-author-role="user" data-message-id="r">OK</div></section>`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>Compatibility fixture${provider === 'gemini' ? ' - Google Gemini' : ''}</title></head><body><main>${turnsOverride ?? turns}</main>${extra}<script src="/__bundle.js"></script></body></html>`;
}

// Every request is intercepted: CI has no provider account, live chat, or token.
async function mount(page, { provider = 'chatgpt', script = 'src/extraction-engine.js', extra = '', strict = false, payload, turns, html, files = false } = {}) {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const body = html
        ? html.replace('</body>', `${extra}<script src="/__bundle.js"></script></body>`)
        : fixture(provider, extra, turns);
    const bundle = await fs.readFile(path.join(root, script), 'utf8');
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/__bundle.js') return route.fulfill({ contentType: 'application/javascript', body: bundle });
        if (url.pathname === '/api/auth/session') return route.fulfill({ json: { accessToken: 'synthetic-fixture-token' } });
        if (files && url.pathname === '/backend-api/files/download/file-data') {
            return route.fulfill({ contentType: 'text/csv', body: 'id,name\n1,Ada' });
        }
        if (files && url.pathname.endsWith('/interpreter/download')) {
            if (url.searchParams.get('message_id') !== 'm1' || url.searchParams.get('sandbox_path') !== '/mnt/data/report.txt') {
                return route.fulfill({ status: 404 });
            }
            return route.fulfill({ json: { download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file-1&sig=signature-value' } });
        }
        if (files && url.pathname === '/backend-api/estuary/content') return route.fulfill({ contentType: 'text/plain', body: 'Report contents' });
        if (url.pathname.startsWith('/backend-api/conversation/') && payload) return route.fulfill({ json: payload });
        if (route.request().isNavigationRequest() && url.pathname !== '/export.html') {
            return route.fulfill({ contentType: 'text/html', body, headers: strict ? {
                'content-security-policy': "script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'"
            } : {} });
        }
        return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(provider === 'gemini' ? 'https://gemini.google.com/app/fixture'
        : payload ? 'https://chatgpt.com/c/fixture' : 'https://chatgpt.com/?temporary-chat=true');
    return errors;
}

async function downloadedText(download) {
    expect(await download.failure()).toBeNull();
    if (download.suggestedFilename().endsWith('.zip')) {
        const files = readZip(await fs.readFile(await download.path()));
        const markdown = [...files].find(([name]) => name.endsWith('.md'));
        expect(markdown).toBeTruthy();
        return markdown[1].toString('utf8');
    }
    return fs.readFile(await download.path(), 'utf8');
}

for (const provider of ['chatgpt', 'gemini']) {
    for (const format of ['markdown', 'html', 'pdf']) {
        test(`${provider} ${format}: real download preserves rich content, images, math and repeated turns`, async ({ page }) => {
            const errors = await mount(page, { provider });
            const downloading = page.waitForEvent('download');
            const result = await page.evaluate(async ({ provider, format }) => {
                const output = await window.ChatExporterEngine.exportConversationFull({
                    provider, format, scroll: false, awaitStreaming: false, chatGptMetadata: false, notify: false
                });
                return { count: output.conversation.messages.length, complete: output.conversation.complete, content: output.content };
            }, { provider, format });
            const download = await downloading;
            const text = await downloadedText(download);
            expect(text).toBe(result.content);
            expect(result.count).toBe(3);
            expect(result.complete).toBe(true);
            expect(download.suggestedFilename()).toMatch(format === 'markdown' ? /\.zip$/ : /\.html$/);
            for (const expected of ['Synthetic prompt', '👍', 'console.log', 'Price', 'x^2 + y^2 = z^2', 'https://example.com']) expect(text).toContain(expected);
            if (format === 'markdown') {
                const files = readZip(await fs.readFile(await download.path()));
                expect(files.size).toBe(2);
                expect(files.get('images/image-001.png')).toEqual(Buffer.from(png.split(',')[1], 'base64'));
                expect(text).toContain('![Fixture image](images/image-001.png)');
                expect(text).not.toContain('data:image');
            }
            if (format !== 'markdown') {
                expect(text).toContain('data:image/png');
                await page.route('**/export.html', route => route.fulfill({ contentType: 'text/html', body: text }));
                await page.goto('https://chatgpt.com/export.html');
                await expect(page.locator('table')).toHaveCount(1);
                await expect(page.locator('img.exported-media')).toHaveCount(1);
                await expect.poll(() => page.locator('img.exported-media').evaluate(image => image.naturalWidth)).toBe(1);
                await expect(page.locator('script')).toHaveCount(0);
            }
            expect(errors).toEqual([]);
        });
    }
}

test('only decoded images are packaged when lazy sources arrive late or never load', async ({ page }) => {
    await mount(page, {
        turns: '<div data-message-author-role="assistant"><p>Cover art</p><img id="cover" alt="Cover"><img alt="Back cover" width="90" height="40"></div>'
    });
    const bytes = Buffer.from(png.split(',')[1], 'base64');
    await page.route('https://chatgpt.com/cover.png', route => route.fulfill({ contentType: 'image/png', body: bytes }));
    const result = await page.evaluate(async () => {
        setTimeout(() => { document.getElementById('cover').dataset.src = '/cover.png'; }, 60);
        const { files, content, conversation } = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', chatGptMetadata: false, scroll: false, awaitStreaming: false, notify: false, download: false
        });
        return { images: files.filter(item => item.path.startsWith('images/')).map(item => Array.from(item.data)),
            content, report: conversation.imageReport };
    });
    expect(result.images).toEqual([Array.from(bytes)]);
    expect(result.content).toContain('[Image: Back cover]');
    expect(result.report).toMatchObject({ lateSources: 1, embedded: 1, unavailable: 1 });
});

test('text-only Markdown still downloads a plain file', async ({ page }) => {
    const errors = await mount(page, { turns: '<div data-message-author-role="user">Text only 👍</div>' });
    const downloading = page.waitForEvent('download');
    await page.evaluate(() => window.ChatExporterEngine.exportConversationFull({
        format: 'markdown', scroll: false, awaitStreaming: false, chatGptMetadata: false, notify: false
    }));
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/\.md$/);
    expect(await downloadedText(download)).toContain('Text only 👍');
    expect(errors).toEqual([]);
});

const runners = [
    ['chatgpt-zip', 'exporter-zip.js'],
    ['chatgpt-markdown', 'exporter-markdown.js'], ['chatgpt-html', 'exporter-html.js'],
    ['chatgpt-pdf', 'exporter-pdf.js'], ['gemini-markdown', 'gemini-exporter-markdown.js']
];
for (const [id, script] of runners) {
    test(`${id}: shipped console bundle downloads`, async ({ page }) => {
        const downloading = page.waitForEvent('download');
        const errors = await mount(page, { provider: id.startsWith('gemini') ? 'gemini' : 'chatgpt', script });
        const text = await downloadedText(await downloading);
        expect(text).toContain('Synthetic prompt');
        expect(text).toContain('Compatibility fixture');
        expect(errors).toEqual([]);
    });
    test(`${id}: full bookmarklet URL executes without replacing the page`, async ({ page }) => {
        const uri = (await fs.readFile(path.join(root, 'public/bookmarklets', `${id}.txt`), 'utf8')).trim();
        const errors = await mount(page, { provider: id.startsWith('gemini') ? 'gemini' : 'chatgpt',
            extra: `<a id="bookmark" href="${uri.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">Run bookmarklet</a>` });
        const downloading = page.waitForEvent('download');
        await page.locator('#bookmark').click();
        expect(await downloadedText(await downloading)).toContain('Synthetic prompt');
        await expect(page.locator('#bookmark')).toHaveText('Run bookmarklet');
        expect(errors).toEqual([]);
    });
}

for (const script of ['chatgpt-markdown-exporter.user.js', 'chatgpt-pdf-exporter.user.js']) {
    test(`${script}: temporary chat header offers an export-only menu and yields to native Share`, async ({ page }) => {
        const errors = await mount(page, {
            script, strict: true,
            extra: `<header><div data-app-shell-main-titlebar><div data-app-shell-header-obstacle>
                <div class="pointer-events-auto"><span><button disabled>Save chat</button></span></div>
            </div></div></header>`
        });
        const header = page.locator('header .pointer-events-auto');
        const launcher = header.getByRole('button', { name: 'Export', exact: true });
        await launcher.click();
        const menu = page.getByRole('menu', { name: 'Conversation export options' });
        await expect(menu.getByRole('menuitem')).toHaveText(['Export all (.zip)', 'Export to Markdown', 'Export to PDF']);
        const downloading = page.waitForEvent('download');
        await menu.getByText('Export all (.zip)', { exact: true }).click();
        const files = readZip(await fs.readFile(await (await downloading).path()));
        expect(JSON.parse(files.get('conversation.json').toString()).messages).toHaveLength(3);
        await launcher.click();
        await header.evaluate(group => {
            const share = document.createElement('button');
            share.setAttribute('data-testid', 'share-chat-button');
            share.textContent = 'Compartir';
            group.append(share);
        });
        await expect(launcher).toHaveCount(0);
        await expect(menu).toHaveCount(0);
        await header.getByText('Compartir').click();
        await expect(menu.getByText('Share…', { exact: true })).toBeVisible();
        expect(errors).toEqual([]);
    });

    for (const label of ['Export all (.zip)', 'Export to Markdown', 'Export to PDF']) {
        test(`${script}: ${label} without Share under strict CSP and Trusted Types`, async ({ page, browserName }) => {
            const errors = await mount(page, { script, strict: true });
            if (browserName === 'chromium') {
                expect(await page.evaluate(() => {
                    try { new DOMParser().parseFromString('<svg/>', 'image/svg+xml'); return false; }
                    catch (error) { return error instanceof TypeError; }
                })).toBe(true);
            }
            await expect(page.locator('#chat-exporter-launcher svg')).toBeVisible();
            await page.locator('#chat-exporter-launcher').click();
            await expect(page.locator('#chat-exporter-share-menu svg')).toHaveCount(3);
            const downloading = page.waitForEvent('download');
            await page.getByRole('menuitem', { name: label, exact: true }).click();
            const download = await downloading;
            expect(await downloadedText(download)).toContain('Synthetic prompt');
            if (label === 'Export all (.zip)') {
                expect(download.suggestedFilename()).toMatch(/\.zip$/);
                const files = readZip(await fs.readFile(await download.path()));
                const pdf = [...files].find(([name]) => name.endsWith('.pdf'));
                expect(pdf?.[1].subarray(0, 5).toString()).toBe('%PDF-');
                expect(files.get('images/image-001.png')).toEqual(Buffer.from(png.split(',')[1], 'base64'));
            }
            expect(errors).toEqual([]);
        });
    }
}

test('userscript native conversation menu downloads a ZIP even for text-only chats', async ({ page }) => {
    const errors = await mount(page, {
        script: 'chatgpt-markdown-exporter.user.js',
        turns: '<div data-message-author-role="user">Text only 👍</div>',
        extra: `<div role="menu">
            <button role="menuitem" data-testid="share-chat-menu-item" aria-label="Compartir">Compartir</button>
        </div>`
    });
    const downloading = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export all (.zip)', exact: true }).click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    expect(await downloadedText(download)).toContain('Text only 👍');
    expect(errors).toEqual([]);
});

function conversation(count) {
    const mapping = {};
    for (let i = 0; i < count; i++) mapping[`n${i}`] = {
        parent: i ? `n${i - 1}` : null, children: i + 1 < count ? [`n${i + 1}`] : [],
        message: { id: `m${i}`, status: 'finished_successfully', author: { role: i % 2 ? 'assistant' : 'user' },
            content: { content_type: 'text', parts: [`Synthetic turn ${i}`] }, metadata: {}, create_time: 1789800000 + i }
    };
    return { current_node: `n${count - 1}`, mapping };
}

test('ZIP runner packages a stored chat with uploads, generated files and an expired attachment', async ({ page }) => {
    const payload = conversation(1243);
    payload.mapping.n0.message.metadata.attachments = [
        { id: 'file-data', name: 'input.csv', mime_type: 'text/csv' },
        { id: 'file-gone', name: 'expired.docx' }
    ];
    payload.mapping.n1.message.content.parts.push('[Report](sandbox:/mnt/data/report.txt)');
    const downloading = page.waitForEvent('download');
    const errors = await mount(page, { payload, script: 'exporter-zip.js', strict: true, files: true });
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    const bytes = await fs.readFile(await download.path());
    const files = readZip(bytes);
    expect(files.get('files/001-input.csv').toString()).toBe('id,name\n1,Ada');
    expect(files.get('files/002-report.txt').toString()).toBe('Report contents');
    expect(files.get('missing-files.txt').toString()).toContain('expired.docx');
    const log = JSON.parse(files.get('conversation.json'));
    expect(log.messages).toHaveLength(1243);
    expect(log.messages[1].content).toContain('[Report](files/002-report.txt)');
    expect(log.messages.at(-1).content).toContain('Synthetic turn 1242');
    const pdf = [...files].find(([path]) => path.endsWith('.pdf'))[1].toString('latin1');
    expect(pdf).toContain('Synthetic turn 1242');
    expect(bytes.toString()).not.toMatch(/synthetic-fixture-token|signature-value/);
    expect(errors).toEqual([]);
});

test('1,243-message payload preserves every turn, order and timestamps without scrolling', async ({ page }) => {
    await mount(page, { payload: conversation(1243) });
    const result = await page.evaluate(async () => {
        const value = await window.ChatExporterEngine.extractConversationFull({ provider: 'chatgpt', format: 'markdown' });
        return { source: value.source, complete: value.complete, messages: value.messages.map(m => ({ content: m.content, timestamp: m.timestampIso })) };
    });
    expect(result.source).toBe('payload');
    expect(result.complete).toBe(true);
    expect(result.messages).toHaveLength(1243);
    result.messages.forEach((message, index) => {
        expect(message.content).toBe(`Synthetic turn ${index}`);
        expect(message.timestamp).toBe(new Date((1789800000 + index) * 1000).toISOString());
    });
});

for (const format of ['markdown', 'html', 'pdf']) {
    test(`${format}: app-backed research report recovers independently of an iframe`, async ({ page }) => {
        const payload = conversation(2);
        payload.mapping.n1.message = { id: 'research', author: { role: 'tool', name: 'research' },
            content: { content_type: 'text', parts: [] }, metadata: { chatgpt_sdk: { widget_state: { report_message: {
                id: 'report', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['# Synthetic research\n\nVerified report body.'] }, metadata: {}
            } } } } };
        await mount(page, { payload, turns: '<div data-message-author-role="user" data-message-id="m0">Synthetic turn 0</div>' });
        const result = await page.evaluate(async format => window.ChatExporterEngine.extractConversationFull({
            provider: 'chatgpt', format, scroll: false, awaitStreaming: false
        }), format);
        expect(result.messages.some(message => message.content.includes('Verified report body.'))).toBe(true);
        expect(result.unresolvedReports).toBe(0);
        expect(result.messages).toHaveLength(2);
        expect(result.complete).toBe(true);
    });
}

// ChatGPT's second transcript layout, as served live on 2026-09-25: turns are
// li[data-message-role], prompts sit inside buttons, sources are buttons
// carrying JSON. Nothing in it matched before v1.2.0.
const transcript2026 = () => fs.readFile(path.join(root, 'test/fixtures/chatgpt-transcript-2026.html'), 'utf8');

for (const format of ['markdown', 'html', 'pdf']) {
    test(`chatgpt 2026 transcript ${format}: every turn, prompt and source is exported`, async ({ page }) => {
        const errors = await mount(page, { html: await transcript2026() });
        const result = await page.evaluate(async format => {
            const output = await window.ChatExporterEngine.exportConversationFull({
                provider: 'chatgpt', format, awaitStreaming: false, download: false, notify: false
            });
            return { count: output.conversation.messages.length, complete: output.conversation.complete, content: output.content };
        }, format);
        expect(result.count).toBe(6);
        expect(result.complete).toBe(true);
        for (const expected of ['Hi! How can I help?', 'keep this indent', 'print(', 'Official Node.js releases', 'References']) expect(result.content).toContain(expected);
        expect(result.content).not.toContain('said:');
        if (format === 'markdown') {
            expect(result.content).toContain('### **You**\n\nHi\n');
            expect(result.content).toContain('```python');
            expect(result.content).toContain('$$a+b$$');
        }
        expect(errors).toEqual([]);
    });
}

// Signed-in ChatGPT scrolls its transcript in a flex-direction: column-reverse
// container (verified live 2026-09-27): scrollTop is 0 at the newest turn and
// negative above it, in every engine. A virtualizer mounts one screenful.
function reversedTranscript(total) {
    return `<!doctype html><html><head><meta charset="utf-8"><title>Reversed transcript - ChatGPT</title></head><body style="margin:0">
<main><div id="scroller" data-app-action-timeline-scroll role="presentation" style="display:flex;flex-direction:column-reverse;overflow-y:auto;height:300px">
<div id="inner" style="position:relative;flex:none;height:${total * 100}px"></div></div></main>
<script>
(() => {
    const scroller = document.getElementById('scroller');
    const inner = document.getElementById('inner');
    const mounted = new Map();
    const render = () => {
        const offset = scroller.scrollTop + scroller.scrollHeight - scroller.clientHeight;
        for (let i = 0; i < ${total}; i++) {
            const visible = i * 100 < offset + scroller.clientHeight && i * 100 + 100 > offset;
            if (visible && !mounted.has(i)) {
                const role = i % 2 ? 'assistant' : 'user';
                const turn = document.createElement('div');
                turn.setAttribute('data-turn-key', 'turn-' + i);
                turn.style.cssText = 'position:absolute;left:0;right:0;height:100px;top:' + i * 100 + 'px';
                const unit = document.createElement('div');
                unit.setAttribute('data-chatgpt-search-unit-key', 'turn-' + i + ':' + (i % 2 ? 2 : 0) + ':' + role);
                unit.setAttribute('data-chatgpt-search-message-ids', 'm-' + i);
                const text = document.createElement('p');
                text.textContent = 'Message number ' + i + ' of the reversed transcript.';
                unit.appendChild(text);
                turn.appendChild(unit);
                inner.appendChild(turn);
                mounted.set(i, turn);
            } else if (!visible && mounted.has(i)) {
                mounted.get(i).remove();
                mounted.delete(i);
            }
        }
    };
    scroller.addEventListener('scroll', render);
    render();
})();
</script></body></html>`;
}

test('signed-in ChatGPT: a sweep reads a column-reverse transcript from its oldest turn', async ({ page }) => {
    const total = 40;
    const errors = await mount(page, { html: reversedTranscript(total) });
    const result = await page.evaluate(async () => {
        const scroller = document.getElementById('scroller');
        const before = scroller.scrollTop;
        const mountedAtStart = document.querySelectorAll('[data-turn-key]').length;
        const output = await window.ChatExporterEngine.extractConversationFull({
            provider: 'chatgpt', format: 'markdown', scrollDelay: 80, historyWait: 300, awaitStreaming: false, chatGptMetadata: false
        });
        return { before, mountedAtStart, after: scroller.scrollTop, complete: output.complete,
            senders: output.messages.map(message => message.senderType),
            order: output.messages.map(message => Number((message.content.match(/Message number (\d+)/) || [])[1])) };
    });
    expect(result.before).toBe(0);
    expect(result.mountedAtStart).toBeLessThan(total);
    expect(result.order).toEqual(Array.from({ length: total }, (unused, index) => index));
    expect(result.senders).toEqual(Array.from({ length: total }, (unused, index) => index % 2 ? 'assistant' : 'user'));
    expect(result.complete).toBe(true);
    expect(result.after).toBe(0);
    expect(errors).toEqual([]);
});

test('chatgpt 2026 transcript: the userscript launcher exports it under strict CSP', async ({ page }) => {
    const errors = await mount(page, { html: await transcript2026(), script: 'chatgpt-markdown-exporter.user.js', strict: true });
    await expect(page.locator('#chat-exporter-launcher')).toBeVisible();
    await page.locator('#chat-exporter-launcher').click();
    const downloading = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: 'Export to Markdown', exact: true }).click();
    const text = await downloadedText(await downloading);
    expect(text).toContain('### **You**\n\nHi\n');
    expect(text).toContain('[Official Node.js releases](https://nodejs.org/en/about/previous-releases)');
    expect(errors).toEqual([]);
});
