const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

const find = engine.internals.findScrollContainer;
const { chatgpt, gemini } = engine.providers;
const marker = 'data-app-action-timeline-scroll';
const turn = i => `<div data-message-id="m${i}" data-message-author-role="assistant">Answer ${i}</div>`;

function page(t, body) {
    const { window } = new JSDOM(body, { pretendToBeVisual: true, url: 'https://chatgpt.com/c/test' });
    t.after(() => window.close());
    return window.document;
}

function viewport(node, overflowY, height = 200, travel = 600) {
    node.style.overflowY = overflowY;
    Object.defineProperties(node, {
        clientHeight: { value: height },
        scrollHeight: { value: height + travel }
    });
    return node;
}

test('a pinned preview and a nested scrollbox cannot hide the shared parent of the turns (#62)', t => {
    const doc = page(t, `<aside>${turn(0)}</aside><main><section>${turn(1)}</section>${turn(2)}</main>`);
    viewport(doc.querySelector('aside'), 'auto');
    viewport(doc.querySelector('section'), 'scroll');
    const parent = viewport(doc.querySelector('main'), 'auto');
    assert.equal(find(doc, chatgpt), parent);
    doc.querySelector('aside').remove();
    assert.equal(find(doc, chatgpt), parent);
});

test('a marked timeline wins equal coverage and remains discoverable during a remount (#62)', t => {
    const doc = page(t, `<main ${marker}><section>${turn(1)}</section></main>`);
    const timeline = viewport(doc.querySelector('main'), 'hidden', 200, 6);
    viewport(doc.querySelector('section'), 'auto');
    assert.equal(find(doc, chatgpt), timeline);
    timeline.replaceChildren();
    assert.equal(find(doc, chatgpt), timeline);
    timeline.style.overflowY = 'clip';
    assert.equal(find(doc, chatgpt), null);
    timeline.style.overflowY = 'auto';
    assert.equal(find(doc, chatgpt), timeline);
});

for (const marked of [false, true]) {
    test(`a ${marked ? 'marked' : 'plain'} overflow-hidden reverse timeline exports older turns and restores its position (#62)`, async t => {
        const doc = page(t, `<main ${marked ? marker : ''}></main>`);
        const timeline = viewport(doc.querySelector('main'), 'hidden');
        timeline.style.display = 'flex';
        timeline.style.flexDirection = 'column-reverse';
        let top;
        Object.defineProperty(timeline, 'scrollTop', {
            get: () => top,
            set(value) {
                top = Math.max(-600, Math.min(0, value));
                timeline.innerHTML = turn(4 + Math.round(top / 200));
            }
        });
        timeline.scrollTop = -200;
        const result = await engine.extractConversationFull({
            document: doc, provider: 'chatgpt', chatGptMetadata: false, awaitStreaming: false,
            scrollDelay: 2, renderQuiet: 1, historyWait: 0
        });
        assert.deepEqual(result.messages.map(m => m.content), ['Answer 1', 'Answer 2', 'Answer 3', 'Answer 4']);
        assert.equal(timeline.scrollTop, -200);
        assert.equal(result.complete, true);
    });
}

test('unmarked hidden overflow is a last resort on ChatGPT only', t => {
    const doc = page(t, `<main><section>${turn(1)}</section></main>`);
    const parent = viewport(doc.querySelector('main'), 'auto');
    const inner = viewport(doc.querySelector('section'), 'hidden');
    assert.equal(find(doc, chatgpt), parent);
    parent.style.overflowY = 'visible';
    assert.equal(find(doc, gemini), null);
    assert.equal(find(doc, chatgpt), inner);
    const root = viewport(doc.documentElement, 'auto');
    assert.equal(find(doc, chatgpt), root);
});

test('zero-height and clipped panes are not scrolling viewports', t => {
    const doc = page(t, `<main ${marker}><section>${turn(1)}</section></main>`);
    viewport(doc.querySelector('main'), 'clip');
    viewport(doc.querySelector('section'), 'auto', 0);
    assert.equal(find(doc, chatgpt), null);
});
