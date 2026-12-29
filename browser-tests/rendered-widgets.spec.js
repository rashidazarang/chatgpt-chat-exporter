const { test, expect } = require('@playwright/test');
const path = require('node:path');
const fs = require('node:fs/promises');
const { readZip } = require('../test-support/read-zip');

const encode = xml => 'data:image/svg+xml,' + encodeURIComponent(xml);
const shape = width => '<svg xmlns="http://www.w3.org/2000/svg" width="' + width +
    '" height="17"><path fill="green" d="M0 0 h40 v17 H0z"/></svg>';

async function mount(page, body, size = 0, widgets = []) {
    const unexpected = [];
    const mapping = {};
    for (let i = 0; i < size; i++) {
        mapping[i] = {
            parent: i ? String(i - 1) : null,
            children: i + 1 < size ? [String(i + 1)] : [],
            message: {
                id: 'id-' + i, author: { role: i % 2 ? 'assistant' : 'user' }, recipient: 'all',
                content: { content_type: 'text', parts: ['Stored reply ' + i] },
                metadata: widgets.includes(i) ? { model_dil_v2: { fallbackMarkdown: 'Stored caption ' + i } } : {}
            }
        };
    }
    page.on('pageerror', error => unexpected.push(error.message));
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === 'https://chatgpt.com') {
            if (route.request().isNavigationRequest()) return route.fulfill({
                contentType: 'text/html',
                headers: { 'content-security-policy': "script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'" },
                body: '<!doctype html><meta charset="utf-8"><title>Sample gallery</title><main>' + body + '</main>' +
                    '<script src="/pdf.js"></script><script src="/engine.js"></script>'
            });
            if (url.pathname === '/engine.js') return route.fulfill({
                path: path.join(__dirname, '../src/extraction-engine.js'), contentType: 'text/javascript'
            });
            if (url.pathname === '/pdf.js') return route.fulfill({
                body: (await fs.readFile(path.join(__dirname, '../src/archive-pdf.js'), 'utf8'))
                    .replace('module.exports = renderArchivePdf;', ''), contentType: 'text/javascript'
            });
            if (url.pathname === '/api/auth/session') return route.fulfill({ json: { accessToken: 'fake' } });
            if (url.pathname === '/backend-api/conversation/gallery') return route.fulfill({
                json: { current_node: String(size - 1), mapping }
            });
        }
        unexpected.push(url.href);
        return route.abort();
    });
    await page.goto('https://chatgpt.com/' + (size ? 'c/gallery' : '?temporary-chat=true'));
    return unexpected;
}

test('a downloaded ZIP holds local PNGs made from static SVG geometry, plus accessible labels', async ({ page }) => {
    const guarded = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 17" onload="bad()">' +
        '<title>Annual growth</title><script>bad()</script><image href="https://invalid.example/track"/>' +
        '<style>rect{fill:url(https://invalid.example/color)}</style>' +
        '<rect width="41" height="17" fill="#028844"/><!-- <text>Ignore</text> -->' +
        '<text y="14">42 &amp; <tspan>rising</tspan></text><desc><![CDATA[42 < 55]]></desc></svg>';
    const unexpected = await mount(page, '<div data-message-author-role="assistant" data-message-id="id-1">' +
        '<div data-d-component="card"><h2>Visual summary</h2>' +
        '<img alt="Growth" data-d-component="svg" src="' + encode(guarded) + '">' +
        '<div data-d-component="carousel"><div data-d-component="carousel-item">' + shape(33) + '</div>' +
        '<div data-d-component="carousel-item"><img loading="lazy" src="data:image/svg+xml;base64,' +
        Buffer.from(shape(34)).toString('base64') + '"></div></div></div></div>', 2, [1]);
    const download = page.waitForEvent('download');
    const result = await page.evaluate(async () => {
        const root = document.querySelector('main');
        const original = root.outerHTML;
        const output = await ChatExporterEngine.exportConversationFull({
            format: 'zip', scroll: false, notify: false, awaitStreaming: false
        });
        return { content: output.content, unchanged: root.outerHTML === original };
    });
    const files = readZip(await fs.readFile(await (await download).path()));
    const pngs = [...files].filter(([name]) => name.endsWith('.png')).map(([, bytes]) => bytes);
    expect(pngs.map(bytes => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)])).toEqual([[41, 17], [33, 17], [34, 17]]);
    expect(result.content).toContain('![Growth](images/image-001.png)');
    expect(result.content).toContain('Graphic text: Annual growth · 42 \\& rising · 42 \\< 55');
    expect(result.content).not.toContain('Ignore');
    expect(result.content).not.toMatch(/svg\+xml|script|invalid\.example|bad\(|<svg/);
    expect(result.unchanged).toBe(true);
    expect(JSON.parse(files.get('conversation.json')).complete).toBe(true);
    expect(unexpected).toEqual([]);
});

test('pixel limits preserve a text equivalent and flag the unavailable graphic', async ({ page }) => {
    const unexpected = await mount(page, '<div data-message-author-role="assistant"><div data-d-component="card">' +
        '<img alt="Scale" src="' + encode(shape(72).replace('<path', '<title>Scale label</title><path')) + '"></div></div>');
    const result = await page.evaluate(async () => {
        const { content, files } = await ChatExporterEngine.exportConversationFull({
            format: 'zip', scroll: false, download: false, notify: false, awaitStreaming: false,
            chatGptMetadata: false, maxCanvasPixels: 8
        });
        return { content, names: files.map(file => file.path), snapshot: JSON.parse(files.find(file => file.path === 'conversation.json').data) };
    });
    expect(result.content).toContain('Graphic text: Scale label');
    expect(result.snapshot.complete).toBe(false);
    expect(result.names).toContain('missing-files.txt');
    expect(result.names.join(' ')).not.toContain('.png');
    expect(unexpected).toEqual([]);
});

test('short reversed timelines recover late placeholders, reflowed images and forward-only turns', async ({ page }) => {
    const unexpected = await mount(page,
        '<section data-app-action-timeline-scroll style="display:flex;flex-direction:column-reverse;height:95px;overflow-y:auto">' +
        '<div style="position:relative;flex:none;height:1800px"></div></section>', 18, [3, 9, 15]);
    await page.evaluate(() => {
        const container = document.querySelector('section');
        const track = container.firstElementChild;
        let previous = 0;
        let remount = false;
        const draw = () => {
            const forward = container.scrollTop > previous;
            previous = container.scrollTop;
            for (let i = 0; i < 18; i++) {
                const top = 100 * i + (i === 9 && remount ? 170 : 0);
                const start = container.scrollTop + 1705;
                const previousTurn = document.getElementById(String(i));
                if (top > start + 95 || top + 100 < start) {
                    if (previousTurn && i === 9) remount = true;
                    previousTurn?.remove();
                    continue;
                }
                if (previousTurn || (i === 3 && !forward)) continue;
                const turn = document.createElement('div');
                turn.id = String(i);
                turn.dataset.chatgptSearchMessageIds = 'id-' + i;
                turn.dataset.chatgptSearchUnitKey = 'example:' + (i % 2 ? 'assistant' : 'user');
                turn.style.cssText = 'position:absolute;height:100px;top:' + top + 'px';
                track.append(turn);
                turn.textContent = 'On screen ' + i;
                if (![3, 9, 15].includes(i)) continue;
                const fill = () => {
                    const card = document.createElement('div');
                    card.dataset.dComponent = 'card';
                    const img = document.createElement('img');
                    img.alt = 'Summary ' + i;
                    if (i !== 9 || remount) img.src = 'data:image/svg+xml,' + encodeURIComponent(
                        '<svg width="' + (30 + i) + '" height="20"><rect width="100%" height="100%" fill="green"/></svg>');
                    card.append(img);
                    turn.replaceChildren(card);
                };
                if (i === 15) {
                    const shell = document.createElement('div');
                    shell.dataset.dDirection = 'col';
                    turn.append(shell);
                    setTimeout(fill, 230);
                } else fill();
            }
        };
        container.addEventListener('scroll', draw);
        draw();
    });
    const result = await page.evaluate(async () => {
        const { content, conversation, files } = await ChatExporterEngine.exportConversationFull({
            format: 'markdown', scrollDelay: 90, renderQuiet: 35, debugWidgets: true, historyWait: 45, maxScrollSteps: 40,
            notify: false, download: false, awaitStreaming: false
        });
        return { content, complete: conversation.complete, stats: conversation.widgetDiagnostics, scan: conversation.widgetScanEvidence,
            images: files.filter(file => file.path.endsWith('.png')).length, restored: document.querySelector('section').scrollTop === 0 };
    });
    expect(result.content).toContain('![Summary 3](images/image-001.png)');
    expect(result.content).toContain('![Summary 9](images/image-002.png)');
    expect(result.content).toContain('![Summary 15](images/image-003.png)');
    expect(result.complete).toBe(true);
    expect(result.images).toBe(3);
    expect(result.stats.lateSources).toBe(1);
    expect(result.scan.widgetLoadingWaits).toBeGreaterThan(0);
    expect(result.scan.widgetRetrySteps).toBeGreaterThan(0);
    expect(result.restored).toBe(true);
    expect(unexpected).toEqual([]);
});

test('a mounted gallery reveals another virtualized gallery without widget metadata in the stored replies', async ({ page }) => {
    const unexpected = await mount(page, '<section data-app-action-timeline-scroll style="height:150px;overflow:auto">' +
        '<div style="height:780px"></div></section>', 4);
    const result = await page.evaluate(async () => {
        const section = document.querySelector('section');
        const draw = () => {
            const i = section.scrollTop > 350 ? 3 : 1;
            const turn = document.createElement('div');
            turn.dataset.messageId = 'id-' + i;
            turn.dataset.messageAuthorRole = 'assistant';
            const card = document.createElement('div');
            card.dataset.dComponent = 'card';
            const image = document.createElement('img');
            image.alt = 'Gallery ' + i;
            image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg width="' + (i + 50) +
                '" height="18"><rect width="100%" height="100%" fill="teal"/></svg>');
            card.append(image);
            turn.append(card);
            section.firstElementChild.replaceChildren(turn);
        };
        section.scrollTop = 630;
        section.addEventListener('scroll', draw);
        draw();
        const { content, files } = await ChatExporterEngine.exportConversationFull({
            format: 'markdown', download: false, notify: false, renderQuiet: 50, scrollDelay: 90, awaitStreaming: false
        });
        return { content, images: files.filter(file => file.path.endsWith('.png')).length, offset: section.scrollTop };
    });
    expect(result.content).toContain('![Gallery 1](images/image-001.png)');
    expect(result.content).toContain('![Gallery 3](images/image-002.png)');
    expect(result.images).toBe(2);
    expect(result.offset).toBe(630);
    expect(unexpected).toEqual([]);
});
