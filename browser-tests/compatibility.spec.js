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
async function mount(page, { provider = 'chatgpt', script = 'src/extraction-engine.js', extra = '', strict = false, payload, turns, html } = {}) {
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

test('image-only failures offer a sanitized fixture and valid dark artwork is exported', async ({ page }) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90">' +
        '<rect width="90" height="90" fill="black"/><circle cx="7" cy="7" r="3" fill="white"/></svg>';
    const turns = `<div data-message-author-role="assistant" data-message-id="a"><div data-d-component="card">
        <p>Marley concert artwork</p>
        <img alt="Night concert artwork" src="data:image/svg+xml,${encodeURIComponent(svg)}">
        <img alt="Private Marley cover" src="https://images.example/private-cover.png">
        </div></div>`;
    const errors = await mount(page, { turns });
    await page.getByAltText('Night concert artwork').evaluate(image => image.decode());
    const result = await page.evaluate(async () => {
        const exported = await window.ChatExporterEngine.exportConversationFull({
            format: 'html', scroll: false, awaitStreaming: false, download: false
        });
        return exported.conversation;
    });
    expect(result.complete).toBe(true);
    expect(result.messages[0].content).toMatch(/src="data:image\/png;base64,[^"]+" alt="Night concert artwork"/);
    expect(result.imageReport.embedded).toBe(1);
    expect(result.imageReport.sourceLinks).toBe(1);

    const dialog = page.getByRole('dialog', { name: 'Export ready' });
    await expect(dialog.locator('dt').first()).toHaveText('Embedded images');
    await expect(dialog.locator('dd')).toHaveText(['1', '1', '0']);
    await expect(dialog.getByRole('textbox')).toBeHidden();
    await dialog.getByText('Technical details', { exact: true }).click();
    const report = await dialog.getByRole('textbox').inputValue();
    expect(report).toContain('Raster images embedded: 1');
    expect(report).not.toContain('ZIP');
    const downloading = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download redacted HTML fixture' }).click();
    const diagnostic = await downloadedText(await downloading);
    expect(diagnostic).toContain('Image 2 DOM (redacted)');
    expect(diagnostic).toContain('data-d-component="card"');
    expect(diagnostic).not.toMatch(/images\.example|Marley|private-cover/);
    expect(errors).toEqual([]);
});

test('a CDN image can display with HTTP 200 while the exporter must keep its source link', async ({ page }) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==', 'base64');
    const errors = await mount(page, { turns: '<div data-message-author-role="assistant"><p>Marley sleeve notes</p></div>' });
    const urls = ['front', 'back'].map(name => `https://images.openai.com/static-rsc-4/${name}?purpose=inline`);
    const exporterRequests = [];
    await page.route('https://images.openai.com/static-rsc-4/**', route => {
        if (route.request().resourceType() === 'fetch') exporterRequests.push(route.request().url());
        return route.fulfill({
            contentType: 'image/png',
            headers: { 'access-control-allow-origin': 'https://other.example' },
            body: png
        });
    });
    const result = await page.evaluate(async ({ sources, inlineSource }) => {
        const turn = document.querySelector('[data-message-author-role="assistant"]');
        const packaged = new Image();
        packaged.alt = 'Archive artwork';
        packaged.src = inlineSource;
        turn.append(packaged);
        for (const [index, source] of sources.entries()) {
            const image = new Image();
            image.alt = `Marley sleeve ${index + 1}`;
            image.src = source;
            turn.append(image);
            await image.decode();
        }
        return window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', scroll: false, awaitStreaming: false, download: false
        });
    }, { sources: urls, inlineSource: `data:image/png;base64,${png.toString('base64')}` });

    expect(result.files.map(file => file.path)).toContain('images/image-001.png');
    expect(result.conversation.imageReport.cdnReadFailures).toBe(2);
    for (const [index, url] of urls.entries()) expect(result.content).toContain(`![Marley sleeve ${index + 1}](${url})`);
    const dialog = page.getByRole('dialog', { name: 'Export ready' });
    await expect(dialog.locator('dt')).toHaveText(['Packaged image files', 'Linked images', 'Missing images']);
    await expect(dialog.locator('dd')).toHaveText(['1', '2', '0']);
    await expect(dialog.getByText(/Linked images stay in the export/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Copy report' })).toBeHidden();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toBeHidden();
    expect(exporterRequests).toEqual([urls[0]]);
    // WebKit can forward the expected access-control failure as a page error.
    expect(errors.filter(error => !error.includes('due to access control checks.'))).toEqual([]);
});

test('a late image source is packaged and the fixture preserves an unresolved image element', async ({ page }) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==', 'base64');
    const errors = await mount(page, {
        turns: `<div data-message-author-role="assistant"><p>Marley sleeve notes</p>
            <img id="late-cover" alt="Late Marley sleeve">
            <picture><source media="not all" srcset="/private-cover.png">
                <img alt="Missing Marley sleeve" loading="lazy"></picture></div>`
    });
    await page.route('https://chatgpt.com/sleeve.png', route => route.fulfill({ contentType: 'image/png', body: png }));
    const outcome = await page.evaluate(async () => {
        setTimeout(() => { document.getElementById('late-cover').dataset.src = ' /sleeve.png '; }, 60);
        const { filename, content, conversation } = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', scroll: false, awaitStreaming: false, download: false
        });
        return { filename, content, report: conversation.imageReport };
    });
    expect(outcome.filename).toMatch(/\.zip$/);
    expect(outcome.content).toContain('![Late Marley sleeve](images/image-001.png)');
    expect(outcome.content).toContain('[Image: Missing Marley sleeve]');
    expect(outcome.report).toMatchObject({ lateSources: 1, embedded: 1, unavailable: 1 });
    const dialog = page.getByRole('dialog', { name: 'Some images are missing' });
    await expect(dialog.locator('dd')).toHaveText(['1', '0', '1']);
    await dialog.getByText('Technical details', { exact: true }).click();
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download redacted HTML fixture' }).click();
    const fixture = await downloadedText(await download);
    expect(fixture).toContain('Image 2 DOM (redacted)');
    expect(fixture).toContain('<picture><source srcset=');
    expect(fixture).toContain('<img alt="xxxxxxx xxxxxx xxxxxx" loading="lazy">');
    expect(fixture).not.toMatch(/Marley|private-cover/);
    expect(errors).toEqual([]);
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

for (const format of ['markdown', 'html', 'pdf']) {
    test(`${format}: widget meaning preserves choices, checklist state, and calculator sections`, async ({ page }) => {
        const svg = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32">
            <title>Ticket sales</title><!-- <text>Ignored comment</text> -->
            <text>Adult &amp; child <tspan>tickets</tspan> &#x20AC;</text><desc><![CDATA[Prices < estimates]]></desc></svg>`);
        const turns = `<div data-message-author-role="assistant"><div data-d-component="card"><h3>Calculator</h3>
            <div data-d-component="box"><label data-d-component="label" id="visitors">Visitors</label>
                <input data-d-component="input" type="number" aria-labelledby="visitors" value="100"></div>
            <div data-d-component="grid"><div data-d-component="grid-item"><span data-d-component="caption">Revenue</span>
                <h1 data-d-component="title"><strong>€</strong><strong>120.00</strong></h1></div></div></div>
            <div data-d-component="card"><h3>Choose an album</h3>
                <button data-d-component="pressable"><p>Exodus</p><pre><code>choice first  \n\n\n    indented\nlast</code></pre></button>
                <button data-d-component="pressable" aria-pressed="true"><p>Kaya</p></button>
                <button data-d-component="button">Next question</button></div>
            <div data-d-component="card"><input data-d-component="input" type="checkbox" id="task"><label for="task">Read the notes</label>
                <label for="partial"><input type="checkbox" id="partial">Check details</label></div>
            <div data-d-component="card"><input data-d-component="input" aria-label="Annual visitors" value="48000">
                <span id="cost">Ticket cost</span><input data-d-component="input" aria-labelledby="missing cost" value="12"></div>
            <div data-d-component="grid"><div data-d-component="grid-item"><h3>Example</h3>
                <pre><code>first  \n\n\n    indented\nlast</code></pre></div></div>
            <div data-d-component="box"><img data-d-component="svg" src="${svg}"></div>
            <div data-d-component="card"><button data-d-component="pressable">Before qualification</button>
                Important qualification.<button data-d-component="pressable">After qualification</button></div></div>`;
        const errors = await mount(page, { turns, strict: true });
        const output = await page.evaluate(async format => {
            document.querySelector('input[type="number"]').value = '240';
            document.querySelector('input[type="checkbox"]').checked = true;
            document.getElementById('partial').indeterminate = true;
            const result = await window.ChatExporterEngine.exportConversationFull({ format, scroll: false,
                awaitStreaming: false, chatGptMetadata: false, notify: false, download: false, debugWidgets: true });
            return { content: result.conversation.messages[0].content, report: result.widgetDebug.report };
        }, format);
        expect(output.content).toContain('Visitors — 240');
        expect(output.content).toContain('Inputs');
        expect(output.content).toContain('Results');
        expect(output.content).toContain('€120.00');
        expect(output.content).toContain('Options');
        expect(output.content.replace(/<[^>]*>/g, '')).toContain('✓ Kaya');
        expect(output.content).toContain('Action: Next question');
        expect(output.content).toContain('[x] Read the notes');
        expect(output.content).toContain('(partially checked) Check details');
        expect(output.content).toContain('Annual visitors — 48000');
        expect(output.content).toContain('Ticket cost — 12');
        expect(output.content).toContain(format === 'markdown'
            ? 'Graphic text: Ticket sales · Adult \\& child tickets € · Prices \\< estimates'
            : 'Graphic text: Ticket sales · Adult &amp; child tickets € · Prices &lt; estimates');
        expect(output.content).not.toContain('Ignored comment');
        expect(output.content.indexOf('Before qualification')).toBeLessThan(output.content.indexOf('Important qualification.'));
        expect(output.content.indexOf('Important qualification.')).toBeLessThan(output.content.indexOf('After qualification'));
        expect(output.content).not.toContain('****');
        expect(output.report).toContain('Calculator inputs and results');
        if (format === 'markdown') {
            expect(output.content).toContain('- ✓ Kaya');
            expect(output.content).toContain('first  \n  \n  \n      indented\n  last');
            expect(output.content).toContain('choice first  \n  \n  \n      indented\n  last');
        }
        else expect(output.content).toContain('<li>');
        expect(errors).toEqual([]);
    });
}

for (const format of ['markdown', 'html', 'pdf']) {
    test(`rendered widgets in a real ${format} download`, async ({ page }) => {
        const templates = await fs.readFile(path.join(root, 'test/fixtures/chatgpt-rendered-widgets.html'), 'utf8');
        const payload = format === 'markdown' ? conversation(2) : undefined;
        if (payload) payload.mapping.n1.message.content.parts = ['Bob Marley listening figures'];
        const errors = await mount(page, {
            payload,
            turns: '<div data-message-author-role="assistant" data-message-id="m1"></div>',
            extra: templates + '<style>[data-d-component="carousel"]{display:flex;width:80px;overflow:auto}' +
                '[data-d-component="carousel-item"]{min-width:3200px}</style>'
        });
        const downloading = page.waitForEvent('download');
        const unloaded = await page.evaluate(async format => {
            const turn = document.querySelector('[data-message-author-role="assistant"]');
            for (const id of ['listening-calculator', 'listening-figures', 'career-slides', 'record-sleeves']) {
                turn.append(document.getElementById(id).content.cloneNode(true));
            }
            turn.querySelector('input').value = '48000';
            const images = [...turn.querySelectorAll('img[data-d-component="svg"]')];
            images.forEach((image, index) => {
                image.loading = 'lazy';
                image.src = 'data:image/svg+xml,' + encodeURIComponent(
                    `<svg xmlns="http://www.w3.org/2000/svg" width="${30 + index}" height="20">
                     <title>Marley concert graphic ${index + 1}</title><rect width="100%" height="100%" fill="green"/></svg>`
                );
            });
            turn.querySelectorAll('[data-d-image-frame] img').forEach(image => {
                image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            });
            const unloaded = images.filter(image => !image.naturalWidth).length;
            await window.ChatExporterEngine.exportConversationFull({
                format, scroll: false, awaitStreaming: false, chatGptMetadata: format === 'markdown', notify: false
            });
            return unloaded;
        }, format);
        expect(unloaded).toBeGreaterThan(0);
        const download = await downloading;
        const text = await downloadedText(download);
        expect(text).toContain('48000');
        expect(text).not.toContain('40000');
        expect(text).not.toContain('data:image/svg');
        expect(text).not.toContain('Next carousel items');

        if (format === 'markdown') {
            expect(text).toContain('| Three Little Birds | 25M+ |');
            expect(text).toContain('**Stored reply (may include initial widget values)**');
            const files = readZip(await fs.readFile(await download.path()));
            const graphics = [...files].filter(([name]) => name.endsWith('.png')).map(([, bytes]) => bytes.readUInt32BE(16));
            expect(graphics).toEqual([30, 31, 32, 33]);
        } else {
            await page.route('**/export.html', route => route.fulfill({ contentType: 'text/html', body: text }));
            await page.setViewportSize({ width: 920, height: 800 });
            if (format === 'pdf') await page.emulateMedia({ media: 'print' });
            await page.goto('https://chatgpt.com/export.html');
            const graphics = page.getByRole('img', { name: /Marley concert graphic/ });
            await expect(graphics).toHaveCount(4);
            const slides = page.locator('.widget-grid').filter({ hasText: 'THE WAILERS LIVE · 01' });
            await expect(slides.locator('.widget-grid-item')).toHaveCount(4);
            await expect.poll(() => graphics.evaluateAll(images => images.map(image => image.naturalWidth))).toEqual([30, 31, 32, 33]);
            const chartRow = page.getByRole('row').filter({ hasText: 'Waiting in Vain' });
            await expect(chartRow.getByRole('cell')).toHaveText('~12M');
            await expect(chartRow.locator('.widget-chart-bars > span')).toHaveAttribute('style', /width:48%/);
            const sleeves = page.locator('.widget-grid').filter({ hasText: 'Catch a Fire' });
            await expect(sleeves.locator('.widget-grid-item')).toHaveCount(9);
            await expect.poll(() => sleeves.getByRole('img').evaluateAll(images =>
                images.filter(image => image.naturalWidth === 1).length)).toBe(9);
            await expect.poll(() => sleeves.evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length)).toBe(3);
            await page.setViewportSize({ width: 300, height: 800 });
            await expect.poll(() => sleeves.evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length)).toBe(1);
        }
        expect(errors).toEqual([]);
    });
}

const runners = [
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
    for (const label of ['Export to Markdown', 'Export to PDF']) {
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
            expect(await downloadedText(await downloading)).toContain('Synthetic prompt');
            expect(errors).toEqual([]);
        });
    }
}

function conversation(count) {
    const mapping = {};
    for (let i = 0; i < count; i++) mapping[`n${i}`] = {
        parent: i ? `n${i - 1}` : null, children: i + 1 < count ? [`n${i + 1}`] : [],
        message: { id: `m${i}`, status: 'finished_successfully', author: { role: i % 2 ? 'assistant' : 'user' },
            content: { content_type: 'text', parts: [`Synthetic turn ${i}`] }, metadata: {}, create_time: 1789800000 + i }
    };
    return { current_node: `n${count - 1}`, mapping };
}

for (const format of ['markdown', 'html', 'pdf']) {
    test(`${format}: widget debugging compares recognized and unknown widgets after a successful export`, async ({ page }) => {
        const payload = conversation(4);
        payload.mapping.n1.message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        payload.mapping.n1.message.content.parts = ['<card gap={3}><title>Marley albums</title><Image src="https://private.example/art.png"/></card>'];
        const turns = `<div data-message-author-role="user" data-message-id="m0"><p>Marley archive</p></div>
            <div data-message-author-role="assistant" data-message-id="m1">
                <div data-d-component="card"><p>Exodus listening room</p>
                    <input data-d-component="input" type="number" value="1977">
                    <div data-d-component="carousel"><div data-d-component="carousel-item"><p>Album sleeve</p></div></div>
                </div>
                <img data-d-component="svg" alt="Babylon sleeve" src="${png}">
            </div>
            <div data-message-author-role="user" data-message-id="m2"><p>Another entry</p></div>
            <div data-message-author-role="assistant" data-message-id="m3">
                <div data-d-component="private-marley-layout"><p>Uprising archive</p></div>
            </div>`;
        const errors = await mount(page, { turns, payload, strict: true });
        const result = await page.evaluate(async format => {
            const options = { format, scroll: false, awaitStreaming: false, download: false };
            document.querySelector('input[data-d-component="input"]').value = '1980';
            const ordinary = await window.ChatExporterEngine.exportConversationFull({ ...options, notify: false, redactWidgetDebug: false });
            const debug = await window.ChatExporterEngine.exportConversationFull({ ...options, debugWidgets: true });
            return {
                complete: debug.conversation.complete,
                sameExport: ordinary.content === debug.content,
                hasOrdinaryReport: Boolean(ordinary.widgetDebug),
                debugReport: debug.widgetDebug.report,
                content: debug.content
            };
        }, format);
        expect(result.complete).toBe(true);
        expect(result.sameExport).toBe(true);
        expect(result.hasOrdinaryReport).toBe(false);
        expect(result.debugReport).toContain('Widgets observed: 3 in 2 turn(s)');
        expect(result.debugReport).toMatch(/exported message 2/i);
        expect(result.debugReport).toContain('Input value as text');
        expect(result.debugReport).toContain(format === 'markdown'
            ? 'Widget 1 (unknown) · No separate widget output recorded'
            : 'Widget 1 (unknown) · Content exported');
        if (format !== 'markdown') expect(result.debugReport).toContain('Carousel slides as cards');

        const dialog = page.getByRole('dialog', { name: 'Widget diagnostic report' });
        await expect(dialog.getByRole('heading', { name: 'Widget debug report' })).toBeVisible();
        await expect(dialog.getByRole('textbox')).toHaveValue(result.debugReport);
        const saving = page.waitForEvent('download');
        await dialog.getByRole('button', { name: 'Download redacted HTML fixture' }).click();
        const download = await saving;
        expect(download.suggestedFilename()).toBe('chat-exporter-widget-debug.html');
        const fixture = await downloadedText(download);
        expect(fixture).toContain('ChatGPT widget DOM');
        expect(fixture).toContain('Full exported turn');
        const outputs = [...fixture.matchAll(/<h4>Widget output<\/h4><pre>(.*?)<\/pre>/gs)].map(match => match[1]);
        expect(outputs).toHaveLength(3);
        expect(outputs[0]).toContain('0000');
        expect(outputs[1]).not.toContain('0000');
        expect(fixture).not.toContain('Generic preview');
        expect(fixture).toContain('data-d-component=&quot;unknown&quot;');
        if (format === 'markdown') {
            expect(fixture).toContain('Stored widget source for this turn');
            expect(outputs[1]).toMatch(/^!\[/);
            expect(outputs[2]).toContain('No separate widget output recorded');
            expect(fixture).toContain('<summary>Full exported turn</summary><pre>xxxxxxxxx xxxx 0');
        } else {
            expect(outputs[0]).toContain('&lt;div class=&quot;widget-grid&quot; style=&quot;--widget-columns:2&quot;&gt;');
            expect(outputs[1]).toBe('&lt;img class=&quot;exported-media&quot;&gt;');
            expect(outputs[2]).toContain('&lt;p&gt;xxxxxxxx xxxxxxx&lt;/p&gt;');
        }
        expect(fixture).not.toMatch(/Marley|Exodus|Uprising|Babylon|private\.example|1977|1980|private-marley-layout/);

        await dialog.getByRole('button', { name: 'Close' }).click();
        const unredacted = await page.evaluate(async format => {
            const result = await window.ChatExporterEngine.exportConversationFull({
                format, scroll: false, awaitStreaming: false, download: false, debugWidgets: true, redactWidgetDebug: false
            });
            return { content: result.content, report: result.widgetDebug.report };
        }, format);
        expect(unredacted.content).toBe(result.content);
        expect(unredacted.report).toContain('Fixture redaction: disabled');
        expect(unredacted.report).toContain('private-marley-layout');
        await expect(dialog.getByText('The unredacted fixture contains private conversation content, identifiers, and media URLs.')).toBeVisible();
        const savingUnredacted = page.waitForEvent('download');
        await dialog.getByRole('button', { name: 'Download unredacted HTML fixture' }).click();
        const unredactedDownload = await savingUnredacted;
        expect(unredactedDownload.suggestedFilename()).toBe('chat-exporter-widget-debug-private.html');
        const unredactedFixture = await downloadedText(unredactedDownload);
        expect(unredactedFixture).toContain('Exodus listening room');
        expect(unredactedFixture).toContain('value=&quot;1980&quot;');
        expect(unredactedFixture).toContain('Uprising archive');
        expect(unredactedFixture).toContain(png);
        if (format === 'markdown') expect(unredactedFixture).toContain('https://private.example/art.png');

        await page.route('**/export.html', route => route.fulfill({ contentType: 'text/html', body: unredactedFixture }));
        await page.goto('https://chatgpt.com/export.html');
        await expect(page.locator('.comparison pre').nth(1)).toContainText('1980');
        await expect(page.locator('img, script')).toHaveCount(0);
        expect(errors).toEqual([]);
    });
}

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
function reversedTranscript(total, widgetImages = {}, { viewportHeight = 300, renderDelay = 0 } = {}) {
    return `<!doctype html><html><head><meta charset="utf-8"><title>Reversed transcript - ChatGPT</title></head><body style="margin:0">
<main><div id="scroller" data-app-action-timeline-scroll role="presentation" style="display:flex;flex-direction:column-reverse;overflow-y:auto;height:${viewportHeight}px">
<div id="inner" style="position:relative;flex:none;height:${total * 100}px"></div></div></main>
<script>
(() => {
    const scroller = document.getElementById('scroller');
    const inner = document.getElementById('inner');
    const mounted = new Map();
    const widgetImages = ${JSON.stringify(widgetImages)};
    const loadedWidgets = new Set();
    const shiftedWidgets = new Set();
    const loadingWidgets = new Map();
    let previousTop = scroller.scrollTop;
    const render = () => {
        const forward = scroller.scrollTop > previousTop;
        previousTop = scroller.scrollTop;
        const offset = scroller.scrollTop + scroller.scrollHeight - scroller.clientHeight;
        for (let i = 0; i < ${total}; i++) {
            const graphic = widgetImages[i];
            const position = i * 100 + (shiftedWidgets.has(i) ? graphic.shiftOnRemount : 0);
            const visible = position < offset + scroller.clientHeight && position + 100 > offset;
            if (visible && forward && graphic?.loadOnForward && mounted.get(i)?.hasAttribute('data-widget-shell')) {
                mounted.get(i).remove();
                mounted.delete(i);
            }
            const shell = (graphic?.loadAfterVisible || (graphic?.loadOnForward && !forward)) && !loadedWidgets.has(i);
            if (visible && shell && graphic.loadOnForward && !graphic.showShell && !mounted.has(i)) continue;
            if (visible && !mounted.has(i)) {
                const role = i % 2 ? 'assistant' : 'user';
                const turn = document.createElement('div');
                turn.setAttribute('data-turn-key', 'turn-' + i);
                turn.style.cssText = 'position:absolute;left:0;right:0;height:100px;top:' + position + 'px';
                const unit = document.createElement('div');
                unit.setAttribute('data-chatgpt-search-unit-key', 'turn-' + i + ':' + (i % 2 ? 2 : 0) + ':' + role);
                unit.setAttribute('data-chatgpt-search-message-ids', 'm-' + i);
                const text = document.createElement('p');
                text.textContent = 'Message number ' + i + ' of the reversed transcript.';
                if (graphic && !shell) {
                    const remounted = loadedWidgets.has(i);
                    const card = document.createElement('div');
                    card.dataset.dComponent = 'card';
                    const image = document.createElement('img');
                    image.dataset.dComponent = 'svg';
                    image.alt = graphic.alt;
                    if (!graphic.loadOnRemount || remounted) {
                        image.src = 'data:image/svg+xml,' + encodeURIComponent(
                            '<svg xmlns="http://www.w3.org/2000/svg" width="' + graphic.width +
                            '" height="20"><rect width="100%" height="100%" fill="green"/></svg>'
                        );
                    }
                    loadedWidgets.add(i);
                    card.append(text);
                    if (remounted && graphic.shiftOnRemount) {
                        unit.setAttribute('data-chatgpt-search-message-ids', 'm-' + i + ' m-' + i);
                        const frame = document.createElement('figure');
                        frame.appendChild(image);
                        card.appendChild(frame);
                    } else {
                        card.appendChild(image);
                    }
                    unit.appendChild(card);
                } else if (graphic?.loadAfterVisible) {
                    turn.removeAttribute('data-turn-key');
                    unit.style.display = 'contents';
                    unit.setAttribute('data-chatgpt-search-message-ids', 'm-' + i + ' m-' + i);
                    unit.innerHTML = '<h4 hidden><span>ChatGPT said:</span><span aria-hidden="true">ChatGPT</span></h4>' +
                        '<div><div><div><div><div hidden></div><div><div data-d-direction="col"></div></div></div><div></div></div></div></div>';
                    loadingWidgets.set(i, setTimeout(() => {
                        loadingWidgets.delete(i);
                        loadedWidgets.add(i);
                        mounted.get(i).remove();
                        mounted.delete(i);
                        render();
                    }, graphic.loadAfterVisible));
                } else {
                    if (shell) {
                        turn.setAttribute('data-widget-shell', '');
                        unit.style.display = 'contents';
                    }
                    unit.appendChild(text);
                }
                turn.appendChild(unit);
                inner.appendChild(turn);
                mounted.set(i, turn);
            } else if (!visible && mounted.has(i)) {
                if (graphic?.shiftOnRemount) shiftedWidgets.add(i);
                clearTimeout(loadingWidgets.get(i));
                loadingWidgets.delete(i);
                mounted.get(i).remove();
                mounted.delete(i);
            }
        }
    };
    let timer;
    scroller.addEventListener('scroll', () => {
        if (!${renderDelay}) return render();
        clearTimeout(timer);
        timer = setTimeout(render, ${renderDelay});
    });
    render();
})();
</script></body></html>`;
}

for (const shiftOnRemount of [0, 180]) {
    test(shiftOnRemount ? 'nearby image retries recover a remounted turn after the transcript reflows'
        : 'a targeted image revisit recovers a widget image after its turn remounts', async ({ page }) => {
        const total = 18;
        const target = 9;
        const payload = conversation(total);
        for (let index = 0; index < total; index++) payload.mapping[`n${index}`].message.id = `m-${index}`;
        payload.mapping[`n${target}`].message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley sleeve notes' };
        const errors = await mount(page, {
            html: reversedTranscript(total, {
                [target]: { alt: 'Marley archive sleeve', width: 40, loadOnRemount: true, shiftOnRemount }
            }, { viewportHeight: 125 }),
            payload
        });
        const result = await page.evaluate(async () => {
            const scroller = document.getElementById('scroller');
            const initialTop = scroller.scrollTop;
            const { conversation, files } = await window.ChatExporterEngine.exportConversationFull({
                format: 'markdown', renderQuiet: 10, scrollDelay: 65, historyWait: 30,
                awaitStreaming: false, download: false, notify: false
            });
            return { messages: conversation.messages, report: conversation.imageReport, files: files.map(file => file.path),
                scrollRestored: scroller.scrollTop === initialTop };
        });
        expect(result.messages).toHaveLength(total);
        expect(result.messages[target].content).toContain('![Marley archive sleeve](data:image/png;base64,');
        expect(result.report).toMatchObject({ observed: 1, embedded: 1, unavailable: 0,
            lateSources: 1, imageSourcesRecoveredOnRevisit: 1 });
        if (shiftOnRemount) expect(result.report.imageRevisitStops).toBeGreaterThan(1);
        else expect(result.report.imageRevisitStops).toBe(1);
        expect(result.files).toContain('images/image-001.png');
        expect(result.scrollRestored).toBe(true);
        expect(errors).toEqual([]);
    });
}

test('a targeted image revisit also runs when the mounted widgets already cover the stored turns', async ({ page }) => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==', 'base64');
    const payload = conversation(2);
    payload.mapping.n1.message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
    const errors = await mount(page, { payload, turns: `
        <div id="archive" style="overflow-y:auto;height:150px" data-app-action-timeline-scroll>
            <div style="height:600px" data-message-author-role="user" data-message-id="${payload.mapping.n0.message.id}">Show the archive sleeve.</div>
            <div style="height:250px" data-message-author-role="assistant" data-message-id="${payload.mapping.n1.message.id}">
                <div data-d-component="card"><img id="sleeve" width="40" height="40" alt="Marley archive sleeve"></div>
            </div>
        </div>` });
    await page.route('https://chatgpt.com/sleeve.png', route => route.fulfill({ contentType: 'image/png', body: png }));
    const result = await page.evaluate(async () => {
        const scroller = document.getElementById('archive');
        scroller.addEventListener('scroll', () => {
            if (scroller.scrollTop > 400) document.getElementById('sleeve').src = '/sleeve.png';
        }, { once: true });
        let sweepUpdates = 0;
        const { conversation, files } = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', renderQuiet: 10, scrollDelay: 65, historyWait: 30,
            awaitStreaming: false, download: false, notify: false,
            onProgress: event => { if (event.phase === 'sweep') sweepUpdates++; }
        });
        return { report: conversation.imageReport, files: files.map(file => file.path),
            sweepUpdates, scrollRestored: scroller.scrollTop === 0 };
    });
    expect(result.sweepUpdates).toBe(0);
    expect(result.report).toMatchObject({ embedded: 1, unavailable: 0, imageRevisitStops: 1, imageSourcesRecoveredOnRevisit: 1 });
    expect(result.files).toContain('images/image-001.png');
    expect(result.scrollRestored).toBe(true);
    expect(errors).toEqual([]);
});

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

for (const scenario of ['a pinned message outside the timeline', 'a programmatically scrolling timeline',
    'an unmarked programmatically scrolling timeline', 'a delayed scroll viewport']) {
    test(`widget export finds the conversation scroller with ${scenario}`, async ({ page }) => {
        const total = 8;
        const payload = conversation(total);
        for (let index = 0; index < total; index++) payload.mapping[`n${index}`].message.id = `m-${index}`;
        payload.mapping.n3.message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        const widgetImages = { 3: { alt: 'Marley archive sleeve', width: 40 } };
        let html = reversedTranscript(total, widgetImages, { viewportHeight: 125 });
        if (scenario === 'a pinned message outside the timeline') {
            html = html.replace('<main>', '<aside><div data-message-author-role="user">Pinned preview</div></aside><main>');
        } else {
            html = html.replace('overflow-y:auto', scenario === 'a delayed scroll viewport' ? 'overflow-y:clip' : 'overflow-y:hidden');
        }
        if (scenario === 'an unmarked programmatically scrolling timeline') {
            html = html.replace(' data-app-action-timeline-scroll', '');
        }
        const errors = await mount(page, { html, payload });
        const result = await page.evaluate(async delayed => {
            const scroller = document.getElementById('scroller');
            let starts = 0;
            let sweepUpdates = 0;
            const exported = await window.ChatExporterEngine.exportConversationFull({
                format: 'markdown', renderQuiet: 10, scrollDelay: 65, historyWait: 30,
                awaitStreaming: false, download: false, notify: false,
                onProgress: event => {
                    if (delayed && event.phase === 'start' && ++starts === 2) {
                        setTimeout(() => { scroller.style.overflowY = 'auto'; }, 100);
                    }
                    if (event.phase === 'sweep') sweepUpdates++;
                }
            });
            return { complete: exported.conversation.complete, count: exported.conversation.messages.length,
                content: exported.content, missing: exported.conversation.missingWidgetSnapshots?.length ?? 0,
                sweepUpdates, restored: scroller.scrollTop === 0 };
        }, scenario === 'a delayed scroll viewport');

        expect(result.count).toBe(total);
        expect(result.sweepUpdates).toBeGreaterThan(0);
        expect(result.missing).toBe(0);
        expect(result.content).toContain('![Marley archive sleeve](images/image-001.png)');
        expect(result.complete).toBe(true);
        expect(result.restored).toBe(true);
        expect(errors).toEqual([]);
    });
}

test('signed-in Markdown downloads include images from off-screen widgets missing from the stored reply', async ({ page }) => {
    const payload = conversation(8);
    for (const [node, { message }] of Object.entries(payload.mapping)) {
        message.id = 'm-' + node.slice(1);
    }
    const widgetImages = {
        1: { alt: 'Exodus sleeve', width: 30 },
        7: { alt: 'Uprising sleeve', width: 31 }
    };
    const errors = await mount(page, { html: reversedTranscript(8, widgetImages), payload });
    await expect(page.getByAltText('Uprising sleeve')).toHaveCount(1);
    await expect(page.getByAltText('Exodus sleeve')).toHaveCount(0);

    const storedParts = payload.mapping.n1.message.content.parts;
    payload.mapping.n1.message.content.parts = ['<card gap={3}><title>Private album</title><Image src="https://private.example/cover.png"/></card>'];
    payload.mapping.n1.message.metadata.model_dil_v2 = {};
    const mountedParts = payload.mapping.n5.message.content.parts;
    payload.mapping.n5.message.content.parts = ['<card gap={3}><title>Private notes</title><Image src="https://private.example/notes.png"/></card>'];
    payload.mapping.n5.message.metadata.model_dil_v2 = {};
    await page.evaluate(async () => {
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText: async report => { window.copiedWidgetReport = report; } }
        });
        await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', scroll: false, awaitStreaming: false, download: false
        });
    });
    const dialog = page.getByRole('dialog', { name: 'Widget diagnostic report' });
    await expect(dialog.getByRole('heading', { name: 'Export incomplete' })).toBeVisible();
    await expect(dialog).toHaveCSS('border-top-width', '6px');
    const report = await dialog.getByRole('textbox').inputValue();
    expect(report).toContain('Missing widget snapshots: 2');
    expect(report).toContain('Stored branch position 2 (exported message 2): Matching turn was not reached.');
    expect(report).toContain('Stored branch position 6 (exported message 6): Matching turn was reached but no widget was visible.');
    expect(report).toContain('Reference widget DOM from the same scan (redacted)');
    expect(report).not.toContain('Exodus sleeve');
    await dialog.getByRole('button', { name: 'Copy report' }).click();
    expect(await page.evaluate(() => window.copiedWidgetReport)).toBe(report);
    const savingFixture = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download redacted HTML fixture' }).click();
    const fixture = await downloadedText(await savingFixture);
    expect(fixture).toContain('data-d-component="card"');
    expect(fixture).toContain('data-chatgpt-search-unit-key="fixture-');
    expect(fixture).toContain('<p>xxxxxxx xxxxxx 0 xx xxx xxxxxxxx xxxxxxxxxx.</p>');
    expect(fixture).toContain('src="data:image/svg+xml,');
    expect(fixture).toContain('&lt;card&gt;&lt;title&gt;xxxxxxx xxxxx&lt;/title&gt;');
    const mountedFixture = fixture.match(/<section><h2>Stored branch position 6<\/h2>(.*?)<\/section>/s)[1];
    expect(mountedFixture).toContain('<h3>Captured DOM</h3>');
    expect(mountedFixture).toContain('<h3>Stored widget source</h3><pre>&lt;card&gt;&lt;title&gt;xxxxxxx xxxxx&lt;/title&gt;');
    expect(fixture).not.toContain('Uprising sleeve');
    expect(fixture).not.toContain('Synthetic turn');
    expect(fixture).not.toContain('private.example');
    expect(fixture).not.toContain('Private notes');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    const privateDebug = await page.evaluate(async () => {
        const result = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', scroll: false, awaitStreaming: false, download: false, notify: false,
            debugWidgets: true, redactWidgetDebug: false
        });
        return result.widgetDebug;
    });
    expect(privateDebug.report).toContain('Missing widget snapshots: 2');
    expect(privateDebug.report).not.toContain('https://private.example/notes.png');
    const privateMissing = privateDebug.fixture.match(/<section><h2>Stored branch position 6<\/h2>(.*?)<\/section>/s)[1];
    expect(privateMissing).toContain('<h3>Captured DOM</h3><pre>&lt;div');
    expect(privateMissing).toContain('https://private.example/notes.png');
    expect(privateMissing).toContain('<h3>Full exported turn</h3>');

    delete payload.mapping.n1.message.metadata.model_dil_v2;
    payload.mapping.n1.message.content.parts = storedParts;
    delete payload.mapping.n5.message.metadata.model_dil_v2;
    payload.mapping.n5.message.content.parts = mountedParts;
    const downloading = page.waitForEvent('download');
    await page.evaluate(async () => {
        await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', scrollDelay: 100, historyWait: 300, awaitStreaming: false, notify: false
        });
    });
    const download = await downloading;
    const markdown = await downloadedText(download);
    const files = readZip(await fs.readFile(await download.path()));
    expect(markdown).toContain('![Exodus sleeve](images/image-001.png)');
    expect(markdown).toContain('![Uprising sleeve](images/image-002.png)');
    expect(files.get('images/image-001.png').readUInt32BE(16)).toBe(30);
    expect(files.get('images/image-002.png').readUInt32BE(16)).toBe(31);
    expect(errors).toEqual([]);
});

test('a cold widget scan revisits a short viewport and waits for delayed turns', async ({ page }) => {
    const total = 8;
    const payload = conversation(total);
    const widgetImages = {};
    for (let index = 0; index < total; index++) {
        const { message } = payload.mapping[`n${index}`];
        message.id = `m-${index}`;
        if (index % 2 === 0) continue;
        message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        widgetImages[index] = { alt: `Marley sleeve ${index}`, width: 30 + index };
    }
    const errors = await mount(page, {
        html: reversedTranscript(total, widgetImages, { viewportHeight: 90, renderDelay: 110 }),
        payload
    });
    const scanMessages = [];
    page.on('console', message => scanMessages.push(message.text()));
    await expect(page.getByAltText('Marley sleeve 7')).toHaveCount(1);
    await expect(page.getByAltText('Marley sleeve 1')).toHaveCount(0);

    const result = await page.evaluate(async () => {
        const exported = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', renderQuiet: 35, scrollDelay: 230, historyWait: 100,
            awaitStreaming: false, download: false, notify: false
        });
        return {
            complete: exported.conversation.complete,
            files: exported.files.map(file => file.path),
            content: exported.content,
            scrollTop: document.getElementById('scroller').scrollTop
        };
    });
    expect(result.complete).toBe(true);
    expect(result.files.filter(file => file.startsWith('images/'))).toHaveLength(4);
    expect(scanMessages).toContain('[Chat Exporter] Revisiting the transcript to wait for missing widget turns.');
    for (const index of [1, 3, 5, 7]) expect(result.content).toContain(`![Marley sleeve ${index}]`);
    expect(result.scrollTop).toBe(0);
    expect(errors).toEqual([]);
});

test('known widget placeholders stay on screen long enough to finish rendering', async ({ page }) => {
    const total = 12;
    const payload = conversation(total);
    const widgetImages = {};
    for (let index = 0; index < total; index++) {
        const { message } = payload.mapping[`n${index}`];
        message.id = `m-${index}`;
        if (index % 2 === 0) continue;
        message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        widgetImages[index] = {
            alt: `Marley sleeve ${index}`, width: 30 + index, loadAfterVisible: index === 5 || index === 7 ? 230 : 0
        };
    }
    const errors = await mount(page, { html: reversedTranscript(total, widgetImages, { viewportHeight: 85 }), payload });
    const result = await page.evaluate(async () => {
        let progress;
        const exported = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', renderQuiet: 10, scrollDelay: 65, historyWait: 30,
            awaitStreaming: false, download: false, notify: false,
            onProgress: event => { if (event.phase === 'done') progress = event; }
        });
        return {
            complete: exported.conversation.complete,
            files: exported.files.map(file => file.path),
            missing: exported.conversation.missingWidgetSnapshots?.map(({ branchPosition, reason }) => [branchPosition, reason]),
            directlyRevisited: progress.directlyRevisitedWidgets,
            widgetLoadingWaits: progress.widgetLoadingWaits
        };
    });
    expect(result.complete, JSON.stringify(result)).toBe(true);
    expect(result.directlyRevisited).toBeGreaterThan(0);
    expect(result.widgetLoadingWaits).toBeGreaterThan(0);
    expect(result.files.filter(file => file.startsWith('images/'))).toHaveLength(6);
    expect(errors).toEqual([]);
});

test('widget retry skips captured ranges and recovers gaps within the scroll step budget', async ({ page }) => {
    const total = 24;
    const payload = conversation(total);
    const widgetImages = {};
    for (let index = 0; index < total; index++) {
        const { message } = payload.mapping[`n${index}`];
        message.id = `m-${index}`;
        if (index % 2 === 0) continue;
        message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        widgetImages[index] = {
            alt: `Marley sleeve ${index}`, width: 30 + index, loadOnForward: [9, 11, 17].includes(index),
            showShell: index === 11
        };
    }
    const errors = await mount(page, {
        html: reversedTranscript(total, widgetImages, { viewportHeight: 140 }),
        payload
    });
    const result = await page.evaluate(async () => {
        let progress;
        const realNow = performance.now.bind(performance);
        let advance = 0;
        Object.defineProperty(performance, 'now', { value: () => realNow() + advance });
        const exported = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', renderQuiet: 30, scrollDelay: 100, historyWait: 60, maxScrollSteps: 32,
            awaitStreaming: false, download: false, notify: false,
            onProgress: event => {
                // Nine widgets are available on the first pass. Simulate the
                // default wall-clock limit just after the retry recovers one.
                if (event.phase === 'sweep' && event.messages === 10) advance = 120000;
                if (event.phase === 'done') progress = event;
            }
        });
        return {
            complete: exported.conversation.complete,
            content: exported.content,
            targetedRanges: progress.targetedWidgetRanges,
            directlyRevisited: progress.directlyRevisitedWidgets,
            extraTime: progress.widgetRecoveryGrace,
            retrySteps: progress.widgetRetrySteps,
            missing: exported.conversation.missingWidgetSnapshots?.map(({ branchPosition, reason }) => [branchPosition, reason])
        };
    });
    expect(result.complete, JSON.stringify({
        missing: result.missing, direct: result.directlyRevisited, ranges: result.targetedRanges, steps: result.retrySteps
    })).toBe(true);
    expect(result.targetedRanges).toBe(2);
    expect(result.directlyRevisited).toBe(1);
    expect(result.extraTime).toBe(15000);
    expect(result.retrySteps).toBeLessThan(12);
    expect(result.content).toContain('![Marley sleeve 9]');
    expect(result.content).toContain('![Marley sleeve 11]');
    expect(result.content).toContain('![Marley sleeve 17]');
    expect(errors).toEqual([]);
});

test('an unresolved oldest widget leaves scroll steps for a targeted retry later in the transcript', async ({ page }) => {
    const total = 24;
    const target = 15;
    const payload = conversation(total);
    const widgetImages = {};
    for (let index = 0; index < total; index++) {
        const { message } = payload.mapping[`n${index}`];
        message.id = `m-${index}`;
        if (index % 2 === 0) continue;
        message.metadata.model_dil_v2 = { fallbackMarkdown: 'Stored Marley album notes' };
        if (index !== 1) widgetImages[index] = {
            alt: `Marley sleeve ${index}`, width: 30 + index, loadOnForward: index === target
        };
    }
    const errors = await mount(page, {
        html: reversedTranscript(total, widgetImages, { viewportHeight: 140 }),
        payload
    });
    const result = await page.evaluate(async () => {
        const { conversation } = await window.ChatExporterEngine.exportConversationFull({
            format: 'markdown', renderQuiet: 15, scrollDelay: 65, historyWait: 30, maxScrollSteps: 32,
            awaitStreaming: false, download: false, notify: false
        });
        return {
            messages: conversation.messages.map(message => message.content),
            missing: conversation.missingWidgetSnapshots?.map(issue => issue.branchPosition),
            scan: conversation.widgetScanEvidence,
            restored: document.getElementById('scroller').scrollTop === 0
        };
    });
    expect(result.messages).toHaveLength(total);
    expect(result.messages[target]).toContain(`![Marley sleeve ${target}]`);
    expect(result.missing).toEqual([2]);
    expect(result.scan.olderHistoryRetry).toBe(true);
    expect(result.scan.targetedWidgetRanges).toBeGreaterThan(0);
    expect(result.restored).toBe(true);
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
