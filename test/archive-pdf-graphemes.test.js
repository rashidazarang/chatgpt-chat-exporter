const assert = require('node:assert/strict');
const test = require('node:test');
const renderArchivePdf = require('../src/archive-pdf');

test('printed progress text decodes quotes exactly once', async () => {
    const recap = '<small><strong>Reasoning / progress:</strong><br>\n&quot;it&#39;s&quot; &amp;quot;</small>';
    const pdf = Buffer.from(await renderArchivePdf(null, recap)).toString('latin1');
    assert.ok(pdf.includes(`"it's" &quot;`));
});

function recordingPage(painted) {
    const context = {
        fillRect() {},
        measureText(text) { return { width: text.length * 10 }; },
        fillText(text) { painted.push(text); }
    };
    return {
        defaultView: { CanvasRenderingContext2D: class {}, atob },
        createElement: () => ({
            getContext: () => context,
            toDataURL: () => 'data:image/jpeg;base64,/9j/2Q=='
        })
    };
}

test('PDF line wrapping and 48-code-point glyph runs keep family emoji intact', async () => {
    const family = '👨‍👩‍👧‍👦';
    const painted = [];
    await renderArchivePdf(recordingPage(painted), family.repeat(10));
    // Each family spans seven code points. A 48-code-point glyph can hold six.
    assert.deepEqual(painted, [family.repeat(6), family.repeat(4)]);

    const wrapped = [];
    const pdf = Buffer.from(await renderArchivePdf(recordingPage(wrapped), family.repeat(43))).toString('latin1');
    assert.ok((pdf.match(/rg BT 48 /g) || []).length > 1, 'fixture must cross a line break');
    assert.ok(wrapped.length);
    for (const glyph of wrapped) assert.equal(glyph.replaceAll(family, ''), '');
});

test('PDF keeps an ASCII base and its variation selector and combining mark in one glyph', async () => {
    const painted = [];
    await renderArchivePdf(recordingPage(painted), 'Option 1️⃣');
    assert.deepEqual(painted, ['1️⃣']);
});
