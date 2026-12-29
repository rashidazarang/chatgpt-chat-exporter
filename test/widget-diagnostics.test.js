const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

function setup(t, body) {
    const dom = new JSDOM('<title>SecretTitle</title><main>' + body + '</main>', {
        url: 'https://chatgpt.com/c/secret-conversation', pretendToBeVisual: true
    });
    t.after(() => dom.window.close());
    return {
        document: dom.window.document, chatGptMetadata: false, awaitStreaming: false,
        download: false, scroll: false, notify: false
    };
}

const turn = '<div data-message-author-role="user">UnrelatedPrompt</div>' +
    '<div data-message-author-role="assistant" data-message-id="private-turn"><p>OutsideWidget</p>' +
    '<div data-d-component="card" id="SecretId" class="SecretClass" onclick="secretClick()">' +
    '<a href="https://private.example/link?signature=fixtur3">SecretLabel</a>' +
    '<p>Token Bearer privateKey234</p>' +
    '<input type="password" value="SecretPassword"><input type="number" value="581275">' +
    '<input type="text" value="!#*!|!#"><img alt="SecretPicture" src="data:image/png;base64,iVBORw0KGgo=">' +
    '<input autocomplete="one-time-code" value="062135"><textarea>SecretTextarea</textarea>' +
    '<span role="checkbox" aria-checked="true" aria-label="SecretTask"></span>' +
    '<span role="slider" aria-valuetext="SecretChoice" aria-valuenow="874982" data-mark="secretMark"></span>' +
    '<div hidden data-d-component="carousel">HiddenText</div><script>javascript:secretScript()</script>' +
    '</div><div data-d-component="secret-component">Confidential</div></div>' +
    '<aside data-d-component="grid">OtherCard</aside>';

const privateContent = /secret|unrelated|outsidewidget|private|fixtur3|confidential|othercard|hiddentext|581275|062135|874982|https?:|blob:|data:image|iVBORw|!#\*|javascript:|signed|Bearer/i;

for (const format of ['markdown', 'html', 'pdf', 'zip']) {
    test(format + ' debug reports show redacted structural evidence without altering the export', async t => {
        const options = { ...setup(t, turn), format };
        const normal = await engine.exportConversationFull(options);
        const debug = await engine.exportConversationFull({ ...options, debugWidgets: true, redactWidgetDebug: false });
        assert.equal(debug.content, normal.content);
        assert.equal(normal.widgetDebug, undefined);
        assert.equal(normal.conversation.widgetDiagnostics, undefined);
        assert.equal(debug.files.some(file => /diagnostic|debug/.test(file.path)), false);
        assert.doesNotMatch(debug.content, /Widget diagnostic report/);
        assert.equal(options.document.querySelector('dialog'), null);
        const { report, fixture } = debug.widgetDebug;
        assert.match(report, /Fixture redaction: enabled/);
        assert.match(report, /card, unknown/);
        assert.doesNotMatch(report + fixture, privateContent);
        const parsed = new JSDOM(fixture);
        t.after(() => parsed.window.close());
        const doc = parsed.window.document;
        assert.match(doc.querySelector('meta[http-equiv]').content, /default-src 'none'/);
        assert.equal(doc.querySelector('script, a, textarea, input, iframe, svg, [src], [onclick], [href]'), null);
        const articles = doc.querySelectorAll('article');
        assert.equal(articles.length, 2);
        const [dom, output] = articles[0].querySelectorAll('pre');
        assert.match(dom.textContent, /data-d-component="card"/);
        assert.match(dom.textContent, /role="checkbox" aria-checked="true"/);
        assert.match(dom.textContent, /aria-valuetext="xxx" data-mark/);
        assert.doesNotMatch(dom.textContent, /value=|password|carousel/);
        assert.ok(output.textContent.includes('xxx'));
        assert.match(articles[1].textContent, /data-d-component="unknown"/);
    });
}

test('the diagnostic dialog copies only the safe report and downloads only on explicit request', async t => {
    const options = { ...setup(t, turn), notify: true, debugWidgets: true };
    const doc = options.document;
    const win = doc.defaultView;
    const copied = [], downloads = [];
    Object.defineProperty(win.navigator, 'clipboard', { value: { writeText: text => copied.push(text) } });
    win.Blob = Blob;
    win.URL.createObjectURL = blob => { downloads.push(blob); return 'blob:fixture'; };
    win.URL.revokeObjectURL = () => {};
    win.HTMLAnchorElement.prototype.click = function () { downloads.at(-1).filename = this.download; };
    const result = engine.exportConversation(options);
    const dialog = doc.querySelector('dialog[open]');
    assert.equal(dialog.getAttribute('aria-label'), 'Widget diagnostic report');
    assert.doesNotMatch(dialog.textContent, privateContent);
    assert.deepEqual(copied, []);
    assert.deepEqual(downloads, []);
    const [copy, save, close] = dialog.querySelectorAll('button');
    copy.click();
    assert.deepEqual(copied, [result.widgetDebug.report]);
    save.click();
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].filename, 'chat-exporter-widget-debug.html');
    assert.equal(await downloads[0].text(), result.widgetDebug.fixture);
    close.click();
    assert.equal(dialog.isConnected, false);
});

test('a missing snapshot offers a redacted stored-source outline automatically, without a second alert', async t => {
    const options = { ...setup(t, ''), notify: true, chatGptMetadata: true };
    const win = options.document.defaultView;
    let alerted = false;
    win.alert = () => { alerted = true; };
    const source = '<card gap={3}><title>SecretSeries</title><Image src="https://private.example/image"/></card>';
    win.fetch = async url => url === '/api/auth/session' ? Response.json({ accessToken: 'secret-session' }) :
        Response.json({ current_node: 'a', mapping: {
            a: { parent: null, children: [], message: { id: 'private-turn', author: { role: 'assistant' },
                content: { content_type: 'text', parts: [source] },
                metadata: { model_dil_v2: { fallbackMarkdown: 'SecretSummary' } } } }
        } });
    const result = await engine.exportConversationFull(options);
    assert.equal(result.conversation.complete, false);
    assert.match(result.content, /SecretSummary/);
    assert.equal(alerted, false);
    assert.match(result.widgetDebug.report, /Missing widget snapshots: 1/);
    assert.match(result.widgetDebug.fixture, /&lt;card&gt;&lt;title&gt;/);
    assert.doesNotMatch(result.widgetDebug.fixture, privateContent);
    const dialog = options.document.querySelector('dialog[open]');
    dialog.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(dialog.isConnected, false);
});

test('an unresolved lazy image alone offers a fixture, even with clipboard access denied', async t => {
    const options = setup(t, '<div data-message-author-role="assistant" data-message-id="private-turn">' +
        '<div data-d-component="card"><p>SecretCard</p><picture>' +
        '<source type="image/avif"><img loading="lazy" alt="SecretLabel"></picture></div></div>');
    const doc = options.document;
    Object.defineProperty(doc.defaultView.navigator, 'clipboard', {
        value: { writeText: async () => { throw new Error('private clipboard failure'); } }
    });
    const silent = await engine.exportConversationFull(options);
    assert.match(silent.widgetDebug.report, /Images unavailable: 1/);
    assert.match(silent.widgetDebug.fixture, /picture.*source.*img.*loading=/);
    assert.equal(doc.querySelector('dialog'), null);
    const result = await engine.exportConversationFull({ ...options, notify: true });
    const dialog = doc.querySelector('dialog[open]');
    dialog.querySelector('button').click();
    await Promise.resolve();
    const field = dialog.querySelector('textarea');
    assert.equal(field.value, result.widgetDebug.report);
    assert.equal(field.selectionStart, 0);
    assert.equal(field.selectionEnd, field.value.length);
    assert.doesNotMatch(result.widgetDebug.fixture + dialog.textContent, privateContent);
});
