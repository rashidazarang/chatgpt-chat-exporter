const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');
const overlay = require('../src/progress-overlay');

const source = bytes => 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');
const image = bytes => '![Chart](<' + source(bytes) + '> "caption")';
async function archive(t, texts, limits, unfinished = false) {
    const { window } = new JSDOM('<title>Budget</title><main></main>', { url: 'https://chatgpt.com/c/budget' });
    t.after(() => window.close());
    const mapping = {};
    texts.forEach((text, i) => {
        mapping[i] = { parent: i ? String(i - 1) : null, children: i < texts.length - 1 ? [String(i + 1)] : [],
            message: { id: 'm' + i, author: { role: i % 2 ? 'assistant' : 'user' },
                status: unfinished && i === texts.length - 1 ? 'in_progress' : 'finished_successfully',
                content: { content_type: 'text', parts: [text] },
                metadata: { attachments: i ? [] : [{ id: 'file-small', name: 'note.txt' }] } }
        };
    });
    const decoded = [], events = [];
    window.atob = value => { decoded.push(value); return atob(value); };
    window.fetch = async url => {
        if (url === '/api/auth/session') return Response.json({ accessToken: 'synthetic' });
        if (url.startsWith('/backend-api/files/')) return new Response('1');
        return Response.json({ mapping, current_node: String(texts.length - 1) });
    };
    const result = await engine.exportConversationFull({ ...limits, document: window.document, format: 'zip',
        download: false, notify: false, scroll: false, awaitStreaming: false, onProgress: event => events.push(event) });
    const done = events.at(-1);
    const card = overlay.create(window.document);
    card.onProgress(done);
    const status = window.document.getElementById(overlay.CONTAINER_ID).textContent;
    card.destroy();
    return { result, decoded, done, status, files: new Map(result.files.map(file => [file.path, file.data])) };
}

test('oversized inline images are reported once and never decoded or copied into the ZIP documents', async t => {
    const { result, decoded, done, status, files } = await archive(t, [image('oversize'), image('oversize') + ' ' + image('ok')],
        { maxArchiveFileBytes: 2, maxTotalArchiveBytes: 3 });
    assert.deepEqual(decoded, [Buffer.from('ok').toString('base64')]);
    assert.deepEqual(result.missingFiles, ['inline-image-001.png']);
    assert.match(files.get('missing-files.txt'), /inline-image-001\.png/);
    assert.equal(Buffer.from(files.get('images/image-001.png')).toString(), 'ok');
    assert.equal(Buffer.from(files.get('files/001-note.txt')).toString(), '1');
    assert.match(result.content, /Unavailable image: Chart/);
    assert.doesNotMatch(JSON.stringify(result.conversation), /data:image/);
    for (const data of files.values()) assert.doesNotMatch(Buffer.from(data).toString(), /data:image/);
    assert.equal(done.chatComplete, true);
    assert.equal(done.complete, false);
    assert.match(status, /ZIP created with missing files/);
});

test('inline and downloaded files share one total cap across messages, charging repeated images once', async t => {
    const { files, result, decoded } = await archive(t,
        [image('one'), image('one') + ' ' + image('two'), image('ok')], { maxTotalArchiveBytes: 5 });
    assert.equal(decoded.length, 2);
    assert.equal(result.content.split('images/image-001.png').length, 3);
    assert.equal(Buffer.from(files.get('images/image-002.png')).toString(), 'ok');
    assert.deepEqual(result.missingFiles, ['inline-image-002.png', 'note.txt']);
    assert.equal(JSON.parse(files.get('conversation.json')).complete, false);
    assert.equal(files.has('files/001-note.txt'), false);
});

test('a streaming reply and unavailable files produce separate warnings on the same completion card', async t => {
    const { status, done, decoded } = await archive(t, ['Start', image('x')], { maxTotalArchiveBytes: 0 }, true);
    assert.deepEqual(decoded, []);
    assert.equal(done.chatComplete, false);
    assert.equal(done.missingFiles, 2);
    assert.match(status, /export may be incomplete/);
    assert.match(status, /2 files unavailable\. See missing-files\.txt/);
});
