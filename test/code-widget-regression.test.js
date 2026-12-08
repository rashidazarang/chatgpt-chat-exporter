// Synthetic regression fixtures for issue #57; no private conversation data.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

const multiline = '```cmd\nset TARGET=example\necho %TARGET%\n```';
const singleline = '```javascript\nconsole.log("hello");\n```';
const citation = '\uE200cite\uE202turn0search0\uE201';
const unresolved = '\uE200cite\uE202turn0search1\uE201';

for (const withFallback of [true, false]) {
    test(`code widgets survive payload export (fallback=${withFallback}, #57)`, async t => {
        const answer = ['Before code.', multiline, 'Between blocks.', singleline,
            `After code. ${citation} ${unresolved}`].join('\n\n');
        const metadata = {
            content_references: [
                { type: 'client_defined_widget', matched_text: multiline },
                { type: 'client_defined_widget', matched_text: singleline },
                { matched_text: ' ' },
                { matched_text: citation, items: [{ title: 'Example', url: 'https://example.com/' }] },
                { matched_text: unresolved }
            ]
        };
        if (withFallback) metadata.model_dil_v2 = { fallbackMarkdown: answer };
        const payload = {
            current_node: 'n1',
            mapping: {
                n0: { parent: null, children: ['n1'], message: {
                    id: 'm0', author: { role: 'user' }, recipient: 'all',
                    content: { content_type: 'text', parts: ['Show code.'] }, metadata: {}
                } },
                n1: { parent: 'n0', children: [], message: {
                    id: 'm1', author: { role: 'assistant' }, recipient: 'all',
                    content: { content_type: 'text', parts: [answer] }, metadata
                } }
            }
        };
        const dom = new JSDOM('<title>Code widgets</title><main></main>', {
            url: 'https://chatgpt.com/c/code-widgets'
        });
        t.after(() => dom.window.close());
        const json = (body, status = 200) => ({ ok: status === 200, status,
            headers: new Headers({ 'content-type': 'application/json' }), json: async () => body });
        dom.window.fetch = async url => {
            if (url === '/api/auth/session') return json({ accessToken: 'fixture-token' });
            if (url.startsWith('/backend-api/conversation/')) return json(payload);
            return json({}, 404);
        };
        const result = await engine.extractConversationFull({
            document: dom.window.document, provider: 'chatgpt', format: 'markdown',
            awaitStreaming: false, includeReasoning: false
        });
        assert.equal(result.source, 'payload');
        assert.equal(result.messages.length, 2);
        const body = result.messages[1].content;
        assert.ok(body.includes(multiline), body);
        assert.ok(body.includes(singleline), body);
        assert.ok(body.indexOf(multiline) < body.indexOf(singleline));
        assert.ok(body.includes('Between blocks.'));
        assert.ok(body.includes('[Example](https://example.com/)'));
        assert.ok(!body.includes(unresolved));
        assert.doesNotMatch(body, /[\uE200-\uE20F]/);
    });
}

test('ChatGPT code scrollports become fenced code, not inline code (#57)', t => {
    const dom = new JSDOM(`<main>
        <p>Before <code>inline</code>.</p>
        <div class="chatgpt-code-scrollport"><code data-language="cmd">set TARGET=example\necho %TARGET%</code></div>
        <p>Between blocks.</p>
        <div class="chatgpt-code-scrollport"><code data-language="javascript">console.log("hello");</code></div>
        <p>After code.</p>
    </main>`);
    t.after(() => dom.window.close());
    const content = engine.internals.serializeMessageContent(dom.window.document.querySelector('main'), 'markdown');
    assert.ok(content.includes(multiline), content);
    assert.ok(content.includes(singleline), content);
    assert.ok(content.includes('`inline`'), content);
    assert.ok(content.indexOf(multiline) < content.indexOf(singleline));
    assert.ok(content.includes('Between blocks.'));
});
