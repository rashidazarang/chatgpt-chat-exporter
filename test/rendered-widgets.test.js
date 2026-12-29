const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==';
function page(t, markup, source = '', metadata = {}) {
    const dom = new JSDOM('<title>Private title</title><main>' + markup + '</main>', {
        pretendToBeVisual: true, url: 'https://chatgpt.com/c/private-id'
    });
    t.after(() => dom.window.close());
    const message = { author: { role: 'assistant' }, id: 'reply', recipient: 'all', metadata,
        content: { content_type: 'text', parts: [source] } };
    const record = { current_node: 'node', mapping: { node: { parent: null, children: [], message } } };
    dom.window.fetch = async url => url === '/api/auth/session' ? Response.json({ accessToken: 'fake' }) : Response.json(record);
    return { document: dom.window.document, scroll: false, awaitStreaming: false, download: false, notify: false };
}

const turn = body => '<div data-message-author-role="assistant" data-message-id="reply">' + body + '</div>';

test('widget bookkeeping never removes repeated code blocks, even beside a genuine citation', async t => {
    const code = '```sql\n  select 42;\n```';
    const marker = '\ue200cite\ue202search1\ue201';
    const source = code + '\n\nSee this' + marker + '\n\n' + code;
    const references = [
        { type: 'client_defined_widget', matched_text: code, items: [{ url: 'https://invalid.example/widget' }] },
        { type: 'non_web_reference', matched_text: 'select 42;' },
        { type: 'grouped_webpages', matched_text: marker, items: [{ title: 'Docs', url: 'https://example.org/sql' }] }
    ];
    for (const metadata of [{}, { model_dil_v2: { fallbackMarkdown: source } }]) {
        const options = page(t, '', source, { content_references: references, ...metadata });
        const result = await engine.exportConversationFull({ ...options, format: 'zip' });
        assert.equal(result.content.split(code).length, 3);
        assert.match(result.content, /\[Docs\]\(https:\/\/example\.org\/sql\)/);
        assert.doesNotMatch(result.content, /invalid\.example|search1/);
        assert.equal(result.conversation.complete, true);
        assert.ok(!('widgetDiagnostics' in result.conversation));
    }
});

test('standalone scrollport code keeps its language, whitespace and nested fence without changing inline code', t => {
    const options = page(t, turn('<p>See <code data-language="js">x()</code></p>' +
        '<div class="chatgpt-code-scrollport"><code data-language="Python" class="hljs">a = "```"\n  b()  \n\n\nend</code></div>'));
    const result = engine.extractConversation(options).messages[0].content;
    assert.match(result, /See `x\(\)`/);
    assert.ok(result.includes('````python\na = "```"\n  b()  \n\n\nend\n````'), result);
    const html = engine.extractConversation({ ...options, format: 'html' }).messages[0].content;
    assert.match(html, /<pre><code class="language-python">/);
});

const row = (name, value, width) => '<div data-d-component="box"><div data-d-component="row"><p>' +
    name + '</p><div data-d-component="spacer"></div><p><b>' + value + '</b></p></div>' +
    '<div data-d-component="box"><div data-d-component="box" style="height:8px;width:' + width + '%"></div></div></div>';
const chart = '<div data-d-component="card"><span data-d-component="caption">Output by zone</span>' +
    row('North', '12 kWh', 60) + row('South', '20 kWh', 100) + '</div>';
const widgets = chart +
    '<div data-d-component="grid"><div data-d-component="grid-item"><label>Price <input type="number" value="8"></label></div>' +
    '<div data-d-component="grid-item"><input type="checkbox" checked> Include delivery</div></div>' +
    '<div data-d-component="carousel"><div data-d-component="carousel-item"><img alt="Map" src="data:image/png;base64,' + png + '"></div>' +
    '<div data-d-component="carousel-item"><svg><title>Monthly usage</title><text>January</text><text>33</text></svg></div></div>' +
    '<div data-d-component="custom-private-value"><span role="slider" aria-valuenow="62" aria-label="Capacity"></span>' +
    '<button data-d-component="pressable" aria-pressed="true">Premium</button>' +
    '<input type="hidden" value="HIDDEN"><input type="password" value="SECRET"><p hidden>IGNORE</p></div>';

test('live controls, charts, images and accessible SVG labels reach the ZIP with a count-only diagnostic', async t => {
    const options = page(t, '<div data-message-author-role="assistant" data-message-id="different">' +
        '<div data-d-component="card">Different turn</div></div>' + turn(widgets), 'Original title');
    options.document.querySelector('input[type=number]').value = '701.15';
    options.document.querySelector('input[type=checkbox]').indeterminate = true;
    const result = await engine.exportConversationFull({ ...options, format: 'zip', debugWidgets: true });
    assert.match(result.content, /\| North \| 12 kWh \|\n\| South \| 20 kWh \|/);
    assert.match(result.content, /Price\s+701\.15/);
    assert.match(result.content, /\[-\]\s+Include delivery/);
    assert.match(result.content, /Capacity: 62/);
    assert.match(result.content, /✓ Premium/);
    assert.match(result.content, /Monthly usage · January · 33/);
    assert.match(result.content, /!\[Map\]\(images\/image-001\.png\)/);
    assert.match(result.content, /\*\*Stored reply\*\*\n\nOriginal title/);
    assert.doesNotMatch(result.content, /HIDDEN|SECRET|IGNORE|Different turn/);
    assert.deepEqual(result.conversation.widgetDiagnostics, { widgets: 4, controls: 3, unknown: 1, unresolved: 0 });
    assert.equal(result.files.some(f => /debug|diagnostic/.test(f.path)), false);
    assert.ok(options.document.querySelector('button[aria-pressed]'), 'the live page was left intact');
    const normal = await engine.exportConversationFull({ ...options, format: 'zip' });
    assert.equal(result.content, normal.content);
});

test('HTML and PDF-ready widgets retain responsive layouts and measured bars without copying input HTML', t => {
    const options = page(t, turn(widgets));
    for (const format of ['html', 'pdf']) {
        const text = engine.extractConversation({ ...options, format }).messages[0].content;
        assert.match(text, /class="widget-grid"/);
        assert.match(text, /class="widget-carousel-item"/);
        assert.match(text, /<td>12 kWh <meter min="0" max="100" value="60"/);
        assert.match(text, /Monthly usage/);
        assert.doesNotMatch(text, /<input|<button|<svg|SECRET|HIDDEN|IGNORE|custom-private-value/);
    }
});

const source = '<card gap={3}><title>Chart</title><Image src="https://example.org/never-fetch"/></card>';
const stored = { model_dil_v2: { fallbackMarkdown: 'Stored title' } };
test('a late widget is revisited without giving up the stored reply', async t => {
    const options = page(t, turn('<span>Loading</span>'), source, stored);
    setTimeout(() => { options.document.querySelector('[data-message-id]').innerHTML = chart; }, 5);
    const result = await engine.exportConversationFull({ ...options, scrollDelay: 100, debugWidgets: true });
    assert.match(result.content, /North/);
    assert.match(result.content, /Stored title/);
    assert.equal(result.conversation.complete, true);
});

test('an unavailable rendered card retains the stored text and marks the export incomplete', async t => {
    const options = page(t, '', source, stored);
    const result = await engine.exportConversationFull({ ...options, format: 'zip', debugWidgets: true });
    assert.equal(result.conversation.widgetDiagnostics.unresolved, 1);
    assert.equal(result.conversation.complete, false);
    assert.match(result.content, /interactive reply snapshot/);
    assert.match(result.content, /Stored title/);
    assert.equal(JSON.parse(result.files.find(f => f.path === 'conversation.json').data).complete, false);
});

test('the widget pass reaches an off-screen signed-in component and restores the viewport', async t => {
    const other = '<div data-message-author-role="user" data-message-id="other">Unrelated</div>';
    const options = page(t, other, source, stored);
    const main = options.document.querySelector('main');
    main.style.overflowY = 'auto';
    let top = 700;
    const moves = [];
    Object.defineProperties(main, {
        scrollHeight: { value: 1000 },
        clientHeight: { value: 300 },
        scrollTop: {
            get: () => top,
            set(value) {
                top = Math.max(0, Math.min(700, value));
                moves.push(top);
                main.innerHTML = top === 225
                    ? '<div data-chatgpt-search-message-ids="reply reply" data-chatgpt-search-unit-key="unit:assistant">' + widgets + '</div>'
                    : other;
            }
        }
    });
    const result = await engine.exportConversationFull({ ...options, format: 'zip', scroll: true, scrollDelay: 2, renderQuiet: 1 });
    assert.match(result.content, /North/);
    assert.match(result.content, /Stored title/);
    assert.doesNotMatch(result.content, /Unrelated/);
    assert.ok(result.files.some(file => file.path === 'images/image-001.png'));
    assert.equal(result.conversation.complete, true);
    assert.ok(moves.includes(225));
    assert.equal(top, 700);
});

test('hidden widget ancestors and unrelated forms cannot add live values to exports', t => {
    const markup = '<span hidden><div data-d-component="card"><input type="number" value="901"></div></span>' +
        '<input type="number" value="902"><div data-d-component="card"><span>Visible</span>' +
        '<input type="text" autocomplete="one-time-code" value="903"><input type="password" role="checkbox" value="904"></div>';
    const options = page(t, turn(markup));
    const conversation = engine.extractConversation({ ...options, debugWidgets: true });
    assert.equal(conversation.messages[0].content, 'Visible');
    assert.deepEqual(conversation.widgetDiagnostics, { widgets: 1, controls: 0, unknown: 0, unresolved: 0 });
});
