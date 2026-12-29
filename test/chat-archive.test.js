const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');
const schema = require('../docs/conversation.schema.json');
const { readZip } = require('../test-support/read-zip');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwmHnmPwAFJwKVhZG1WQAAAABJRU5ErkJggg==', 'base64');
const say = (role, text, attachments = []) => ({
    author: { role }, content: { content_type: 'text', parts: [text] }, metadata: { attachments }
});
function fixture(t, turns, file, html = '', url = 'https://chatgpt.com/c/private-chat-id') {
    const dom = new JSDOM('<title>Resumen 📒</title><main>' + html + '</main>', { url });
    t.after(() => dom.window.close());
    const { window } = dom;
    const calls = [], downloads = [], events = [];
    const mapping = {};
    turns.forEach((message, i) => {
        mapping[i] = { parent: i ? String(i - 1) : null, children: i < turns.length - 1 ? [String(i + 1)] : [],
            message: { id: 'turn-' + i, create_time: 1790000000 + i, recipient: 'all', ...message } };
    });
    window.fetch = async (input, init) => {
        const url = new URL(input, window.location.href);
        calls.push({ url, init });
        if (input === '/api/auth/session') return Response.json({ accessToken: 'synthetic-session' });
        if (input === '/backend-api/conversation/private-chat-id') {
            return turns.length ? Response.json({ mapping, current_node: String(turns.length - 1) }) : new Response('', { status: 404 });
        }
        return file?.(url, init) || new Response('', { status: 404 });
    };
    window.Blob = Blob;
    window.URL.createObjectURL = blob => { downloads.push(blob); return 'blob:fixture'; };
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = function () { downloads.at(-1).filename = this.download; };
    const options = { document: window.document, format: 'zip', scroll: false, awaitStreaming: false,
        notify: false, onProgress: event => events.push(event) };
    return { window, options, calls, downloads, events };
}

test('a text-only chat downloads one ZIP with real PDF, Markdown and matching structured turns', async t => {
    const { options, downloads, events, calls } = fixture(t, [say('user', 'Start here'), say('assistant', 'Last answer')]);
    const result = await engine.exportConversationFull(options);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].type, 'application/zip');
    assert.match(downloads[0].filename, /^Resumen 📒 .*\.zip$/);
    const files = readZip(Buffer.from(await downloads[0].arrayBuffer()));
    assert.equal(files.size, 3);
    assert.equal(files.get(result.filename.replace(/zip$/, 'md')).toString(), result.content);
    const pdf = files.get(result.filename.replace(/zip$/, 'pdf')).toString('latin1');
    assert.match(pdf, /^%PDF-[\s\S]*Start here[\s\S]*Last answer[\s\S]*%%EOF\s*$/);
    const log = JSON.parse(files.get('conversation.json'));
    assert.deepEqual(Object.keys(log).sort(), [...schema.required].sort());
    assert.deepEqual(Object.keys(log.messages[0]).sort(), Object.keys(schema.$defs.message.properties).sort());
    assert.deepEqual(log.messages.map(m => m.content), ['Start here', 'Last answer']);
    assert.ok(log.messages.every(m => m.timestampIso && result.content.includes(m.content)));
    assert.equal(log.complete, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(events.slice(-3).map(event => event.phase), ['pdf', 'zip', 'done']);
    assert.equal(events.filter(e => e.phase === 'done').length, 1);
});

test('ZIP saves the actual upload, image-only answer and generated file, without credentials or signed links', async t => {
    const workbook = Buffer.from([80, 75, 3, 4, 0, 1, 2, 3]);
    const path = 'sandbox:/mnt/data/Quarter%201%20(final).xlsx';
    const upload = { id: 'file-one', name: 'report [1].pdf', mime_type: 'application/pdf' };
    const generated = { author: { role: 'tool' }, content: { content_type: 'multimodal_text',
        parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_picture' }] } };
    const { options, calls, downloads, events } = fixture(t, [
        say('user', 'Read this.', [upload]), generated, say('user', 'Now export.', [upload]),
        say('assistant', '[Download](' + path + ') and [again](' + path + ')\n\n`[sample](' + path + ')`\n\n~~~\n[x](sandbox:/mnt/data/code.txt)\n~~~')
    ], url => {
        if (url.pathname.endsWith('/file-one')) return new Response('%PDF-example', { headers: { 'content-type': 'application/pdf' } });
        if (url.pathname.endsWith('/file_picture')) return new Response(png, { headers: { 'content-type': 'image/png' } });
        if (url.pathname.endsWith('/interpreter/download')) return Response.json({ download_url: 'https://cdn.example/signed?secret=private' });
        if (url.hostname === 'cdn.example') return new Response(workbook);
    });
    const result = await engine.exportConversationFull({ ...options, filename: '../x/Board.zip' });
    const data = Buffer.from(await downloads[0].arrayBuffer());
    const files = readZip(data);
    assert.equal(files.get('files/001-report [1].pdf').toString(), '%PDF-example');
    assert.deepEqual(files.get('files/002-Quarter 1 (final).xlsx'), workbook);
    assert.deepEqual(files.get('images/image-001.png'), png);
    assert.ok(files.has('Board.pdf'));
    assert.match(result.content, /!\[Generated image\]\(images\/image-001.png\)/);
    assert.equal(result.content.split('files/002-Quarter%201%20%28final%29.xlsx').length, 3);
    assert.ok(result.content.includes('`[sample](' + path + ')`'));
    assert.match(result.content, /sandbox:\/mnt\/data\/code.txt/);
    assert.doesNotMatch(data.toString(), /private-chat-id|synthetic-session|cdn\.example|secret=private|__CHAT_EXPORTER_BLOCK/);
    const api = calls.filter(c => c.url.pathname.endsWith('/interpreter/download'));
    assert.equal(api.length, 1);
    assert.equal(api[0].url.searchParams.get('message_id'), 'turn-3');
    assert.equal(api[0].url.searchParams.get('sandbox_path'), '/mnt/data/Quarter 1 (final).xlsx');
    assert.equal(api[0].init.headers.Authorization, 'Bearer synthetic-session');
    assert.equal(api[0].init.redirect, 'error');
    assert.equal(calls.filter(c => c.url.pathname.endsWith('/file-one')).length, 1);
    const cdn = calls.find(c => c.url.hostname === 'cdn.example').init;
    assert.equal(cdn.credentials, 'omit');
    assert.equal(cdn.headers, undefined);
    assert.equal(cdn.referrerPolicy, 'no-referrer');
    assert.equal(events.at(-1).complete, true);
    assert.equal(JSON.parse(files.get('conversation.json')).messages.length, 4);
});

test('same filenames, JSON bytes, library fallback, expired, unsafe and oversized attachments', async t => {
    const attachments = [{ id: 'file-a', name: '../../my.json', library_file_id: 'library-a' },
        { id: 'file-b', name: '..\\my.json' }, { id: 'file-c', name: 'old.zip' },
        { id: 'file-d', name: 'oversize.bin' }, { id: 'file-e', name: 'bad.bin' }];
    const { options, calls, downloads, events } = fixture(t, [
        say('user', '', attachments), say('assistant', 'Also [unsafe](sandbox:/mnt/data/%2e%2e/private.txt) and [other](https://example.org/doc)')
    ], url => {
        if (url.hostname === 'files.oaiusercontent.com') return new Response('{ "a": 1 }', { headers: { 'content-type': 'application/json' } });
        if (url.pathname.endsWith('/library-a')) return Response.json({ status: 'success', file_name: 'my.json',
            file_size_bytes: null, mime_type: 'application/json', download_url: 'https://files.oaiusercontent.com/a?sig=signed' });
        if (url.pathname.endsWith('/file-b')) return new Response('{}', { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment' } });
        if (url.pathname.endsWith('/file-c')) return Response.json({ status: 'error', download_url: 'https://example.org/error' });
        if (url.pathname.endsWith('/file-d')) return new Response(new Uint8Array(17));
        if (url.pathname.endsWith('/file-e')) return Response.json({ download_url: 'http://example.org/unsafe' });
    });
    const result = await engine.exportConversation({ ...options, maxArchiveFileBytes: 16 });
    const files = readZip(Buffer.from(await downloads[0].arrayBuffer()));
    assert.equal(files.get('files/001-my.json').toString(), '{ "a": 1 }');
    assert.equal(files.get('files/002-my.json').toString(), '{}');
    assert.deepEqual(result.missingFiles, ['old.zip', 'oversize.bin', 'bad.bin', 'private.txt']);
    assert.ok(result.missingFiles.every(name => files.get('missing-files.txt').toString().includes(name)));
    assert.ok(calls.every(call => call.url.hostname !== 'example.org' && !call.url.pathname.endsWith('/interpreter/download')));
    assert.equal(events.at(-1).complete, false);
    assert.equal(events.at(-1).missingFiles, 4);
    assert.equal(JSON.parse(files.get('conversation.json')).complete, false);
    assert.match(result.content, /missing-files\.txt/);
    assert.match(result.content, /\[unsafe\]\(sandbox:/);
});

test('page fallback binds window timers and captures file cards and sandbox links using the page turn ID', async t => {
    const html = '<div data-message-author-role="user">Files <span data-testid="file-card" data-file-id="file-dom">demo.csv</span></div>' +
        '<div data-message-author-role="assistant" data-message-id="page-reply">Result <a href="sandbox:/mnt/data/a.txt">Download</a></div>';
    const { window, options, downloads, calls } = fixture(t, [], () => new Response('OK'), html);
    const timer = window.setTimeout;
    let waited = false;
    window.setTimeout = function (...args) {
        assert.equal(this, window);
        waited = true;
        return timer.apply(this, args);
    };
    const result = await engine.exportConversationFull({ ...options, awaitStreaming: true, streamSettleInterval: 1, download: false });
    assert.ok(waited);
    assert.equal(result.conversation.source, 'dom');
    assert.ok(result.files.some(file => file.path === 'files/001-demo.csv'));
    assert.ok(result.files.some(file => file.path === 'files/002-a.txt'));
    assert.ok(calls.some(c => c.url.searchParams.get('message_id') === 'page-reply'));
    assert.equal(downloads.length, 0);
});

test('the archive schema allows a page turn with no time or just a display label', async t => {
    const html = '<div data-message-author-role="user">Question</div>' +
        '<div data-message-author-role="assistant">Answer<time data-testid="timestamp">Yesterday</time></div>';
    const { options } = fixture(t, [], null, html, 'https://chatgpt.com/?temporary-chat=true');
    const { files } = await engine.exportConversationFull({ ...options, download: false });
    const { messages } = JSON.parse(files.find(file => file.path === 'conversation.json').data);
    assert.deepEqual(Object.keys(messages[0]).sort(), [...schema.$defs.message.required].sort());
    assert.equal(messages[1].timestamp, 'Yesterday');
    assert.equal(messages[1].timestampIso, '');
});

test('download buttons survive interface fallback and titled sandbox links retain their title', async t => {
    const reply = say('assistant', '<box gap={2}><button onClick={()=>download("sandbox:/mnt/data/Book.xlsx")}>Get workbook</button></box>');
    reply.metadata.model_dil_v2 = { fallbackMarkdown: 'Your workbook is ready.' };
    const { options, calls } = fixture(t, [say('user', 'Make a book'), reply, say('user', 'Again'),
        say('assistant', '[Second](sandbox://helper/mnt/data/Second(1).xlsx "Workbook")')], () => new Response('table'));
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.ok(result.content.includes('[Book.xlsx](files/001-Book.xlsx)'));
    assert.ok(result.content.includes('[Second](files/002-Second%281%29.xlsx "Workbook")'));
    assert.doesNotMatch(result.content, /onClick|sandbox:|<box/);
    assert.deepEqual(calls.slice(-2).map(c => c.url.searchParams.get('sandbox_path')), ['/mnt/data/Book.xlsx', '/mnt/data/Second(1).xlsx']);
});

test('DOM-only private API links become local links without copying the signature or editing the page', async t => {
    const html = '<div data-message-author-role="user">Look <a download="record.csv" href="/backend-api/files/download/file-x?sig=private">Here</a></div>' +
        '<div data-message-author-role="assistant" data-message-id="page-reply">Done <a href="/backend-api/conversation/private-chat-id/interpreter/download?sandbox_path=/mnt/data/ok.txt">Get</a></div>';
    const { window, options } = fixture(t, [], () => new Response('file content'), html);
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.match(result.content, /files\/001-record.csv/);
    assert.match(result.content, /files\/002-ok.txt/);
    assert.doesNotMatch(result.content, /sig=|private-chat-id|backend-api/);
    assert.match(window.document.querySelector('a').href, /sig=private/);
});

test('JSON uploads stay intact while an error envelope cannot stand in for an invoice', async t => {
    const raw = '{ "url": "https://example.org/do-not-follow" }\n';
    const { options, calls } = fixture(t, [say('user', 'Check', [{ id: 'file-data', name: 'data.json' },
        { id: 'file-invoice', name: 'invoice.pdf' }])], url => {
        if (url.pathname.endsWith('/file-data')) return new Response(raw, { headers: { 'content-type': 'application/json' } });
        if (url.pathname.endsWith('/file-invoice')) return Response.json({ download_url: 'https://cdn.example/expired' });
        return Response.json({ status: 'error' });
    });
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.equal(Buffer.from(result.files.find(f => f.path === 'files/001-data.json').data).toString(), raw);
    assert.deepEqual(result.missingFiles, ['invoice.pdf']);
    assert.ok(calls.every(c => c.url.hostname !== 'example.org'));
});

test('ZIP localizes bare generated paths outside code and keeps same-name files from different turns', async t => {
    const { options, calls } = fixture(t, [
        say('user', 'Run it.'), say('assistant', 'See sandbox:/mnt/data/answer.txt.'),
        say('user', 'Again.'), say('assistant', '<sandbox:/mnt/data/answer.txt>\n\n~~~\nsandbox:/mnt/data/literal.txt\n~~~')
    ], url => new Response(url.searchParams.get('message_id')));
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.equal(calls.length, 4);
    assert.deepEqual(result.files.filter(f => f.path.startsWith('files/')).map(f => Buffer.from(f.data).toString()), ['turn-1', 'turn-3']);
    assert.match(result.content, /See \[answer.txt\]\(files\/001-answer.txt\)\./);
    assert.match(result.conversation.messages[3].content, /\[answer.txt\]\(files\/002-answer.txt\)/);
    assert.match(result.content, /sandbox:\/mnt\/data\/literal.txt/);
});

test('a backslash before a pipe cannot split an archived Markdown table cell', async t => {
    const html = '<div data-message-author-role="assistant"><table><tr><th>Path</th><th>Value</th></tr>' +
        '<tr><td>C:\\tmp\\a</td><td>first\\|second\\\\|third | last</td></tr></table></div>';
    const { options } = fixture(t, [], null, html, 'https://chatgpt.com/?temporary-chat=true');
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.ok(result.content.includes('| C:\\tmp\\a | first&#92;\\|second&#92;&#92;\\|third \\| last |'));
});

test('file references keep download names, same-name revisions and an explicitly labeled repeat link', async t => {
    const reply = (names, listed = names) => {
        const message = say('assistant', names.map(name => `[${name}](sandbox:/mnt/data/${name})`).join(' '));
        message.metadata.content_references = listed.map(name => ({
            type: 'file', name, matched_text: name, id: 'file-' + name.split('.')[0], library_file_id: 'library-shared'
        }));
        return message;
    };
    const { options, downloads } = fixture(t, [
        say('user', 'First'), reply(['art.zip']), say('user', 'Revise'), reply(['art.zip']),
        say('user', 'Repeat'), reply(['art.zip', 'notes.md'], ['notes.md']),
        say('user', 'New version'), reply(['art.zip'])
    ], url => {
        if (url.pathname.endsWith('/interpreter/download')) {
            const turn = url.searchParams.get('message_id');
            if (turn === 'turn-1') return new Response('earlier bytes');
            if (turn === 'turn-3') return new Response('revised bytes');
        }
        if (url.pathname.endsWith('/file-notes')) return new Response('# Readme');
        return Response.json({ status: 'error' }, { status: 404 });
    });
    const result = await engine.exportConversationFull(options);
    const zip = readZip(Buffer.from(await downloads[0].arrayBuffer()));
    const { messages, complete, missingFiles } = JSON.parse(zip.get('conversation.json'));
    assert.equal(zip.get('files/001-art.zip').toString(), 'earlier bytes');
    assert.equal(zip.get('files/002-art.zip').toString(), 'revised bytes');
    assert.equal(zip.get('files/003-notes.md').toString(), '# Readme');
    assert.match(messages[5].content, /\[art\.zip\]\(files\/002-art\.zip\)/);
    assert.equal(messages[5].attachments[0].previousCopy, true);
    const attachment = schema.$defs.attachment;
    const repeated = messages[5].attachments[0];
    assert.deepEqual(Object.keys(repeated).sort(), Object.keys(attachment.properties).sort());
    assert.match(repeated.path, new RegExp(attachment.properties.path.pattern));
    assert.ok(zip.has(repeated.path));
    assert.match(messages[5].content, /last copy from this chat/);
    assert.deepEqual(Object.keys(messages[7].attachments[0]).sort(), [...attachment.required].sort());
    assert.equal(messages[7].attachments[0].path, null);
    assert.equal(complete, false);
    assert.deepEqual(missingFiles, result.missingFiles);
    assert.deepEqual(result.missingFiles, ['art.zip']);
    assert.doesNotMatch(result.content, /file-notes|library-shared/);
});

test('an explicit total budget still bounds the archive and reports the omitted download', async t => {
    const { options } = fixture(t, [say('user', 'Save both', [
        { name: 'one.txt', id: 'file-one' }, { name: 'two.txt', id: 'file-two' }
    ])], () => new Response('12345'));
    const result = await engine.exportConversationFull({ ...options, maxTotalArchiveBytes: 8, download: false });
    assert.deepEqual(result.missingFiles, ['two.txt']);
    assert.deepEqual(result.files.filter(f => f.path.startsWith('files/')).map(f => f.path), ['files/001-one.txt']);
});

test('direct JSON remains bytes even when it contains status, error codes or download URLs', async t => {
    const payloads = ['{"status":"error"}\n', '{ "error_code": "offline" }', '{"download_url":"https://chatgpt.com/api/auth/session"}',
        '{"downloadUrl":"https://cdn.example/content"}', '{"status":"success","download_url":"https://chatgpt.com/elsewhere","file_name":"a.json","file_size_bytes":20,"mime_type":"application/json"}'];
    const { options, calls } = fixture(t, [say('user', 'Data', payloads.map((_, i) => ({ id: 'file-' + i, name: i + '.json' })))],
        url => new Response(payloads[Number(url.pathname.split('-').at(-1))], { headers: { 'content-type': 'application/json' } }));
    const result = await engine.exportConversationFull({ ...options, download: false });
    assert.deepEqual(result.files.filter(f => f.path.startsWith('files/')).map(f => Buffer.from(f.data).toString()), payloads);
    assert.equal(calls.length, payloads.length + 2);
});

test('only the signed content route can receive the authenticated second request', async t => {
    const { options, calls } = fixture(t, [say('user', 'Data', [{ id: 'file-json', name: 'data.json' },
        { id: 'file-other', name: 'info.csv' }])], url => {
        if (url.pathname.endsWith('/file-other')) return Response.json({ download_url: 'https://chatgpt.com/anything' });
        if (url.pathname.endsWith('/file-json')) return Response.json({ status: 'success', file_name: 'data.json',
            file_size_bytes: null, mime_type: 'application/json', download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file-json&sig=signed' });
        if (url.pathname === '/backend-api/estuary/content') return Response.json({ download_url: 'https://chatgpt.com/ignored' });
    });
    const result = await engine.exportConversationFull({ ...options, download: false });
    const second = calls.filter(c => c.url.pathname.endsWith('/content'));
    assert.equal(second.length, 1);
    assert.equal(second[0].init.headers.Authorization, 'Bearer synthetic-session');
    assert.equal(second[0].init.redirect, 'error');
    assert.equal(calls.length, 5);
    assert.deepEqual(result.missingFiles, ['info.csv']);
    assert.equal(Buffer.from(result.files.find(f => f.path === 'files/001-data.json').data).toString(),
        '{"download_url":"https://chatgpt.com/ignored"}');
});
