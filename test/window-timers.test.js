const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

test('Markdown waits for the last reply with a strict Window timer receiver (#61)', async t => {
    const { window } = new JSDOM(`<main>
        <div data-message-author-role="user">What happened?</div>
        <div data-message-author-role="assistant" id="reply">The answer</div>
    </main>`, { url: 'https://chatgpt.com/c/strict-window' });
    t.after(() => window.close());

    // Firefox userscripts can reject a timer detached from the page's Window.
    const schedule = window.setTimeout;
    let waits = 0;
    window.setTimeout = function (callback) {
        if (this !== window) throw new TypeError('setTimeout requires the page Window');
        return schedule.call(this, () => {
            if (++waits === 1) window.document.querySelector('#reply').textContent += ' is complete.';
            callback();
        }, 0);
    };

    const result = await engine.exportConversationFull({
        document: window.document, provider: 'chatgpt', format: 'markdown',
        chatGptMetadata: false, scroll: false, download: false
    });
    assert.ok(waits > 1, 'recheck the reply after it grows');
    assert.equal(result.conversation.complete, true);
    assert.match(result.content, /The answer is complete\./);
});
