const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const engine = require('../src/extraction-engine');

function page(t, html) {
    const dom = new JSDOM('<main><div data-message-author-role="assistant"></div></main>', {
        url: 'https://chatgpt.com/?temporary-chat=true', pretendToBeVisual: true
    });
    t.after(() => dom.window.close());
    const message = dom.window.document.querySelector('[data-message-author-role]');
    message.innerHTML = html;
    return { dom, message, serialize: format => engine.internals.serializeMessageContent(message, format || 'markdown') };
}

function slider(now = '12', extra = '') {
    return `<div data-d-component="slider"><span role="slider" aria-valuemin="0" aria-valuemax="30" aria-valuenow="${now}" ${extra}></span></div>`;
}

test('widget title bold runs retain currency, percent, and unit spacing without changing authored prose', t => {
    const { serialize } = page(t, `<p><strong>A</strong><strong>B</strong></p><div data-d-component="grid">
        <div data-d-component="grid-item"><span data-d-component="caption">Total</span>
            <h1 data-d-component="title"><strong>€</strong><strong>12.50</strong></h1>
            <h2 data-d-component="title"><strong>12</strong><strong> months</strong></h2>
            <h3 data-d-component="title"><strong>40</strong><strong>%</strong></h3>
            <h1 data-d-component="title"><strong>25M+</strong></h1>
            <h1 data-d-component="title"><strong>8x+</strong></h1>
            <h1 data-d-component="title"><strong>$1–3</strong></h1>
            <h2 data-d-component="title">Revenue assumptions</h2></div></div>`);
    const markdown = serialize();
    assert.ok(markdown.startsWith('**A****B**'), markdown);
    assert.match(markdown, /\*\*€12\.50\*\*/);
    assert.match(markdown, /\*\*12 months\*\*/);
    assert.match(markdown, /\*\*40%\*\*/);
    assert.match(markdown, /\*\*25M\+\*\*/);
    assert.doesNotMatch(markdown, /^\s*#+ \*\*(?:25M|8x|\$1)/m);
    assert.doesNotMatch(markdown.slice(markdown.indexOf('- Total')), /\*\*\*\*/);
    assert.doesNotMatch(markdown, /^\s*#+ \*\*(?:€|12|40)/m);
    assert.match(markdown, /## Revenue assumptions/);
    assert.match(serialize('html'), /<p><strong>€12\.50<\/strong><\/p>/);
});

test('nested slider labels stay inline and suppress matching formatted current values', t => {
    const { serialize } = page(t, `<div data-d-component="card"><div data-d-component="row">
        <p data-d-component="text"><label data-d-component="label">Archive share</label></p>
        <div data-d-component="spacer"></div><p><strong>12</strong><strong>%</strong></p></div>
        ${slider()}<div data-d-component="row"><p><label data-d-component="label">Cost</label></p><p>€12.00</p></div>${slider()}
        <div data-d-component="row"><label data-d-component="label">Different display</label><p>20%</p></div>${slider()}</div>`);
    const markdown = serialize();
    assert.match(markdown, /Archive share — \*\*12%\*\*\n\nRange 0 to 30/);
    assert.match(markdown, /Cost — €12\.00\n\nRange 0 to 30/);
    assert.match(markdown, /Different display — 20%\n\n12 · Range 0 to 30/);
    assert.match(serialize('html'), /<p>Archive share — <strong>12%<\/strong><\/p>/);
});

test('multi-thumb sliders retain distinct values and labeled marks', t => {
    const { serialize } = page(t, `<div data-d-component="card"><label>Years</label><div data-d-component="slider">
        <span role="slider" aria-valuemin="1970" aria-valuemax="1980" aria-valuenow="1973"></span>
        <span role="slider" aria-valuemin="1970" aria-valuemax="1980" aria-valuenow="1977"></span>
        <span data-mark>Early sessions</span></div></div>`);
    assert.match(serialize(), /1973 to 1977 · Range 1970 to 1980 · Early sessions/);
});

test('sliders retain visible tick labels without component attributes', t => {
    const { serialize } = page(t, `<div data-d-component="card"><div data-d-component="slider">
        <span role="slider" aria-valuenow="4" aria-valuemin="0.5" aria-valuemax="12"></span>
        <div><div><span>0.5%</span></div><div><span>6%</span></div><div><span>12%</span></div></div>
        <span aria-hidden="true">Hidden tick</span></div></div>`);
    assert.match(serialize(), /4 · Range 0.5 to 12 · 0.5% · 6% · 12%/);
    assert.doesNotMatch(serialize(), /Hidden tick/);
});

test('calculator export identifies inputs and results with associated live values and units', t => {
    const { message, serialize } = page(t, `<div data-d-component="card"><h3>Attendance calculator</h3>
        <div data-d-component="box"><label data-d-component="label" id="visitors">Annual visitors</label>
            <div><input data-d-component="input" type="number" aria-labelledby="visitors" value="40000"></div></div>
        <div data-d-component="divider"></div><div data-d-component="grid"><div data-d-component="grid-item">
            <span data-d-component="caption">Expected listeners</span><h1><strong>1,920</strong></h1></div></div></div>`);
    message.querySelector('input').value = '48000';
    const markdown = serialize();
    assert.match(markdown, /\*\*Inputs\*\*\n\nAnnual visitors — 48000/);
    assert.match(markdown, /\*\*Results\*\*\n\n- Expected listeners\n\n  \*\*1,920\*\*/);
    assert.doesNotMatch(markdown, /40000/);
    assert.equal(message.querySelector('input').value, '48000', 'the live page is not rewritten');
});

test('grid cards and carousel slides remain separate units with all rich content', t => {
    const { serialize } = page(t, `<div data-d-component="box"><div data-d-component="grid">
        <div data-d-component="grid-item"><h3>First card</h3><p>First paragraph.</p><p>Second paragraph.</p></div>
        <div data-d-component="grid-item"><h3>Second card</h3><p>Other details.</p></div></div>
        <div data-d-component="carousel"><div data-d-component="carousel-item"><p>Slide one</p></div>
        <div data-d-component="carousel-item"><p>Slide two</p></div></div></div>`);
    const markdown = serialize();
    assert.match(markdown, /- ### First card\n\n  First paragraph\.\n\n  Second paragraph\./);
    assert.match(markdown, /- ### Second card/);
    assert.match(markdown, /- Slide one\n\n- Slide two/);
    const html = serialize('html');
    assert.equal((html.match(/class="widget-grid-item"/g) || []).length, 4);
});

test('plan features retain explicit icon meaning without guessing unlabeled icons', t => {
    const { serialize } = page(t, `<div data-d-component="grid"><div data-d-component="grid-item"><div data-d-component="card">
        <p><strong>Collector</strong></p><h1><strong>€6.50</strong></h1><span data-d-component="caption">Per session</span>
        <div data-d-component="divider"></div><p><span data-d-component="icon" aria-label="Included"></span>Notes</p>
        <p><span data-d-component="icon" data-icon="x"></span>Rare photographs</p>
        <p><span data-d-component="icon"><svg><path d="M0 0"></path></svg></span>Other feature</p></div></div></div>`);
    const markdown = serialize();
    assert.match(markdown, /\*\*Collector\*\*/);
    assert.match(markdown, /\*\*Features\*\*/);
    assert.match(markdown, /- Included Notes/);
    assert.match(markdown, /- ✗ Rare photographs/);
    assert.match(markdown, /- Other feature/);
    const html = serialize('html');
    assert.match(html, /<li>Included Notes<\/li>/);
    assert.doesNotMatch(html, /<svg/);
});

for (const grid of [false, true]) {
    test(`choices retain identifiers, selection, and a separate action (${grid ? 'grid' : 'siblings'})`, t => {
        const choices = ['A', 'B', 'C'].map((name, index) => {
            const button = `<button data-d-component="pressable" ${index === 1 ? 'aria-pressed="true"' : ''}>
                <h2>${name}</h2><p>Option ${name}</p></button>`;
            return grid ? `<div data-d-component="grid-item">${button}</div>` : button;
        }).join('');
        const { serialize } = page(t, `<div data-d-component="card"><h1>Choose an album</h1>
            ${grid ? `<div data-d-component="grid">${choices}</div>` : choices}
            <button data-d-component="button">Next question</button><p>For individual listeners.</p></div>`);
        const markdown = serialize();
        assert.match(markdown, /\*\*Options\*\*/);
        assert.match(markdown, /- A\s+Option A/);
        assert.match(markdown, /- ✓ B\s+Option B/);
        assert.match(markdown, /Action: Next question/);
        assert.doesNotMatch(markdown, /## [ABC]/);
        assert.ok(markdown.indexOf('Option C') < markdown.indexOf('Action:'));
        const html = serialize('html');
        assert.equal((html.match(/<li>/g) || []).length, 3);
        assert.doesNotMatch(html, /<button/);
        assert.doesNotMatch(html, /class="widget-grid"/);
    });
}

test('checklists preserve live checked, unchecked, mixed, and unknown states without inventing state', t => {
    const { message, serialize } = page(t, `<div data-d-component="card"><h2>Checklist</h2><span data-d-component="caption">1/4</span>
        <div><input data-d-component="input" type="checkbox" id="a"><label for="a">First task</label></div>
        <div><button role="checkbox" aria-checked="false" id="b"></button><label for="b">Second task</label></div>
        <div><button role="checkbox" aria-checked="mixed" id="c"></button><label for="c">Third task</label></div>
        <div><button id="d"></button><label for="d">Unknown task</label></div></div>`);
    message.querySelector('input').checked = true;
    const markdown = serialize();
    assert.match(markdown, /- \[x\] First task/);
    assert.match(markdown, /- \[ \] Second task/);
    assert.match(markdown, /- \(partially checked\) Third task/);
    assert.match(markdown, /- Unknown task/);
    assert.match(markdown, /Completed: 1\/4/);
    assert.match(serialize('html'), /<li>\[x\] First task<\/li>/);
});

test('selected choices and action labels stay with nested paragraph content', t => {
    const { serialize } = page(t, `<div data-d-component="card">
        <button data-d-component="pressable"><div data-d-component="row"><p>Exodus</p></div></button>
        <button data-d-component="pressable" aria-pressed="true"><div data-d-component="row"><p>Kaya</p></div></button>
        <button data-d-component="button"><p>Next question</p></button></div>`);
    assert.match(serialize(), /- ✓ Kaya/);
    assert.match(serialize(), /Action: Next question/);
});

test('source badges omit only proven tiny decorations and separate the aggregate count', t => {
    const { serialize } = page(t, `<div data-d-component="box"><span data-d-inline role="button">
        <span style="width:12px;height:12px"><img src="https://example.com/favicon.png"></span>
        <span data-d-component="text" data-d-inline>example.com</span><span data-d-component="text" data-d-inline>+2</span></span>
        <span data-d-inline role="button"><img alt="Album sleeve" style="width:120px;height:120px" src="https://example.com/album.png">Album</span></div>`);
    const markdown = serialize();
    assert.match(markdown, /example\.com \+2/);
    assert.doesNotMatch(markdown, /favicon/);
    assert.match(markdown, /!\[Album sleeve\]\(https:\/\/example\.com\/album.png\)/);
});

test('SVGs expose source text as a readable equivalent and use local titles when text is absent', t => {
    const svg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><title>Audience</title><desc>By year</desc><text>1977: 120</text><text>1978: 180</text></svg>');
    const empty = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>');
    const { serialize } = page(t, `<div data-d-component="box"><h2>Attendance</h2><img data-d-component="svg" src="${svg}"></div>
        <div data-d-component="box"><h2>Tour route</h2><img data-d-component="svg" src="${empty}"></div>`);
    const markdown = serialize();
    assert.match(markdown, /Graphic text: Audience · By year · 1977\\: 120 · 1978\\: 180/);
    assert.match(markdown, /\[Image: Tour route\]/);
    assert.match(serialize('html'), /<p>Graphic text: Audience · By year · 1977: 120 · 1978: 180<\/p>/);
});

test('chart tables retain explicit column names and source units', t => {
    const bar = '<div data-d-component="box" style="width:50%;height:20px;background-color:rgb(50, 158, 134)"></div>';
    const row = (label, value) => `<div data-d-component="row"><p>${label}</p>${bar}<p>${value}</p></div>`;
    const { serialize } = page(t, `<div data-d-component="card"><div data-d-component="row"><p role="columnheader">Year</p><p role="columnheader">Revenue (€)</p></div>
        ${row('1977', '€120')}${row('1978', '€180')}</div><div data-d-component="card">${row('A', '10%')}${row('B', '20%')}</div>`);
    assert.match(serialize(), /\| Year \| Revenue \(€\) \|/);
    assert.match(serialize(), /\| Label \| Value \(%\) \|/);
    assert.match(serialize('html'), /<th scope="col">Year<\/th><th scope="col">Revenue \(€\)<\/th>/);
});

test('widget debug retains redacted accessibility evidence and matches ordinary export', t => {
    const svg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><title>Private audience</title><text>1977</text></svg>');
    const { dom } = page(t, `<div data-d-component="card"><button data-d-component="checkbox" role="checkbox" aria-checked="true" id="private-id"></button>
        <label for="private-id">Private task</label><button data-d-component="button" aria-pressed="true">Private action</button>
        <div data-d-component="slider"><span role="slider" aria-valuemin="1" aria-valuemax="10" aria-valuenow="4" aria-valuetext="Four visitors"></span><span data-mark>Four</span></div>
        <img data-d-component="svg" src="${svg}"></div>`);
    const options = { document: dom.window.document, format: 'markdown', notify: false, download: false };
    const ordinary = engine.exportConversation(options);
    const debug = engine.exportConversation({ ...options, debugWidgets: true });
    assert.equal(debug.content, ordinary.content);
    const fixture = new JSDOM(debug.widgetDebug.fixture);
    t.after(() => fixture.window.close());
    const markup = fixture.window.document.querySelector('article pre').textContent;
    assert.match(markup, /role="checkbox" aria-checked="true"/);
    assert.match(markup, /aria-pressed="true"/);
    assert.match(markup, /data-mark/);
    assert.match(markup, /aria-valuetext="xxxx xxxxxxxx"/);
    assert.doesNotMatch(debug.widgetDebug.fixture, /Private|private-id|Four visitors/);
    const reproduction = new JSDOM(markup);
    t.after(() => reproduction.window.close());
    const graphic = reproduction.window.document.querySelector('img');
    assert.match(decodeURIComponent(graphic.src), /<desc>xxxxxxx xxxxxxxx • 0000<\/desc>/);
});
