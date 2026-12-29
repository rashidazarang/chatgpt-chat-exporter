const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');
const { readZip } = require('../test-support/read-zip');

const render = engine.internals.renderDilSource;

test('interface parsing preserves email addresses and prose while stripping computed bindings (#47, #54)', () => {
    const contacts = 'Contact <box@example.com>, <box.office@example.com> or <box/team@example.com>.';
    const source = '<box gap={2}><text>' + contacts + ' { state.label }{ \tstate.name }' +
        '{ word } $x_{i}$ `{ state.value }`</text></box>';
    assert.equal(render(source), contacts + ' { word } $x_{i}$ `{ state.value }`');
    assert.equal(render('<table><colgroup><col></colgroup></table>'), '<table><colgroup><col></colgroup></table>');
});

test('interface code fences require the full opening run and preserve literal tags (#54)', () => {
    const opening = '~'.repeat(257);
    const block = [opening, opening.slice(1), '<box>sample</box>', opening].join('\n');
    assert.equal(render('<box gap={1}>\n' + block + '\n</box>'), block);
});

test('interface code preserves trailing spaces and reads braced string literals without running expressions (#48, #54)', () => {
    assert.equal(render('<CodeBlock lang="text">\n  ABC  \n  </CodeBlock>'), '```text\nABC  \n```');
    const samples = [
        '<CodeBlock lang="js" code={`line1\\nline2  `}/>',
        '<CodeBlock lang="js" code={ "line1\\nline2  " }/>',
        '<CodeBlock lang="js" content={\'line1\\nline2  \'}/>'
    ];
    for (const sample of samples) assert.equal(render(sample), '```js\nline1\nline2  \n```');
    for (const expression of ['getCode()', '"x" + hidden + "y"', '`dynamic ${hidden}`']) {
        assert.equal(render('<CodeBlock code={' + expression + '}/>'), '[Code block unavailable]');
    }
});

function reply(t, parts, fallbackMarkdown) {
    const { window } = new JSDOM('<title>Files</title>', { url: 'https://chatgpt.com/c/fixture' });
    t.after(() => window.close());
    const message = { id: 'answer', author: { role: 'assistant' },
        content: { content_type: 'multimodal_text', parts },
        metadata: { model_dil_v2: { fallbackMarkdown } } };
    const requests = [];
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==', 'base64');
    window.fetch = async path => {
        if (path === '/api/auth/session') return Response.json({ accessToken: 'synthetic' });
        if (path === '/backend-api/conversation/fixture') return Response.json({
            current_node: 'a', mapping: { a: { parent: null, children: [], message } }
        });
        const url = new URL(path, window.location.href);
        requests.push(url);
        if (url.pathname.endsWith('/file_picture')) return new Response(png, { headers: { 'content-type': 'image/png' } });
        if (url.pathname.endsWith('/file-data')) return new Response('a,b\n1,2\n');
        if (url.searchParams.get('sandbox_path') === '/mnt/data/Book (1).xlsx') return new Response('workbook bytes');
        return new Response(null, { status: 404 });
    };
    return { png, requests, options: { document: window.document, scroll: false, download: false, notify: false } };
}

test('readable fallback keeps source-only links, captioned images and files inside the ZIP (#54)', async t => {
    const raw = [
        '<box gap={2}>[Open](sandbox:/mnt/data/Book%20(1).xlsx)',
        '`[example](sandbox:/mnt/data/inline.txt)`',
        '<CodeBlock lang="md">[example](sandbox:/mnt/data/code.txt)</CodeBlock>',
        '~~~md', '[example](sandbox:/mnt/data/fence.txt)', '~~~', '</box>'
    ].join('\n');
    const { png, requests, options } = reply(t, [
        raw,
        { text: 'hidden caption', content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_picture' },
        { content: 'hidden data', file_id: 'file-data', filename: 'report.csv', mime_type: 'text/csv' }
    ], 'Your files are ready.');
    const result = await engine.exportConversationFull({ ...options, format: 'zip' });
    const files = readZip(Buffer.concat(engine.internals.createZip(result.files)));
    assert.equal(requests.length, 3);
    assert.equal(requests.find(url => url.searchParams.has('sandbox_path')).searchParams.get('message_id'), 'answer');
    assert.deepEqual(files.get('images/image-001.png'), png);
    assert.equal(files.get('files/001-Book (1).xlsx').toString(), 'workbook bytes');
    assert.equal(files.get('files/002-report.csv').toString(), 'a,b\n1,2\n');
    const log = JSON.parse(files.get('conversation.json'));
    assert.equal(log.complete, true);
    assert.equal(log.messages[0].attachments.length, 3);
    assert.match(result.content, /Your files are ready\./);
    assert.match(result.content, /files\/001-Book%20%281%29.xlsx/);
    assert.doesNotMatch(result.content, /hidden|sandbox:|example|<box/);
});

test('fallback Markdown keeps missing downloads and recognizes an equivalent encoded destination', async t => {
    const original = '[A](sandbox:/mnt/data/Book%20(1).xlsx) [B](sandbox:/mnt/data/Book)';
    const { options, requests } = reply(t, [original], '[Saved](sandbox:/mnt/data/Book%20%281%29.xlsx)');
    const result = await engine.exportConversationFull({ ...options, format: 'markdown' });
    assert.match(result.content, /\[Book\]\(sandbox:\/mnt\/data\/Book\)/);
    assert.equal(result.content.match(/sandbox:/g).length, 2);
    assert.equal(requests.length, 0);
});
