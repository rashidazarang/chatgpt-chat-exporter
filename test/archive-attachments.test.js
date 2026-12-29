const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

async function archive(t, { attachments = [], answer = 'Done', cards = '' }) {
    const dom = new JSDOM(
        '<main><div data-message-id="u" data-message-author-role="user">Save these' + cards + '</div>' +
        '<div data-message-id="a" data-message-author-role="assistant">Done</div></main>',
        { url: 'https://chatgpt.com/c/fixture' }
    );
    t.after(() => dom.window.close());
    const requests = [];
    dom.window.fetch = async input => {
        if (input === '/api/auth/session') return Response.json({ accessToken: 'fixture' });
        if (input === '/backend-api/conversation/fixture') return Response.json({
            current_node: 'a',
            mapping: {
                u: { parent: null, children: ['a'], message: {
                    id: 'u', author: { role: 'user' }, content: { content_type: 'text', parts: ['Save these'] },
                    metadata: { attachments }
                } },
                a: { parent: 'u', children: [], message: {
                    id: 'a', author: { role: 'assistant' }, content: { content_type: 'text', parts: [answer] }, metadata: {}
                } }
            }
        });
        const url = new URL(input, dom.window.location.href);
        const file = url.searchParams.get('sandbox_path') || url.pathname.split('/').pop();
        requests.push(file);
        return new Response(file);
    };
    const result = await engine.exportConversationFull({
        document: dom.window.document, format: 'zip', download: false, notify: false,
        sourceFromPayload: !cards, scroll: false, awaitStreaming: false
    });
    return { ...result, requests, entries: result.files.filter(file => file.path.startsWith('files/')) };
}

test('long ASCII and Unicode attachment names retain their extension within the ZIP component limit', async t => {
    const { entries } = await archive(t, { attachments: [
        { id: 'file-a', name: 'a'.repeat(161) + '.pdf' },
        { id: 'file-b', name: '📗'.repeat(100) + '.xlsx' },
        { id: 'file-c', name: 'x'.repeat(155) + '📂more.txt' }
    ] });
    assert.equal(entries.length, 3);
    for (const [index, { path }] of entries.entries()) {
        assert.ok(path.endsWith(['.pdf', '.xlsx', '.txt'][index]));
        assert.ok(Buffer.byteLength(path.slice('files/'.length)) <= 255);
        assert.ok(!path.includes('\uFFFD'));
    }
});

test('quoted titles with parentheses and escaped quotes stay outside the sandbox path', async t => {
    const titles = ['"Title ) one"', "'Title ( two'", '"Say \\"hi )\\" now"', "'It\\'s ) fine'"];
    const link = (path, title) => '[p](' + path + ' ' + title + ')';
    const answer = titles.map(title => link('sandbox:/mnt/data/p.txt', title)).join('\n');
    const { content, requests } = await archive(t, { answer });
    assert.deepEqual(requests, ['/mnt/data/p.txt']);
    for (const title of titles) assert.ok(content.includes(link('files/001-p.txt', title)));
});

test('a same-name page file survives enrichment and a library alias is downloaded only once', async t => {
    const { entries, requests, missingFiles } = await archive(t, {
        attachments: [{ id: 'file-stored', library_file_id: 'library-id', name: 'same.csv' }],
        cards: '<span data-file-id="file-page" data-testid="file-card">same.csv</span>' +
            '<span data-file-id="library-id" data-testid="file-card">other name.csv</span>'
    });
    assert.deepEqual(requests, ['file-stored', 'file-page']);
    assert.deepEqual(entries.map(file => file.path), ['files/001-same.csv', 'files/002-same.csv']);
    assert.deepEqual(entries.map(file => Buffer.from(file.data).toString()), requests);
    assert.deepEqual(missingFiles, []);
});
