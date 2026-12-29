const assert = require('node:assert/strict');
const test = require('node:test');
const renderArchivePdf = require('../src/archive-pdf');

// An offset into the JS string need not be the same offset into a binary PDF.
// Walk the actual byte offsets a PDF reader uses and check stream boundaries.
function inspectPdf(bytes) {
    assert.ok(bytes instanceof Uint8Array);
    const pdf = Buffer.from(bytes).toString('latin1');
    assert.match(pdf, /^%PDF-1\.7\n/);
    const offset = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(pdf)[1]);
    const [xref, range, free, ...entries] = pdf.slice(offset).split('\n');
    assert.equal(xref, 'xref');
    assert.equal(free, '0000000000 65535 f ');
    const count = Number(range.split(' ')[1]);
    for (let id = 1; id < count; id++) {
        const position = Number(entries[id - 1].slice(0, 10));
        const header = id + ' 0 obj\n';
        assert.ok(pdf.startsWith(header, position), 'missing object ' + id);
        const start = position + header.length;
        if (!pdf.startsWith('<< /Length ', start)) continue;
        const length = parseInt(pdf.slice(start + 11, start + 22), 10);
        const body = pdf.indexOf('stream\n', start) + 7;
        assert.ok(pdf.startsWith('\nendstream\nendobj', body + length), 'wrong stream length for ' + id);
    }
    assert.equal(entries[count - 1], 'trailer');
    return pdf;
}

test('PDF wraps long code, escapes text, and writes every turn across page boundaries', async () => {
    const code = 'W'.repeat(8000);
    const source = ['# A title', '### **You**', 'Question (one) \\ two', '### **ChatGPT**',
        '```js', code, '# literal', '```', 'Last answer'].join('\n');
    const pdf = inspectPdf(await renderArchivePdf(null, source));
    assert.ok(pdf.includes('(Question \\(one\\) \\\\ two) Tj'));
    assert.match(pdf, /\/F2 9 Tf \(# literal\) Tj/);
    assert.ok(pdf.includes('(Last answer) Tj'));
    const chunks = [...pdf.matchAll(/\((W+)\) Tj/g)].map(match => match[1]);
    assert.equal(chunks.join(''), code);
    assert.ok(chunks.every(chunk => chunk.length < 100));
    const pages = (pdf.match(/\/Type \/Page\b/g) || []).length;
    assert.ok(pages > 1);
    assert.ok(pdf.includes('/Type /Pages /Count ' + pages));
});

test('PDF preserves Unicode mappings, including surrogate pairs and multiple font subsets, without canvas', async () => {
    const symbols = Array.from({ length: 105 }, (_, i) => String.fromCharCode(0x4e00 + i));
    const pdf = inspectPdf(await renderArchivePdf(null, 'Conversación 日本語 😀\n' + symbols.join(' ')));
    assert.ok(pdf.includes('Conversaci\\363n'));
    assert.ok(pdf.includes('<65e5672c8a9e>'));
    assert.ok(pdf.includes('<d83dde00>'));
    assert.match(pdf, /100 beginbfchar/);
    assert.match(pdf, /7 beginbfchar/);
    assert.match(pdf, /\/U2 \d+ 0 R/);
});

test('unavailable previews leave the archive image path readable and never fetch URLs', async () => {
    const path = 'images/image-001.jpg';
    const failed = { defaultView: { CanvasRenderingContext2D: class {} },
        createElement() { return { getContext() { throw new Error('Canvas disabled'); } }; } };
    const image = Object.freeze({ path, data: new Uint8Array([0xff]) });
    const pdf = inspectPdf(await renderArchivePdf(failed, '![Figure](' + path + ')\n![Remote](https://example.org/a.jpg)', [image]));
    assert.ok(pdf.includes(path));
    assert.ok(!pdf.includes('![Figure]'));
    assert.ok(pdf.includes('https://example.org/a.jpg'));
    assert.doesNotMatch(pdf, /\/Subtype \/Image|\/URI|\/JavaScript/);
});
