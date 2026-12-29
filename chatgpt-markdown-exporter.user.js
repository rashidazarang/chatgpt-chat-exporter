// ==UserScript==
// @name         ChatGPT Chat Exporter - Markdown
// @namespace    https://github.com/rashidazarang/chatgpt-chat-exporter
// @version      1.3.0
// @description  Save a ChatGPT conversation as ZIP with Markdown, PDF, JSON and attachments, or export individual formats
// @author       rashidazarang
// @homepageURL  https://github.com/rashidazarang/chatgpt-chat-exporter
// @supportURL   https://github.com/rashidazarang/chatgpt-chat-exporter/issues
// @downloadURL  https://github.com/rashidazarang/chatgpt-chat-exporter/raw/master/chatgpt-markdown-exporter.user.js
// @updateURL    https://github.com/rashidazarang/chatgpt-chat-exporter/raw/master/chatgpt-markdown-exporter.user.js
// @match        https://chat.openai.com/*
// @match        https://chatgpt.com/*
// @match        https://chatgpt.com/c/*
// @match        https://chat.com/*
// @grant        none
// @license      MIT
// ==/UserScript==

(() => {
    'use strict';

    (function initChatExporterEngine(root, factory) {
        const engine = factory();

        if (root) {
            root.ChatExporterEngine = engine;
        }

        if (typeof module !== 'undefined' && module.exports) {
            module.exports = engine;
        }
    })(typeof globalThis !== 'undefined' ? globalThis : this, function buildChatExporterEngine() {
        'use strict';

        const ENGINE_VERSION = '1.3.0';
        async function renderArchivePdf(doc, markdown, images = []) {
            const win = doc?.defaultView;
            const encoder = new TextEncoder();
            // Object 1 is the catalog, 2 the page tree, and 3 the shared fonts.
            const objects = [null, '<< /Type /Catalog /Pages 2 0 R >>', null, null];
            const add = value => `${objects.push(value) - 1} 0 R`;
            const stream = (data, extra = '') => add([`<< /Length ${data.length} ${extra} >>\nstream\n`, data, '\nendstream']);
            const fonts = ['Helvetica', 'Helvetica-Bold', 'Courier'].map((name, i) =>
                `/F${i} ${add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`)}`);
            const canvas = win?.CanvasRenderingContext2D && doc.createElement('canvas');
            let ctx;
            try {
                ctx = canvas && canvas.getContext('2d');
            } catch { /* Canvas may be disabled. Keep the text layer in that case. */ }

            // Only local pixels ever reach the PDF. Flatten transparency on white and
            // keep previews smaller than the original files supplied alongside it.
            function jpeg(width, height, paint) {
                canvas.width = width;
                canvas.height = height;
                ctx.fillStyle = 'white';
                ctx.fillRect(0, 0, width, height);
                paint();
                const url = canvas.toDataURL('image/jpeg', 0.92);
                if (!url.startsWith('data:image/jpeg;base64,')) throw new Error('JPEG encoding unavailable');
                const binary = win.atob(url.slice(url.indexOf(',') + 1));
                const data = new Uint8Array(binary.length);
                for (let i = 0; i < data.length; i++) data[i] = binary.charCodeAt(i);
                return stream(data, `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`);
            }

            const previews = new Map(images.map(image => [image.path, { data: image.data }]));
            async function preview(image) {
                if (!ctx || !win.createImageBitmap || image.attempted) return;
                image.attempted = true;
                let bitmap;
                try {
                    bitmap = await win.createImageBitmap(new win.Blob([image.data]));
                    const scale = Math.min(1, 1032 / bitmap.width, 880 / bitmap.height);
                    const width = Math.max(1, Math.round(bitmap.width * scale));
                    const height = Math.max(1, Math.round(bitmap.height * scale));
                    const ref = jpeg(width, height, () => ctx.drawImage(bitmap, 0, 0, width, height));
                    image.preview = { ref, width: width / 2, height: height / 2 };
                } catch {
                    // Retain the caption and path even when the image cannot decode.
                } finally {
                    bitmap?.close();
                }
            }

            // Standard PDF fonts cover Western text. Give other scripts local Type 3
            // glyphs with explicit Unicode mappings so copying and searching still work.
            // Paint joined characters together, including emoji sequences.
            const glyphs = new Map();
            const extraFonts = [];
            function glyph(text) {
                if (glyphs.has(text)) return glyphs.get(text);
                let group = extraFonts.at(-1);
                if (!group || group.length === 100) {
                    group = [];
                    extraFonts.push(group);
                }
                const code = (group.length + 1).toString(16).padStart(2, '0');
                const name = `G${code}`;
                let width = 600;
                let picture = '';
                let draw = 'BT /F0 1000 Tf (?) Tj ET';
                if (ctx) {
                    try {
                        const font = '48px sans-serif';
                        ctx.font = font;
                        const pixels = Math.max(1, Math.min(2700, Math.ceil(ctx.measureText(text).width)));
                        width = Math.round(pixels * 1000 / 48);
                        picture = jpeg(pixels, 72, () => {
                            ctx.font = font;
                            ctx.direction = rightToLeft.test(text) ? 'rtl' : 'ltr';
                            ctx.textAlign = 'left';
                            ctx.fillStyle = '#172b38';
                            ctx.fillText(text, 0, 52, pixels);
                        });
                        draw = `${width} 0 0 1500 0 -417 cm /${name} Do`;
                    } catch { /* Text extraction still has the Unicode mapping. */ }
                }
                const unicode = utf16Hex(text);
                const proc = stream(`${width} 0 d0\n${draw}`);
                group.push({ name, code, unicode, proc, width, picture });
                const result = { font: extraFonts.length, code };
                glyphs.set(text, result);
                return result;
            }

            function utf16Hex(text) {
                let hex = '';
                for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, '0');
                return hex;
            }

            function unicodeFonts() {
                extraFonts.forEach((group, i) => {
                    const cmap = stream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap
        /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
        /CMapName /Unicode${i} def /CMapType 2 def
        1 begincodespacerange <00> <FF> endcodespacerange
        ${group.length} beginbfchar
        ${group.map(g => `<${g.code}> <${g.unicode}>`).join('\n')}
        endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`);
                    const maxWidth = Math.max(...group.map(g => g.width));
                    const ref = add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 -417 ${maxWidth} 1083] /FontMatrix [0.001 0 0 0.001 0 0]
        /FirstChar 1 /LastChar ${group.length} /Widths [${group.map(g => g.width).join(' ')}]
        /Encoding << /Type /Encoding /Differences [1 ${group.map(g => '/' + g.name).join(' ')}] >>
        /CharProcs << ${group.map(g => `/${g.name} ${g.proc}`).join(' ')} >> /ToUnicode ${cmap}
        /Resources << /Font << ${fonts[0]} >> /XObject << ${group.filter(g => g.picture).map(g => `/${g.name} ${g.picture}`).join(' ')} >> >> >>`);
                    fonts.push(`/U${i + 1} ${ref}`);
                });
            }

            const punctuation = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ';
            const rightToLeft = /[\u0590-\u08ff]/;
            const segmenter = typeof Intl.Segmenter === 'function' && new Intl.Segmenter(undefined, { granularity: 'grapheme' });
            function* graphemes(text) {
                if (!/[^\x00-\xff]/.test(text)) {
                    yield* text;
                } else if (segmenter) {
                    for (const { segment } of segmenter.segment(text)) yield segment;
                } else {
                    // Older engines: keep combining marks, flags and joined emoji together.
                    const clusters = /\p{Regional_Indicator}{2}|.[\p{Mark}\p{Emoji_Modifier}]*(?:\u200d.[\p{Mark}\p{Emoji_Modifier}]*)*/gsu;
                    for (const match of text.matchAll(clusters)) yield match[0];
                }
            }

            const needsGlyph = c => c.length > 1 || (c.charCodeAt(0) > 255 && !punctuation.includes(c));

            // The PDF's Unicode runs are bounded in code points, but must break only
            // between complete graphemes, just like the lines they belong to.
            function* textRuns(text) {
                let run = '', points = 0;
                for (const c of graphemes(text)) {
                    const count = needsGlyph(c) ? Array.from(c).length : 0;
                    if (run && (Boolean(count) !== Boolean(points) || points + count > 48)) {
                        yield run;
                        run = '';
                        points = 0;
                    }
                    const index = !count && c.charCodeAt(0) > 255 ? punctuation.indexOf(c) : -1;
                    run += index < 0 ? c : String.fromCharCode(128 + index);
                    points += count;
                }
                if (run) yield run;
            }

            function textCommands(text, font, size) {
                const unicode = run => {
                    const g = glyph(run);
                    return `/U${g.font} ${size} Tf <${g.code}> Tj `;
                };
                // Keep bidirectional runs together so the browser can shape them.
                if (ctx && rightToLeft.test(text) && text.length <= 120) return unicode(text);
                let result = '';
                for (const run of textRuns(text)) {
                    if (/[^\x00-\xff]/.test(run)) {
                        result += unicode(run);
                    } else {
                        // Escape delimiters and write non-ASCII bytes as octal, never
                        // copying raw user data into PDF instructions.
                        const literal = run.replace(/[()\\\x80-\xff]/g, c =>
                            '\\' + (c.charCodeAt(0) < 128 ? c : c.charCodeAt(0).toString(8)));
                        result += `/F${font} ${size} Tf (${literal}) Tj `;
                    }
                }
                return result;
            }

            // Wrap by estimated glyph advance, splitting unbroken URLs and code in a
            // single pass. Keep a little slack for font substitutions in PDF readers.
            const widths = new Map();
            function advance(c, font) {
                const unicode = needsGlyph(c);
                if (unicode && (!ctx || c.charCodeAt(0) > 0x2000)) return 1.1;
                if (font === 2 && !unicode) return 0.6;
                const key = font + c;
                if (!widths.has(key)) {
                    if (ctx) {
                        ctx.font = unicode ? '100px sans-serif' : `${font ? 'bold ' : ''}100px Arial, sans-serif`;
                        widths.set(key, Math.max(0.25, ctx.measureText(c).width / 100));
                    } else {
                        widths.set(key, /[iIl.,'! ]/.test(c) ? 0.34 : /[a-z0-9]/.test(c) && !/[mw]/.test(c) ? 0.62 : 1);
                    }
                }
                return widths.get(key);
            }

            function* wrap(text, font, size) {
                const limit = 494 / size;
                let line = '', width = 0, space = 0, before = 0;
                for (const c of graphemes(text)) {
                    const step = advance(c, font);
                    if (width + step > limit && line) {
                        if (space && space < line.length) {
                            yield line.slice(0, space);
                            line = line.slice(space);
                            width -= before;
                        } else {
                            yield line;
                            line = '';
                            width = 0;
                        }
                        space = 0;
                    }
                    line += c;
                    width += step;
                    if (c === ' ') {
                        space = line.length;
                        before = width;
                    }
                }
                if (line) yield line;
            }

            const pages = [];
            let lines = [], pictures = [], y = 744;
            function finishPage() {
                const count = pages.length + 1;
                lines.push(`0.44 g BT /F0 9 Tf 48 29 Td (Chat Exporter   /   ${count}) Tj ET`);
                const content = stream(lines.join('\n'));
                pages.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${content} /Resources << /Font 3 0 R /XObject << ${pictures.join(' ')} >> >> >>`));
                lines = [];
                pictures = [];
                y = 744;
            }
            function fit(height) {
                if (y - height < 50) finishPage();
            }

            let fence = '', recap = false;
            for (let line of markdown.split(/\r?\n/)) {
                const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
                if (marker && (!fence || (marker[1].startsWith(fence) && !marker[2].trim()))) {
                    fence = fence ? '' : marker[1];
                    y -= 4;
                    continue;
                }
                if (!line.trim()) {
                    y -= fence ? 13 : 5;
                    continue;
                }
                if (!fence && line === '---') {
                    if (y > 72) lines.push(`0.84 G 0.5 w 48 ${y - 3} m 564 ${y - 3} l S`);
                    y -= 12;
                    continue;
                }
                const heading = !fence && /^(#{1,6})\s+/.exec(line);
                // Local links on their own line double as file captions in print.
                const caption = !fence && /^!?\[((?:\\.|[^\[\]\\])*)\]\(((?:files|images)\/[^()\s]+)\)$/.exec(line);
                if (caption) {
                    let path = caption[2];
                    try { path = decodeURIComponent(path); } catch { /* Keep a literal percent. */ }
                    const label = caption[1].replace(/\\([\[\]\\])/g, '$1');
                    line = label ? label + '  ·  ' + path : path;
                }
                const size = fence ? 9 : caption ? 10 : heading ? [0, 21, 16, 13, 12, 11, 11][heading[1].length] : 11;
                const font = fence ? 2 : heading ? 1 : 0;
                if (heading) {
                    line = line.slice(heading[0].length);
                    fit(size + 36);
                }
                if (!fence) {
                    line = line.replace(/^\*\*([^*]+)\*\*/, '$1');
                    if (line.startsWith('<small><strong>Reasoning / progress:</strong>')) recap = true;
                    if (recap) {
                        recap = !line.endsWith('</small>');
                        line = line.replace(/<\/?(?:small|strong)>|<br>/g, '')
                            .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
                            .replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
                    }
                }
                line = line.replaceAll('\t', '    ').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').normalize('NFC');
                for (const part of wrap(line, font, size)) {
                    fit(size + 5);
                    y -= size;
                    const color = heading ? '0.02 0.36 0.34' : caption ? '0.26 0.36 0.40' : '0.09 0.16 0.22';
                    lines.push(`${color} rg BT 48 ${y} Td ${textCommands(part, font, size)}ET`);
                    y -= 5;
                }
                if (!fence && previews.size) {
                    for (const match of line.matchAll(/\bimages\/image-\d+\.\w+\b/g)) {
                        const image = previews.get(match[0]);
                        if (!image) continue;
                        await preview(image);
                        if (!image.preview) continue;
                        const { ref, width, height } = image.preview;
                        fit(height + 12);
                        y -= height + 6;
                        const name = 'I' + pictures.length;
                        pictures.push(`/${name} ${ref}`);
                        lines.push(`q ${width} 0 0 ${height} 48 ${y} cm /${name} Do Q`);
                        y -= 6;
                    }
                }
            }
            finishPage();
            unicodeFonts();
            objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${pages.join(' ')}] >>`;
            objects[3] = `<< ${fonts.join(' ')} >>`;

            const chunks = [], offsets = [];
            let length = 0;
            function write(part) {
                const bytes = typeof part === 'string' ? encoder.encode(part) : part;
                chunks.push(bytes);
                length += bytes.length;
            }
            write('%PDF-1.7\n');
            for (let i = 1; i < objects.length; i++) {
                offsets.push(String(length).padStart(10, '0') + ' 00000 n \n');
                write(`${i} 0 obj\n`);
                const object = objects[i];
                if (Array.isArray(object)) object.forEach(write);
                else write(object);
                write('\nendobj\n');
            }
            write(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`);
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.length;
            }
            return bytes;
        }

        // Pixels of slack when deciding the scroll container has reached its end.
        const BOTTOM_TOLERANCE = 4;

        // Scroll steps that neither advance nor capture anything before the sweep
        // gives up, so a virtualizer that drags scrollTop backwards gets retries.
        const MAX_SCROLL_STALLS = 5;

        // Wall-clock budget for a full sweep. Step counts alone can't bound it —
        // a provider that keeps changing height would hold the page for minutes.
        const DEFAULT_MAX_DURATION = 120000;

        // Scroll steps a sweep may take. The wall clock is the real bound; this
        // only stops a loop that costs no time. A 166-message conversation in a
        // short window needed 730 steps, so 400 cut it off halfway.
        const DEFAULT_MAX_SCROLL_STEPS = 2000;

        // How long a sweep holds the top of what is loaded, waiting for older
        // history, before taking it for the start of the conversation. Signed-in
        // ChatGPT loads history in batches that arrived 1-6 s apart on a real
        // conversation (verified live 2026-09-27).
        const HISTORY_WAIT = 8000;

        // Wall-clock cap on reading the page's own image files after a sweep.
        // They are local, so this only guards against a read that never returns.
        const PAGE_MEDIA_MAX_DURATION = 60000;
        const DEFAULT_IMAGE_RASTERIZATION_ATTEMPTS = 3;
        const DEFAULT_IMAGE_RASTERIZATION_RETRY_DELAY_MS = 100;

        // How long to watch the newest answer before deciding it has stopped
        // growing. Short enough not to be felt on an idle conversation.
        const STREAM_SETTLE_INTERVAL = 250;

        // How long the conversation container must stop mutating before a scroll
        // step counts as rendered. The sweep used to sleep a fixed scrollDelay per
        // step whether or not the virtualizer had already finished — on a long
        // conversation that is most of the export's wall clock.
        const RENDER_QUIET_INTERVAL = 60;

        // Total time the sweep will wait for a hidden tab to come back before
        // giving up and exporting what is on the page. Separate from maxDuration:
        // waiting on the reader is not the export spending its budget.
        const MAX_HIDDEN_WAIT = 60000;

        // How often a long sweep says where it has got to. Minutes of silence read
        // as a hang.
        const PROGRESS_INTERVAL = 5000;
        // Random run token so conversation text can never collide with (or inject
        // through) the internal block placeholders used during serialization.
        const MARKER_PREFIX = `__CHAT_EXPORTER_BLOCK_${Math.random().toString(36).slice(2, 10)}_`;

        // The element that owns one turn — the message plus whatever the provider
        // renders beside it. ChatGPT puts uploaded media outside the role node, so
        // the turn wrapper is what has to be read (issues #32, #33). This is a
        // per-provider concept and lives in PROVIDERS below; a provider whose
        // message element *is* the whole turn names that element instead.
        const CHATGPT_TURN_SELECTOR = [
            'section[data-testid^="conversation-turn-"]',
            'article[data-testid*="conversation-turn"]',
            'div[data-testid^="conversation-turn-"]',
            'div[data-testid="conversation-turn"]',
            '.group\\/conversation-turn',
            'li[data-message-role]'
        ].join(', ');

        // Gemini's own wrapper, .conversation-container, holds a *pair* — one
        // user-query and one model-response. Scoping a message to it would hand
        // both turns to selectContentRoot, which sorts candidates by text length:
        // the pair would win and every answer would be prefixed with its question.
        // The message element is the turn here.
        const GEMINI_TURN_SELECTOR = 'user-query, model-response';

        const MESSAGE_TIMESTAMP_SELECTOR = [
            'time[datetime]',
            'time[data-testid*="timestamp"]',
            '[data-message-timestamp]',
            '[data-created-at]',
            '[data-create-time]'
        ].join(', ');

        const METADATA_FETCH_TIMEOUT = 5000;
        const METADATA_MAX_DURATION = 15000;
        // The primary conversation can be megabytes; optional metadata should
        // still fail quickly. Keep their budgets separate (issue #41).
        const CONVERSATION_FETCH_TIMEOUT = 60000;
        const CONVERSATION_MAX_DURATION = 120000;
        // Images cost two requests each and are what a reader misses first. One
        // fixed 15s budget embedded the first few of a conversation's images and
        // left the rest as placeholders (41 of 48 in a real export), so the image
        // budget grows with how many there are, within a cap.
        const ATTACHMENT_FETCH_TIMEOUT = 15000;
        const ATTACHMENT_TIME_PER_IMAGE = 3000;
        const ATTACHMENT_MAX_DURATION = 180000;
        const MAX_EMBEDDED_IMAGE_BYTES = 20 * 1024 * 1024;
        const MAX_TOTAL_EMBEDDED_IMAGE_BYTES = 50 * 1024 * 1024;

        // ChatGPT's private API is reached through the page's own session. The
        // bearer token the app uses lives behind the session endpoint; the accounts
        // endpoint names the workspaces the reader may act as.
        const CHATGPT_SESSION_ENDPOINT = '/api/auth/session';
        const CHATGPT_ACCOUNTS_ENDPOINT = '/backend-api/accounts/check/v4-2023-04-27';

        // A refused request comes back as 404 carrying one of these codes instead
        // of 401/403, so the status line alone cannot say why it failed.
        const CHATGPT_AUTH_ERROR_CODES = new Set([
            'conversation_inaccessible',
            'account_deactivated',
            'unauthorized',
            'invalid_token',
            'token_expired'
        ]);

        const PROVIDERS = {
            chatgpt: {
                id: 'chatgpt',
                assistantName: 'ChatGPT',
                sourceLabel: 'chatgpt.com',
                defaultTitle: 'Conversation with ChatGPT',
                // "ChatGPT: <tagline>" is the site's own title, which a logged-out
                // or temporary chat keeps; it never names a conversation.
                genericTitlePattern: /^(?:chatgpt|new chat|untitled|chat|chatgpt\s*:.*)$/i,
                turnSelector: CHATGPT_TURN_SELECTOR,
                documentTitleSuffix: /\s*[-–—|]\s*ChatGPT\s*$/i,
                messageSelectors: [
                    // Three transcript generations are served at once:
                    // role-tagged divs; an <ol> of <li data-message-role> items
                    // (logged out, verified live 2026-09-25); and units keyed
                    // "…:user" / "…:assistant" inside a [data-turn-key] that holds
                    // a prompt *and* its answer (signed in, verified live
                    // 2026-09-27). A generated image there has no key, only the
                    // message ids of its tool record. One entry, so none reads as
                    // drift in the doctor.
                    'div[data-message-author-role], li[data-message-role], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"], [data-chatgpt-search-message-ids]:not([data-chatgpt-search-unit-key])',
                    'article[data-testid*="conversation-turn"]',
                    'div[data-testid="conversation-turn"]',
                    '.group\\/conversation-turn',
                    '[data-testid*="message"], [data-message-id], [data-message-author]'
                ],
                contentSelectors: [
                    '.markdown, .prose, [class*="markdown"], [class*="prose"]',
                    '[data-message-content], [data-testid*="content"]',
                    '.whitespace-pre-wrap, [class*="whitespace"]'
                ],
                // ChatGPT keeps the conversation name in document.title. Its
                // message bodies also contain ordinary h1 elements, so preferring
                // the selector cascade makes the title depend on which virtualized
                // answer happens to be mounted when export starts.
                preferDocumentTitle: true,
                titleSelectors: [
                    '[class*="conversation-title"]',
                    '[data-testid*="conversation-title"]'
                ]
            },
            gemini: {
                id: 'gemini',
                assistantName: 'Gemini',
                sourceLabel: 'gemini.google.com',
                defaultTitle: 'Conversation with Gemini',
                // A temporary chat's tab is just "Google Gemini".
                genericTitlePattern: /^(?:gemini|google gemini|new chat|untitled|chat|bard)$/i,
                turnSelector: GEMINI_TURN_SELECTOR,
                // Live Gemini titles its tab "<name> - Google Gemini"; every
                // titleSelector below misses, so that suffix reached the export
                // and the filename verbatim.
                documentTitleSuffix: /\s*[-–—|]\s*(?:Google\s+)?Gemini\s*$/i,
                messageSelectors: [
                    'user-query, model-response',
                    '[data-test-id="conversation-turn"]',
                    '[data-testid="conversation-turn"]',
                    '[data-message-author-role]',
                    '[class*="conversation-turn"]',
                    '[role="listitem"]'
                ],
                contentSelectors: [
                    'message-content',
                    '.query-text',
                    '.response-container',
                    '.markdown, .prose, [class*="markdown"], [class*="prose"]'
                ],
                // Verified live: Gemini's tab title IS the conversation name, and
                // nothing in its DOM reliably carries it. [class*="conversation-title"]
                // matched the model picker and exported a conversation titled
                // "Flash-Lite", so it is gone rather than merely outranked.
                preferDocumentTitle: true,
                titleSelectors: [
                    'h1:not([class*="hidden"])',
                    '[data-testid*="conversation-title"]',
                    '[aria-label*="conversation"]'
                ]
            }
        };

        function resolveDocument(doc) {
            if (doc) return doc;
            if (typeof document !== 'undefined') return document;
            throw new Error('ChatExporterEngine requires a document.');
        }

        function getWindow(doc) {
            return doc.defaultView || (typeof window !== 'undefined' ? window : null);
        }

        // A callback, never a DOM node: the engine is used headless in tests and
        // must not grow a dependency on a document it can draw into. A listener
        // that throws is the listener's problem, never the export's.
        function emitSafely(options, event) {
            if (typeof options?.onProgress !== 'function') return;
            try {
                options.onProgress(event);
            } catch (error) {
                // A broken progress UI must not cost the reader their export.
            }
        }

        function now(win) {
            const clock = win?.performance || (typeof performance !== 'undefined' ? performance : null);
            return typeof clock?.now === 'function' ? clock.now() : Date.now();
        }

        // The reader's calendar day, not UTC's: an evening export in the Americas
        // was dated tomorrow, in its header and its file name.
        function formatDate(date = new Date()) {
            const pad = value => String(value).padStart(2, '0');
            return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        }

        function sanitizeHtml(value) {
            return String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        }

        function normalizeWhitespace(value) {
            return String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        }

        function messageScope(element, provider) {
            const selector = provider?.turnSelector;
            if (!element || !selector || typeof element.closest !== 'function') return element;
            try {
                return element.closest(selector) || element;
            } catch (error) {
                return element;
            }
        }

        function providerMessageId(element, provider) {
            const scope = messageScope(element, provider);
            const carrier = [element, scope, scope?.querySelector?.('[data-message-id], [data-message-uuid]')]
                .find(candidate => candidate?.getAttribute?.('data-message-id') || candidate?.getAttribute?.('data-message-uuid'));
            if (carrier) return carrier.getAttribute('data-message-id') || carrier.getAttribute('data-message-uuid') || '';
            // The signed-in transcript lists the messages a unit renders,
            // space-separated: an answer's own id twice, or one id per image in a
            // gallery (verified live 2026-09-27).
            const unit = [element, scope].find(candidate => candidate?.getAttribute?.('data-chatgpt-search-message-ids'));
            if (unit) return unit.getAttribute('data-chatgpt-search-message-ids').trim();
            // The logged-out transcript keys each <li data-message-role> by the
            // message's own id instead of a data attribute.
            const turn = [element, scope].find(candidate => candidate?.hasAttribute?.('data-message-role') && candidate.id);
            return turn ? turn.id : '';
        }

        // One id, or the several a signed-in transcript unit renders.
        function providerIds(value) {
            return String(value || '').split(/\s+/).filter(Boolean);
        }

        function timestampIso(value) {
            if (value === null || value === undefined || value === '') return '';

            let date;
            if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
                const numeric = Number(value);
                if (!Number.isFinite(numeric) || numeric <= 0) return '';
                date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
            } else {
                date = new Date(String(value));
            }

            return Number.isNaN(date.getTime()) ? '' : date.toISOString();
        }

        function formatMessageTimestamp(value, doc) {
            const iso = timestampIso(value);
            if (!iso) return '';

            const date = new Date(iso);
            const win = getWindow(doc);
            const DateTimeFormat = win?.Intl?.DateTimeFormat || Intl.DateTimeFormat;
            try {
                return new DateTimeFormat(undefined, {
                    weekday: 'short',
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit'
                }).format(date);
            } catch (error) {
                return iso;
            }
        }

        function extractMessageTimestamp(element, provider) {
            const scope = messageScope(element, provider);
            const timeElement = scope?.querySelector?.(MESSAGE_TIMESTAMP_SELECTOR) || null;
            const sources = [timeElement, element, scope].filter(Boolean);
            let raw = '';

            for (const source of sources) {
                raw = source.getAttribute?.('datetime') ||
                    source.getAttribute?.('data-message-timestamp') ||
                    source.getAttribute?.('data-created-at') ||
                    source.getAttribute?.('data-create-time') || '';
                if (raw) break;
            }

            const iso = timestampIso(raw);
            const visible = normalizeWhitespace(
                timeElement?.textContent ||
                timeElement?.getAttribute?.('aria-label') ||
                timeElement?.getAttribute?.('title') || ''
            );

            if (!iso && !visible) return null;
            return {
                timestamp: visible || formatMessageTimestamp(iso, element?.ownerDocument),
                timestampIso: iso
            };
        }

        function getClassName(element) {
            const className = element?.className;
            if (!className) return '';
            if (typeof className === 'string') return className;
            return className.baseVal || '';
        }

        function queryAll(root, selector) {
            if (!root || !selector) return [];

            try {
                return Array.from(root.querySelectorAll(selector));
            } catch (error) {
                console.warn('[Chat Exporter] Selector failed:', selector, error);
                return [];
            }
        }

        function matches(element, selector) {
            if (!element || !selector || typeof element.matches !== 'function') return false;

            try {
                return element.matches(selector);
            } catch (error) {
                return false;
            }
        }

        function getText(element) {
            if (!element) return '';
            const innerText = typeof element.innerText === 'string' ? element.innerText : '';
            return (innerText || element.textContent || '').replace(/\u00a0/g, ' ').trim();
        }

        function collectTextWithBreaks(node) {
            if (!node) return '';

            if (node.nodeType === 3) {
                return node.nodeValue || '';
            }

            if (node.nodeType !== 1) {
                return '';
            }

            const tag = node.tagName.toLowerCase();
            if (tag === 'br') return '\n';
            if (['script', 'style', 'button', 'svg'].includes(tag)) return '';

            const before = ['div', 'p', 'li', 'tr', 'section', 'article'].includes(tag) ? '\n' : '';
            const after = ['div', 'p', 'li', 'tr', 'section', 'article'].includes(tag) ? '\n' : '';
            return before + Array.from(node.childNodes).map(collectTextWithBreaks).join('') + after;
        }

        // Code keeps every newline its text holds, blank lines included — two
        // between Python definitions are style, and collapsing runs of them was
        // an edit. Line elements (a <div> per line) end a line exactly once.
        function collectCodeText(node) {
            let text = '';
            const endLine = () => {
                if (text && !text.endsWith('\n')) text += '\n';
            };
            const walk = current => {
                if (current.nodeType === 3) {
                    text += current.nodeValue || '';
                    return;
                }
                if (current.nodeType !== 1) return;
                const tag = current.tagName.toLowerCase();
                if (tag === 'br') {
                    text += '\n';
                    return;
                }
                if (['script', 'style', 'button', 'svg'].includes(tag)) return;
                const line = ['div', 'p', 'li', 'tr', 'section', 'article'].includes(tag);
                if (line) endLine();
                current.childNodes.forEach(walk);
                if (line) endLine();
            };
            walk(node);
            return text;
        }

        function getCodeText(element) {
            if (!element) return '';

            // innerText is unreliable here: serialization works on detached clones,
            // where browsers fall back to textContent and drop the line breaks that
            // come from element boundaries or <br> tags (issue #25).
            return collectCodeText(element).replace(/\u00a0/g, ' ').trimEnd();
        }

        function normalizeCodeText(value) {
            return String(value ?? '')
                .replace(/\r\n?/g, '\n')
                .replace(/\u00a0/g, ' ')
                .replace(/^\n+/, '')
                .replace(/\n+$/, '');
        }

        function isPreWrapElement(element) {
            if (!element || element.nodeType !== 1) return false;
            if (element.hasAttribute?.('data-chat-exporter-pre-wrap')) return true;
            if (getClassName(element).includes('whitespace-pre-wrap')) return true;
            const style = element.getAttribute?.('style') || '';
            return /white-space\s*:\s*(pre-wrap|break-spaces)/i.test(style);
        }

        // Clones lose stylesheet-driven formatting, so inspect the live tree and
        // tag elements whose computed white-space preserves author line breaks.
        // cloneNode(true) yields an identical tree order, letting both element
        // lists line up index-for-index.
        function annotatePreWrapElements(original, clone) {
            const win = original?.ownerDocument ? getWindow(original.ownerDocument) : null;
            if (!win || typeof win.getComputedStyle !== 'function') return;

            const originalElements = [original, ...queryAll(original, '*')];
            const cloneElements = [clone, ...queryAll(clone, '*')];

            originalElements.forEach((element, index) => {
                const cloneElement = cloneElements[index];
                if (!cloneElement || typeof cloneElement.setAttribute !== 'function') return;

                try {
                    const whiteSpace = win.getComputedStyle(element)?.whiteSpace || '';
                    if (whiteSpace === 'pre-wrap' || whiteSpace === 'break-spaces') {
                        cloneElement.setAttribute('data-chat-exporter-pre-wrap', '');
                    }
                } catch (error) {
                    // Computed style can fail on foreign elements; class and inline
                    // style detection in isPreWrapElement still applies.
                }
            });
        }

        // Tags that carry their own Markdown meaning, and the rendered structure
        // that proves an element holds formatted content rather than typed text.
        const MARKDOWN_STRUCTURE_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'table', 'strong', 'b', 'em', 'i']);
        const MARKDOWN_STRUCTURE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, pre, code, table, strong, b, em, i, hr';

        // Pre-wrap marks text whose line breaks are the author's own. It is not
        // proof of that by itself: Gemini sets white-space: pre-wrap on its whole
        // rendered answer, and reading that verbatim flattened every heading,
        // list and bold run into plain text. Only the top of a pre-wrap region
        // can be typed text, and only if nothing rendered sits inside it — the
        // spans beside a <b> in Gemini's paragraphs inherit pre-wrap too.
        function isVerbatimTextElement(element) {
            return !MARKDOWN_STRUCTURE_TAGS.has(element.tagName.toLowerCase()) &&
                isPreWrapElement(element) &&
                !isPreWrapElement(element.parentElement) &&
                !element.querySelector(MARKDOWN_STRUCTURE_SELECTOR);
        }

        function preWrapText(element) {
            return collectTextWithBreaks(element)
                .replace(/\u00a0/g, ' ')
                .replace(/[ \t]+\n/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .replace(/^\n+/, '')
                .trimEnd();
        }

        function markdownFenceFor(code) {
            const runs = String(code ?? '').match(/`{3,}/g) || [];
            const longest = runs.reduce((max, run) => Math.max(max, run.length), 2);
            return '`'.repeat(longest + 1);
        }

        function safeInfoString(lang) {
            return String(lang || '').replace(/[^a-zA-Z0-9_+#.-]/g, '');
        }

        function createTextNode(reference, text) {
            return reference.ownerDocument.createTextNode(text);
        }

        function addReplacement(replacements, value) {
            const marker = `${MARKER_PREFIX}${replacements.length}__`;
            replacements.push({ marker, value });
            return marker;
        }

        function restoreReplacements(value, replacements) {
            return replacements.reduce((result, replacement) => result.replaceAll(replacement.marker, replacement.value), value);
        }

        function splitMarkdownFencedBlocks(value) {
            const source = String(value ?? '');
            const pattern = /(?:^|\n)(`{3,})[^\n]*\n[\s\S]*?\n\1(?=\n|$)/g;
            const segments = [];
            let cursor = 0;
            let match;

            while ((match = pattern.exec(source)) !== null) {
                if (match.index > cursor) {
                    segments.push({ type: 'text', value: source.slice(cursor, match.index) });
                }

                segments.push({ type: 'code', value: match[0] });
                cursor = match.index + match[0].length;
            }

            if (cursor < source.length) {
                segments.push({ type: 'text', value: source.slice(cursor) });
            }

            return segments;
        }

        // Only trims trailing whitespace and collapses blank-line runs. Leading
        // indentation is intentional (nested lists), and text extracted from the
        // DOM is already entity-decoded, so un-escaping here would corrupt
        // conversations that literally discuss &amp;-style entities.
        function cleanMarkdownText(value) {
            return String(value ?? '')
                .replace(/[ \t]+\n/g, '\n')
                .replace(/\n (?=\S)/g, '\n')
                .replace(/\n{3,}/g, '\n\n');
        }

        function cleanMarkdown(markdown) {
            const segments = splitMarkdownFencedBlocks(markdown);
            return segments.map((segment, index) => {
                if (segment.type === 'code') return segment.value;
                const text = cleanMarkdownText(segment.value);
                // A fence's match starts with the newline before it, so text that
                // already ended its paragraph would leave two blank lines.
                return segments[index + 1]?.type === 'code' ? text.replace(/\n+$/, '\n') : text;
            }).join('').trim();
        }

        function escapeMarkdownLinkText(value) {
            return String(value ?? '')
                .replace(/\\/g, '\\\\')
                .replace(/([\[\]])/g, '\\$1');
        }

        function escapeMarkdownUrl(value) {
            return String(value ?? '')
                .replace(/\\/g, '%5C')
                .replace(/\(/g, '%28')
                .replace(/\)/g, '%29')
                .replace(/\s/g, '%20');
        }

        function isUnsafeHref(href) {
            // Browsers ignore whitespace and control characters inside a scheme, so
            // "java\tscript:…" navigates just fine — strip them before testing or
            // the check is trivially bypassed.
            const lower = String(href || '').replace(/[\s\u0000-\u001f]/g, '').toLowerCase();
            return !lower ||
                lower.startsWith('javascript:') ||
                lower.startsWith('data:') ||
                lower.startsWith('vbscript:') ||
                lower.startsWith('#');
        }

        function topLevelElements(elements) {
            return elements.filter(element => !elements.some(other => other !== element && other.contains(element)));
        }

        // Content that can sit inside a <button>: a control never holds paragraphs
        // or lists, so a button that does is a wrapper around the message itself.
        const BUTTON_CONTENT_SELECTOR = 'p, pre, blockquote, ul, ol, table, h1, h2, h3, h4, h5, h6, [data-user-message-copy]';

        function removeUiElements(clone) {
            // Message content can live inside a button. The 2026 ChatGPT transcript
            // wraps every prompt in <button data-user-message-bubble>, and uploaded
            // images are clickable previews; removing either button deleted the
            // only copy, so short prompts and images vanished (issues #40, #43).
            queryAll(clone, 'button').forEach(button => {
                if (button.closest('pre, code, [data-chat-exporter-ui]')) return;
                if (matches(button, '[data-user-message-bubble]') || button.querySelector(BUTTON_CONTENT_SELECTOR)) {
                    button.replaceWith(...button.childNodes);
                    return;
                }
                const media = queryAll(button, 'img, canvas, video, audio');
                if (media.length) button.replaceWith(...media);
            });
            const uiSelector = [
                'button',
                'svg',
                'style',
                // MathJax v2 keeps its TeX source in <script type="math/tex">, and
                // this ran before processMath — so that source was stripped before
                // anything could read it, and the branch handling it was dead code.
                'script:not([type^="math/tex"])',
                'textarea',
                'input',
                '[contenteditable="true"]',
                // Screen-reader-only labels are not conversation content. ChatGPT
                // puts "ChatGPT said:" / "You said:" in an h4.sr-only sized 1x1px,
                // which reached every exported message as a redundant "####"
                // heading. Matched by class rather than by text, so a message that
                // legitimately ends a heading with "said:" is untouched.
                '[class*="sr-only"]',
                '[class*="visually-hidden"]',
                '[class*="visuallyhidden"]',
                // The 2026 transcripts use atomic class names, so their "You
                // said:" / "ChatGPT said:" labels, action rows, copy controls and
                // popovers are only recognizable by their data attributes.
                '[data-message-attribution]',
                'h4[data-conversation-role]',
                '[data-message-actions]',
                '[data-message-content-controls]',
                '[popover]',
                '[class*="regenerate"]',
                '[class*="copy-button"]',
                '[data-testid*="copy"]',
                '[data-test-id*="copy"]',
                '[aria-label*="Copy"]',
                '[aria-label*="copy"]',
                '[aria-label*="More"]',
                '[aria-label*="more"]'
            ].join(',');

            queryAll(clone, uiSelector).forEach(element => element.remove());
        }

        function detectLanguage(block) {
            const codeElement = matches(block, 'code') ? block : block.querySelector('code');
            const sources = [
                block.getAttribute?.('data-language'),
                block.getAttribute?.('language'),
                block.getAttribute?.('lang'),
                codeElement?.getAttribute?.('data-language'),
                codeElement?.getAttribute?.('language'),
                codeElement?.getAttribute?.('lang'),
                codeElement?.className,
                block.getAttribute?.('aria-label')
            ].filter(Boolean).map(String);

            for (const source of sources) {
                const languageMatch = source.match(/language-([a-zA-Z0-9_+#.-]+)/);
                if (languageMatch) return languageMatch[1].toLowerCase();
                if (/^[a-zA-Z0-9_+#.-]{1,24}$/.test(source) && !/^(code|copy|download)$/i.test(source)) {
                    return source.toLowerCase();
                }
            }

            // A header is chrome beside the code, never the code itself: Gemini
            // marks its <code> data-test-id="code-content", and taking that as the
            // header turned `print("hello")` into the fence's language.
            const header = queryAll(block, '[class*="sticky"], [class*="code-header"], [class*="code-block-decoration"], [data-testid*="code"], [data-test-id*="code"], .code-language, .code-lang, [slot="header"]')
                .find(candidate => !matches(candidate, 'pre, code') && !candidate.closest('code') && !candidate.querySelector('pre, code'));
            const headerText = normalizeWhitespace(getText(header)).replace(/\b(copy|code|download)\b/gi, '').trim();
            if (headerText && headerText.length < 32 && !headerText.includes('\n')) {
                return headerText.toLowerCase();
            }

            return '';
        }

        function extractCodeBlock(block) {
            const clone = block.cloneNode(true);
            const language = detectLanguage(clone);

            queryAll(clone, 'button, svg, [aria-label*="Copy"], [aria-label*="copy"], [class*="sticky"], [class*="code-header"], [data-testid*="copy"], [data-test-id*="copy"], [slot="header"]').forEach(element => element.remove());

            const cmContent = clone.querySelector('.cm-content');
            if (cmContent) {
                const cmLines = queryAll(cmContent, '.cm-line');
                if (cmLines.length > 0) {
                    return {
                        lang: language,
                        code: normalizeCodeText(cmLines.map(line => line.textContent || '').join('\n'))
                    };
                }

                return {
                    lang: language,
                    code: normalizeCodeText(getCodeText(cmContent))
                };
            }

            const codeElement = matches(clone, 'code') ? clone : clone.querySelector('code');
            return {
                lang: language,
                code: normalizeCodeText(getCodeText(codeElement || clone))
            };
        }

        function formatCodeBlock(block, format, replacements) {
            const { lang, code } = extractCodeBlock(block);

            if (format === 'markdown') {
                const fence = markdownFenceFor(code);
                return `\n\n${fence}${safeInfoString(lang)}\n${code}\n${fence}\n\n`;
            }

            const langClass = lang ? ` class="language-${sanitizeHtml(lang)}"` : '';
            if (format === 'pdf') {
                const label = lang ? `<div class="code-language">${sanitizeHtml(lang)}</div>` : '';
                return addReplacement(replacements, `<pre class="code-block">${label}<code>${sanitizeHtml(code)}</code></pre>`);
            }

            return addReplacement(replacements, `<pre><code${langClass}>${sanitizeHtml(code)}</code></pre>`);
        }

        function processCodeBlocks(clone, format, replacements) {
            const blocks = topLevelElements(queryAll(clone,
                'pre, code-block, [data-testid*="code-block"], [data-test-id*="code-block"], .chatgpt-code-scrollport > code'));

            blocks.forEach(block => {
                const replacement = formatCodeBlock(block, format, replacements);
                block.replaceWith(createTextNode(block, replacement));
            });
        }

        // Every renderer in use puts the TeX source somewhere different, and each
        // one also emits a *visual* duplicate of the same formula. Miss the source
        // and you do not merely lose the markup — you serialize the duplicate too,
        // and the export reads "f(x∣μ)f(x∣μ)".
        const MATH_ROOT_SELECTOR = '[data-math], [data-latex], [data-tex], [data-formula], .katex-display, mjx-container[display="true"], [display="block"], .katex, mjx-container, math';
        // Rendered-for-the-eye copies. KaTeX and MathJax both mark theirs; dropping
        // them leaves exactly one representation behind.
        const MATH_VISUAL_DUPLICATE = '.katex-html, mjx-container [aria-hidden="true"], annotation-xml[encoding*="MathML" i]';

        function texFromNode(node) {
            // 1. MathML <annotation encoding="application/x-tex"> — KaTeX, MathJax v3.
            for (const annotation of queryAll(node, 'annotation, annotation-xml')) {
                const encoding = (annotation.getAttribute('encoding') || '').toLowerCase();
                if (!encoding.includes('tex')) continue;
                const tex = normalizeCodeText(annotation.textContent).trim();
                if (tex) return tex;
            }
            // 2. Source kept on the element — several renderers and ChatGPT itself.
            // Gemini uses data-math, on the wrapper *around* the rendered KaTeX.
            for (const attribute of ['data-math', 'data-latex', 'data-tex', 'data-formula']) {
                const value = node.getAttribute?.(attribute);
                if (value && value.trim()) return value.trim();
            }
            // 3. MathJax v2 left the source in a script tag beside the render.
            const script = node.querySelector?.('script[type^="math/tex"]');
            if (script) {
                const tex = normalizeCodeText(script.textContent).trim();
                if (tex) return tex;
            }
            return '';
        }

        // ChatGPT's 2026 transcript wraps native MathML in a span.katex inside
        // [data-assistant-math-rendered="display"], so the marker can sit on
        // either side of the node that carries the TeX.
        const DISPLAY_MATH_MARKER = '.katex-display, mjx-container[display="true"], [display="block"], [data-assistant-math-rendered="display"]';

        function isDisplayMath(node) {
            if (matches(node, `${DISPLAY_MATH_MARKER}, [class*="math-block"]`)) return true;
            if (node.closest?.(DISPLAY_MATH_MARKER)) return true;
            // A source-carrying wrapper sits *outside* the rendered block, so the
            // display marker is a descendant rather than an ancestor.
            if (node.querySelector?.(DISPLAY_MATH_MARKER)) return true;
            return String(node.getAttribute?.('display') || '').toLowerCase() === 'block';
        }

        function processMath(clone) {
            const handled = new Set();

            topLevelElements(queryAll(clone, MATH_ROOT_SELECTOR)).forEach(root => {
                if (handled.has(root)) return;
                handled.add(root);

                const tex = texFromNode(root);
                if (tex) {
                    root.replaceWith(createTextNode(root, isDisplayMath(root) ? `\n\n$$${tex}$$\n\n` : `$${tex}$`));
                    return;
                }

                // No TeX anywhere. Drop the visual copy *only* if an accessible one
                // survives it. Gemini renders KaTeX as .katex-html alone — with no
                // MathML beside it — so removing the duplicate there would delete
                // the formula rather than de-duplicate it.
                if (root.querySelector?.('.katex-mathml, math, mjx-assistive-mml')) {
                    queryAll(root, MATH_VISUAL_DUPLICATE).forEach(duplicate => duplicate.remove());
                }
            });

            // A bare script left outside any renderer wrapper.
            queryAll(clone, 'script[type^="math/tex"]').forEach(script => {
                const tex = normalizeCodeText(script.textContent).trim();
                if (!tex) return;
                script.replaceWith(createTextNode(script, /mode=display/.test(script.type) ? `\n\n$$${tex}$$\n\n` : `$${tex}$`));
            });
        }

        function embeddedImageSize(source) {
            const match = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,([a-z0-9+/=\s]+)$/i.exec(String(source || ''));
            if (!match) return Infinity;
            const payload = match[1].replace(/\s/g, '');
            const unpadded = payload.replace(/={1,2}$/, '');
            if (payload.length % 4 !== 0 || !/^[a-z0-9+/]+$/i.test(unpadded)) return Infinity;
            return payload.length * 3 / 4 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
        }

        function createImageBudget(options = {}) {
            const limit = (value, fallback) => Number.isFinite(value) ? Math.max(0, value) : fallback;
            return {
                rasterizationAttempts: Math.min(10, Math.max(1,
                    Math.floor(limit(options.imageRasterizationAttempts, DEFAULT_IMAGE_RASTERIZATION_ATTEMPTS)))),
                rasterizationRetryDelayMs: Math.min(2000,
                    Math.floor(limit(options.imageRasterizationRetryDelayMs, DEFAULT_IMAGE_RASTERIZATION_RETRY_DELAY_MS))),
                remaining: limit(options.maxTotalEmbeddedImageBytes, MAX_TOTAL_EMBEDDED_IMAGE_BYTES),
                perImage: limit(options.maxEmbeddedImageBytes, MAX_EMBEDDED_IMAGE_BYTES),
                maxPixels: limit(options.maxCanvasPixels, 16 * 1024 * 1024)
            };
        }

        function isSafeEmbeddedImageSource(source, maxBytes = MAX_EMBEDDED_IMAGE_BYTES) {
            const size = embeddedImageSize(source);
            return size > 0 && Number.isFinite(size) && size <= maxBytes;
        }

        function isSafeRemoteImageSource(source) {
            try {
                const protocol = new URL(String(source || '')).protocol.toLowerCase();
                return protocol === 'https:' || protocol === 'http:';
            } catch (error) {
                return false;
            }
        }

        function canvasDataUrl(element, budget, status = {}) {
            try {
                const CanvasRenderingContext2D = element.ownerDocument?.defaultView?.CanvasRenderingContext2D;
                if (typeof CanvasRenderingContext2D !== 'function') return '';

                // Unloaded images can have a layout box as wide as their alt
                // text. Drawing that box produces a convincing, blank PNG.
                const width = element.naturalWidth ?? element.width ?? 0;
                const height = element.naturalHeight ?? element.height ?? 0;
                if (!Number.isFinite(width * height) || width <= 0 || height <= 0 || width * height > budget.maxPixels) return '';
                const maxBytes = Math.min(budget.perImage, budget.remaining);
                if (maxBytes <= 0) return '';
                if (element.tagName?.toLowerCase() === 'canvas') {
                    const value = element.toDataURL?.('image/png') || '';
                    return isSafeEmbeddedImageSource(value, maxBytes) ? value : '';
                }

                const canvas = element.ownerDocument?.createElement?.('canvas');
                const context = canvas?.getContext?.('2d');
                if (!canvas || !context) return '';
                canvas.width = width;
                canvas.height = height;
                context.drawImage(element, 0, 0, width, height);
                const value = canvas.toDataURL('image/png');
                return isSafeEmbeddedImageSource(value, maxBytes) ? value : '';
            } catch (error) {
                status.tainted = error?.name === 'SecurityError';
                // Cross-origin images can taint a canvas. Their original HTTPS URL
                // is still a useful fallback, while blob URLs are not portable.
                return '';
            }
        }

        async function retryImageRasterization(element, budget, win, until, originalSrc) {
            if (!win?.CanvasRenderingContext2D) return '';
            const status = {};
            for (let attempt = 0; attempt < budget.rasterizationAttempts; attempt++) {
                if (attempt && budget.rasterizationRetryDelayMs) {
                    const delay = Math.min(until - now(win), budget.rasterizationRetryDelayMs);
                    if (delay > 0) await new Promise(resolve => win.setTimeout(resolve, delay));
                }
                // A virtualized turn can re-use the same element for a different image.
                if (until <= now(win) || directMediaSource(element) !== originalSrc) break;
                const value = canvasDataUrl(element, budget, status);
                if (value || status.tainted) return value;
            }
            return '';
        }

        function directMediaSource(element) {
            return String(
                element.currentSrc ||
                element.getAttribute?.('src') ||
                element.getAttribute?.('data-src') || ''
            ).trim();
        }

        // The page's own copy of an image: for ChatGPT, the stored file itself.
        function isPageBlob(source, element) {
            if (!/^blob:/i.test(source)) return false;
            try {
                return new URL(source).origin === getWindow(element.ownerDocument)?.location?.origin;
            } catch (error) {
                return false;
            }
        }

        // Stands in for media a page capture shows twice, such as a gallery's
        // selected image and its thumbnail.
        const DUPLICATE_MEDIA = Object.freeze({});

        // Reconstruct only static shapes. Never assign the page's SVG to an image
        // decoder, markup sink or XML parser. This also runs on Trusted Types pages.
        function widgetGraphic(element, source, budget) {
            const win = getWindow(element.ownerDocument);
            let xml = source || element.outerHTML;
            if (xml.length > 512 * 1024) return {};
            if (source) {
                const split = xml.indexOf(',');
                if (split < 0) return {};
                try {
                    const encoded = decodeURIComponent(xml.slice(split + 1));
                    xml = /;base64$/i.test(xml.slice(0, split))
                        ? new TextDecoder().decode(Uint8Array.from(win.atob(encoded), c => c.charCodeAt(0))) : encoded;
                } catch (error) {
                    return {};
                }
            }
            const tags = new Set(['svg', 'g', 'circle', 'ellipse', 'line', 'rect', 'polygon', 'polyline', 'path', 'text', 'tspan', 'title', 'desc']);
            const attrs = new Set(('viewBox width height x x1 x2 y y1 y2 cx cy r rx ry dx dy d points fill stroke opacity ' +
                'stroke-width stroke-linecap stroke-linejoin stroke-dasharray fill-opacity stroke-opacity fill-rule ' +
                'transform font-size font-weight text-anchor dominant-baseline').split(' '));
            const stack = [];
            const words = [];
            let drawing = '';
            let count = 0;
            let drawable = false;
            let hasShape = false;
            let text = '';
            // Consume each token once. An unterminated comment, CDATA section
            // or attribute must not restart a scan at every possible opener.
            let cursor = 0;
            while (cursor < xml.length) {
                if (++count > 6000 || stack.length > 40) return {};
                const start = cursor;
                if (xml[start] === '<') {
                    const endTag = xml.startsWith('<!--', start) ? '-->' : xml.startsWith('<![CDATA[', start) ? ']]>' : '>';
                    const end = xml.indexOf(endTag, start + 1);
                    if (end === -1) return {};
                    cursor = end + endTag.length;
                } else {
                    const next = xml.indexOf('<', start);
                    cursor = next === -1 ? xml.length : next;
                }
                const token = xml.slice(start, cursor);
                if (token.startsWith('<!--')) continue;
                const raw = token.startsWith('<![CDATA[');
                if (raw || !token.startsWith('<')) {
                    if (['title', 'desc', 'text', 'tspan'].includes(stack.at(-1)) && stack.every(item => tags.has(item))) {
                        const plain = raw ? token.slice(9, -3) : token.replace(/&(amp|lt|gt|quot|apos|#x[\da-f]+|#\d+);/gi, (entity, name) => {
                            if (name[0] !== '#') return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name] || '';
                            const value = Number(name.slice(1).replace(/^x/i, '0x'));
                            return value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : '';
                        });
                        text += plain;
                        drawing += sanitizeHtml(plain);
                    }
                    continue;
                }
                const tag = token.match(/^<(\/?)([\w:-]+)(?=\s|\/?>)/);
                if (!tag) continue;
                const name = tag[2];
                if (tag[1]) {
                    if (stack.pop() !== name) return {};
                    if (name === 'text' || name === 'title' || name === 'desc') {
                        if (normalizeWhitespace(text)) words.push(normalizeWhitespace(text));
                        text = '';
                    }
                    if (tags.has(name) && stack.every(item => tags.has(item))) drawing += '</' + name + '>';
                    continue;
                }
                if (!stack.length && (name !== 'svg' || drawing)) return {};
                const empty = token.endsWith('/>');
                if (tags.has(name) && stack.every(item => tags.has(item))) {
                    const values = new Map();
                    const attribute = /\s+([\w:-]+)\s*=\s*(["'])/y;
                    attribute.lastIndex = tag[0].length;
                    let match;
                    while ((match = attribute.exec(token))) {
                        const key = match[1];
                        const end = token.indexOf(match[2], attribute.lastIndex);
                        if (end < 0) return {};
                        const value = token.slice(attribute.lastIndex, end);
                        attribute.lastIndex = end + 1;
                        if (!attrs.has(key) || !/^[a-z0-9\s+(),.%#-]+$/i.test(value) || /url\s*\(/i.test(value)) continue;
                        values.set(key, value);
                    }
                    if (name === 'svg') {
                        if (stack.length) return {};
                        const box = (values.get('viewBox') || '').trim().split(/[\s,]+/).map(Number);
                        const size = (attr, fallback) => {
                            const dimension = values.get(attr);
                            return Math.ceil(/^\d+(\.\d+)?(px)?$/.test(dimension) ? parseFloat(dimension) : fallback);
                        };
                        const width = size('width', box[2] || 300);
                        const height = size('height', box[3] || 150);
                        drawable = width >= 1 && height >= 1 && width <= 8192 && height <= 8192 && width * height <= budget.maxPixels;
                        values.set('width', width);
                        values.set('height', height);
                        values.set('xmlns', 'http://www.w3.org/2000/svg');
                    } else if (!['g', 'title', 'desc'].includes(name)) hasShape = true;
                    drawing += '<' + name;
                    for (const [key, value] of values) drawing += ' ' + key + '="' + value + '"';
                    drawing += empty ? '/>' : '>';
                }
                if (!empty) stack.push(name);
            }
            const caption = words.join(' · ');
            if (!hasShape || stack.length || !drawable || !budget.deferred || !win?.CanvasRenderingContext2D) return { caption };
            const token = MARKER_PREFIX + 'MEDIA_' + budget.deferred.size + '__';
            try {
                budget.deferred.set(token, { graphic: 'data:image/svg+xml,' + encodeURIComponent(drawing) });
            } catch {
                return { caption };
            }
            return { token, caption };
        }

        function drawWidgetGraphic(win, graphic, budget, timeout) {
            return new Promise(resolve => {
                const image = new win.Image();
                const finish = value => {
                    win.clearTimeout(timer);
                    image.onload = image.onerror = null;
                    resolve(value);
                };
                const timer = win.setTimeout(() => finish(''), timeout);
                image.onload = async () => finish(await retryImageRasterization(image, budget, win, now(win) + timeout, graphic));
                image.onerror = () => finish('');
                image.src = graphic;
            });
        }

        function lazyRasterUrl(element, direct) {
            if (!direct || element.getAttribute?.('src') || !element.hasAttribute?.('data-src')) return '';
            try {
                const page = element.ownerDocument.location;
                const url = new URL(direct, page.href);
                return url.origin === page.origin && url.protocol === 'https:' &&
                    !url.username && !url.password && !url.search && !url.hash &&
                    !/^\/(?:backend-)?api\//i.test(url.pathname) &&
                    /\.(?:png|gif|webp|jpe?g|avif)$/i.test(url.pathname) ? url.href : '';
            } catch { return ''; }
        }

        function mediaSource(element, budget) {
            const direct = directMediaSource(element);
            // Re-drawing a blob image through a canvas as PNG made a 1.7 MB
            // generated image 2.3 MB, and 20 of them spent the whole image budget
            // before the uploads (verified live 2026-09-27). An export that can
            // wait reads the original bytes after the sweep instead; the blob
            // outlives the image being scrolled away.
            const lazyUrl = budget.deferred && lazyRasterUrl(element, direct);
            if (budget.deferred && (lazyUrl || isPageBlob(direct, element))) {
                const token = `${MARKER_PREFIX}MEDIA_${budget.deferred.size}__`;
                budget.deferred.set(token, { url: lazyUrl || direct, element, direct });
                return token;
            }
            const maxBytes = Math.min(budget.perImage, budget.remaining);
            let embedded = isSafeEmbeddedImageSource(direct, maxBytes) ? direct : '';
            if (!embedded && maxBytes > 0) embedded = canvasDataUrl(element, budget);
            if (embedded) {
                budget.remaining -= embeddedImageSize(embedded);
                return embedded;
            }
            const resolved = String(element.src || direct).trim();
            if (!isSafeRemoteImageSource(resolved)) return '';
            const url = new URL(resolved);
            if (url.username || url.password || url.search || url.hash || url.pathname.includes('/backend-api/')) return '';
            return resolved;
        }

        function annotateMediaSources(original, clone, budget) {
            // Keep exporter annotations outside page-controlled attributes.
            const sources = new WeakMap();
            const originalMedia = queryAll(original, 'img, canvas');
            const clonedMedia = queryAll(clone, 'img, canvas');
            // ChatGPT's image gallery shows the selected image large and again as
            // a thumbnail, from the same blob (verified live 2026-09-27).
            const blobs = new Set();
            originalMedia.forEach((element, index) => {
                const cloneElement = clonedMedia[index];
                if (!cloneElement) return;
                const direct = directMediaSource(element);
                if (/^data:image\/svg\+xml[;,]/i.test(direct) && element.closest(WIDGET_SELECTOR)) {
                    sources.set(cloneElement, { graphic: direct });
                    return;
                }
                if (/^blob:/i.test(direct)) {
                    if (blobs.has(direct)) {
                        sources.set(cloneElement, DUPLICATE_MEDIA);
                        return;
                    }
                    blobs.add(direct);
                }
                let source = mediaSource(element, budget);
                if (budget.trackPageImages && budget.deferred && element.localName === 'img' &&
                    !element.closest(WIDGET_SELECTOR) && (budget.lazyImages?.has(element) ||
                    (!source && direct && element.alt) || budget.deferred.has(source))) {
                    const report = budget.imageReport ??= {
                        observed: 0, embedded: 0, unavailable: 0, sourceLinks: 0, notExported: 0, lateSources: 0
                    };
                    report.observed++;
                    if (!source) {
                        source = `${MARKER_PREFIX}MEDIA_${budget.deferred.size}__`;
                        budget.deferred.set(source, { element, url: '' });
                    }
                    if (budget.deferred.has(source)) budget.deferred.get(source).report = report;
                    else if (isSafeRemoteImageSource(source)) report.sourceLinks++;
                    else report.embedded++;
                }
                sources.set(cloneElement, source);
            });
            return sources;
        }

        function processMedia(clone, format, replacements, mediaSources) {
            queryAll(clone, 'img, canvas, video, audio').forEach(element => {
                if (mediaSources.get(element) === DUPLICATE_MEDIA) {
                    element.remove();
                    return;
                }
                const tag = element.tagName.toLowerCase();
                const alt = normalizeWhitespace(element.getAttribute('alt') || element.getAttribute('aria-label') || element.getAttribute('title') || '');
                const label = tag === 'img' && alt ? `[Image: ${alt}]` :
                    tag === 'img' ? '[Image]' :
                    tag === 'canvas' ? '[Canvas or chart]' :
                    tag === 'video' ? '[Video]' :
                    tag === 'audio' ? '[Audio]' :
                    '[Media]';

                const source = (tag === 'img' || tag === 'canvas') ? (mediaSources.get(element) || '') : '';
                const imageAlt = alt || (tag === 'canvas' ? 'Canvas or chart' : 'Image');

                const replacement = format === 'markdown' ?
                    (source ? `![${escapeMarkdownLinkText(imageAlt)}](${escapeMarkdownUrl(source)})` : label) :
                    addReplacement(replacements, source ?
                        `<img class="exported-media" src="${sanitizeHtml(source)}" alt="${sanitizeHtml(imageAlt)}">` :
                        `<span class="media-placeholder">${sanitizeHtml(label)}</span>`);
                element.replaceWith(createTextNode(element, replacement));
            });
        }

        // Markdown this pass generated for media sitting inside a link. Media is
        // processed first, so by the time a link is serialized its text already
        // contains `![alt](src)` or a `[Image: name]` placeholder.
        const GENERATED_IMAGE_MARKDOWN = /!\[[^\]]*\]\([^)]*\)/g;
        const GENERATED_MEDIA_PLACEHOLDER = /\[(?:Image|Canvas or chart|Video|Audio|Media)(?::[^\]]*)?\]/g;

        // ChatGPT's inline citations are a favicon plus a label inside one link.
        // Escaping the image markdown into the link text produced
        // `[!\[Image\](data:image/png;base64,…)Label](url)` — not a link at all,
        // just a wall of base64 rendered as visible text. Take the label instead,
        // and keep the image only when it is all the link has.
        function markdownLink(link, href) {
            const raw = String(link.textContent || '');
            const images = raw.match(GENERATED_IMAGE_MARKDOWN) || [];
            const label = normalizeWhitespace(
                raw.replace(GENERATED_IMAGE_MARKDOWN, ' ').replace(GENERATED_MEDIA_PLACEHOLDER, ' ')
            );

            if (label) return `[${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(href)})`;
            // Nothing but an image: nest it properly rather than escaping our own
            // syntax, so the picture survives and the link still works.
            if (images.length > 0) return `[${images[0]}](${escapeMarkdownUrl(href)})`;
            return `[${escapeMarkdownLinkText(href)}](${escapeMarkdownUrl(href)})`;
        }

        function processLinks(clone, format, replacements) {
            queryAll(clone, 'a[href]').forEach(link => {
                if (link.closest('pre, code, code-block')) return;

                const href = String(link.href || link.getAttribute('href') || '').trim();
                if (isUnsafeHref(href)) return;

                // HTML keeps its media as opaque placeholders, so nesting is
                // already correct there — <a><img></a> needs no special handling.
                const replacement = format === 'markdown'
                    ? markdownLink(link, href)
                    : addReplacement(replacements, `<a href="${sanitizeHtml(href)}">${sanitizeHtml(normalizeWhitespace(link.textContent) || href)}</a>`);

                link.replaceWith(createTextNode(link, replacement));
            });
        }

        function tableCellText(cell) {
            // A backslash immediately before a pipe can cancel the pipe's
            // Markdown escape. Encode just those backslashes as literal text,
            // preserving paths and sequences such as \n elsewhere (issue #25).
            let text = normalizeWhitespace(getText(cell));
            if (widgetBars.has(cell.parentElement)) text = text.replace(/[\\`*_\[\]<>]/g, '\\$&');
            return text.replace(/\\+|\|/g, (part, index) => {
                if (part === '|') return '\\|';
                return text[index + part.length] === '|' ? '&#92;'.repeat(part.length) : part;
            }) || ' ';
        }

        function tableToMarkdown(table) {
            const rows = queryAll(table, 'tr')
                .map(row => Array.from(row.children)
                    .filter(cell => ['TH', 'TD'].includes(cell.tagName))
                    .map(tableCellText))
                .filter(row => row.length > 0);

            if (rows.length === 0) return normalizeWhitespace(getText(table));

            const width = Math.max(...rows.map(row => row.length));
            const normalizedRows = rows.map(row => row.concat(Array(Math.max(0, width - row.length)).fill(' ')));
            const header = normalizedRows[0];
            const separator = header.map(() => '---');
            const body = normalizedRows.slice(1);

            return [
                `| ${header.join(' | ')} |`,
                `| ${separator.join(' | ')} |`,
                ...body.map(row => `| ${row.join(' | ')} |`)
            ].join('\n');
        }

        function tableToHtml(table) {
            const rows = queryAll(table, 'tr')
                .map(row => Array.from(row.children)
                    .filter(cell => ['TH', 'TD'].includes(cell.tagName))
                    .map((cell, i) => ({
                        tag: cell.tagName.toLowerCase(),
                        scope: cell.scope === 'col' ? ' scope="col"' : '',
                        bar: i === 1 ? widgetBars.get(row) : undefined,
                        text: normalizeWhitespace(getText(cell))
                    })))
                .filter(row => row.length > 0);

            if (rows.length === 0) return sanitizeHtml(getText(table));

            return `<table>${rows.map(row => {
                const cells = row.map(cell => {
                    const bar = cell.bar === undefined ? '' : ` <meter min="0" max="100" value="${cell.bar}" aria-hidden="true"></meter>`;
                    return `<${cell.tag}${cell.scope}>${sanitizeHtml(cell.text)}${bar}</${cell.tag}>`;
                }).join('');
                return `<tr>${cells}</tr>`;
            }).join('')}</table>`;
        }

        function processTables(clone, format, replacements) {
            topLevelElements(queryAll(clone, 'table')).forEach(table => {
                const replacement = format === 'markdown'
                    ? `\n\n${tableToMarkdown(table)}\n\n`
                    : addReplacement(replacements, tableToHtml(table));
                table.replaceWith(createTextNode(table, replacement));
            });
        }

        function cardSignal(element) {
            const pieces = [
                element.tagName,
                getClassName(element),
                element.getAttribute('data-testid'),
                element.getAttribute('data-test-id'),
                element.getAttribute('aria-label'),
                element.getAttribute('role')
            ].filter(Boolean).join(' ').toLowerCase();

            if (/\b(artifact|canvas-preview|generated-file|download-card|attachment|file-card)\b/.test(pieces)) {
                return pieces.includes('artifact') || pieces.includes('canvas-preview') ? 'Artifact' : 'File';
            }

            if (/(^|[\s_-])(attachment|file)([\s_-]|$)/.test(pieces)) {
                return 'File';
            }

            return '';
        }

        function cardLabel(element) {
            const contentClone = element.cloneNode(true);
            queryAll(contentClone, 'button, [data-testid*="copy"], [data-test-id*="copy"], [aria-label*="Copy"], [aria-label*="copy"]').forEach(action => action.remove());
            const candidates = [
                element.getAttribute('aria-label'),
                element.getAttribute('title'),
                element.getAttribute('download'),
                element.getAttribute('data-filename'),
                getText(contentClone),
                getText(element)
            ].filter(Boolean).map(normalizeWhitespace);

            const label = candidates.find(value => value && value.length <= 180) || '';
            return label
                .replace(/\b(open|download|preview|file|attachment|artifact)\b/gi, ' ')
                .replace(/\s+/g, ' ')
                .trim();
        }

        function cardHref(element) {
            const link = matches(element, 'a[href]') ? element : element.querySelector('a[href]');
            if (!link) return '';
            const href = String(link.getAttribute('href') || link.href || '').trim();
            return isUnsafeHref(href) ? '' : href;
        }

        function processCards(clone, format, replacements) {
            const cards = topLevelElements(Array.from(clone.querySelectorAll('*')).filter(element => {
                const kind = cardSignal(element);
                if (!kind) return false;
                if (matches(element, '[data-message-author-role], user-query, model-response')) return false;
                if (element.closest('pre, code, code-block, table')) return false;
                if (element.querySelector('pre, code-block, table, user-query, model-response')) return false;
                // Image attachment cards need to keep their actual media node so it
                // can be embedded. Plain file cards are collapsed below.
                if (element.querySelector('img, canvas, video, audio')) return false;

                const text = normalizeWhitespace(getText(element));
                const label = cardLabel(element);
                return Boolean(label || text) && text.length <= 240;
            }));

            cards.forEach(card => {
                const kind = cardSignal(card);
                const label = cardLabel(card);
                const text = label ? `[${kind}: ${label}]` : `[${kind}]`;
                const href = cardHref(card);
                const replacement = format === 'markdown' ?
                    (href ? `[${escapeMarkdownLinkText(text.slice(1, -1))}](${escapeMarkdownUrl(href)})` : text) :
                    addReplacement(replacements, href ?
                        `<a class="card-placeholder" href="${sanitizeHtml(href)}">${sanitizeHtml(text)}</a>` :
                        `<span class="card-placeholder">${sanitizeHtml(text)}</span>`);
                card.replaceWith(createTextNode(card, replacement));
            });
        }

        function serializeMarkdownChildren(element, context = {}) {
            return Array.from(element.childNodes).map((node, index) => {
                const text = serializeMarkdownNode(node, { ...context, index });
                observeWidgetOutput(node, text, context.replacements, 'markdown');
                return text;
            }).join('');
        }

        function serializeMarkdownNode(node, context = {}) {
            if (node.nodeType === 3) {
                const value = node.nodeValue || '';
                // Text nodes generated by earlier processing stages (code fences,
                // tables, display math, placeholders, protected blocks) carry
                // intentional layout and must pass through untouched.
                if (value.includes('```') || value.includes('| ---') || value.includes('$$') || value.includes(MARKER_PREFIX) || value.match(/^\s*\[[^\]]+\]/)) {
                    return value;
                }
                return value.replace(/[ \t\r\n]+/g, ' ');
            }

            if (node.nodeType !== 1) return '';

            const tag = node.tagName.toLowerCase();
            if (['script', 'style', 'button', 'svg'].includes(tag)) return '';
            if (tag === 'br') return '\n';

            // User prompts render inside white-space: pre-wrap containers where
            // every line break and indent is author input; extract them verbatim
            // instead of collapsing whitespace (issue #25). Protected behind a
            // marker so markdown cleanup cannot re-flow the preserved text.
            if (isVerbatimTextElement(node)) {
                const text = preWrapText(node);
                if (!text.trim()) return '';
                const preserved = context.replacements ? addReplacement(context.replacements, text) : text;
                return `\n\n${preserved}\n\n`;
            }

            if (/^h[1-6]$/.test(tag)) {
                const level = Number(tag.slice(1));
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `\n\n${'#'.repeat(level)} ${content}\n\n` : '';
            }

            if (tag === 'p') {
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `\n\n${content}\n\n` : '';
            }

            if (tag === 'blockquote') {
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `\n\n${content.split('\n').map(line => `> ${line.trim()}`).join('\n')}\n\n` : '';
            }

            if (tag === 'ul' || tag === 'ol') {
                const children = Array.from(node.children).filter(child => child.tagName && child.tagName.toLowerCase() === 'li');
                return `\n${children.map((child, index) => serializeMarkdownNode(child, {
                    ...context,
                    listType: tag,
                    index
                })).join('')}\n`;
            }

            if (widgetItems.has(node)) {
                const item = cleanMarkdown(serializeMarkdownChildren(node, context));
                if (!item) return '';
                // Indent after cleaning. Protect the whole item on subsequent
                // passes so code keeps all its blank lines and trailing spaces.
                const body = context.replacements ? restoreReplacements(item, context.replacements) : item;
                const bullet = '- ' + splitMarkdownFencedBlocks(body).map(segment => segment.type === 'code'
                    ? segment.value.replaceAll('\n', '\n  ') : segment.value.replace(/\n(?=.)/g, '\n  ')).join('');
                return '\n\n' + (context.replacements ? addReplacement(context.replacements, bullet) : bullet) + '\n\n';
            }

            if (tag === 'li') {
                const marker = context.listType === 'ol' ? `${(context.index || 0) + 1}. ` : '- ';
                const content = serializeMarkdownChildren(node, context).trim();
                // Nested structures are indented once per level here; the marker
                // width keeps continuation lines aligned for ordered lists too.
                const continuation = ' '.repeat(marker.length);
                return content ? `${marker}${content.replace(/\n+/g, `\n${continuation}`)}\n` : '';
            }

            if (['strong', 'b'].includes(tag)) {
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `**${content}**` : '';
            }

            if (['em', 'i'].includes(tag)) {
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `*${content}*` : '';
            }

            if (tag === 'code') {
                // Backslash escapes are not processed inside markdown code spans,
                // so the content must stay verbatim; doubling backslashes turned
                // `\n` into `\\n` (issue #25). Backtick collisions are handled the
                // CommonMark way: a longer delimiter plus space padding.
                const content = getCodeText(node).trim();
                if (!content) return '';

                const backtickRuns = content.match(/`+/g) || [];
                const longestRun = backtickRuns.reduce((max, run) => Math.max(max, run.length), 0);
                const delimiter = '`'.repeat(longestRun + 1);
                const pad = content.startsWith('`') || content.endsWith('`') ? ' ' : '';
                return `${delimiter}${pad}${content}${pad}${delimiter}`;
            }

            const content = serializeMarkdownChildren(node, context);
            const component = node.getAttribute('data-d-component');
            if (component === 'divider') return '\n\n---\n\n';
            if (WIDGET_LAYOUTS.has(component) && content.trim()) return `\n\n${content.trim()}\n\n`;
            if (['div', 'section', 'article', 'main', 'message-content', 'model-response', 'user-query', 'response-element'].includes(tag)) {
                return content;
            }

            return content;
        }

        function serializeHtmlChildren(element, replacements) {
            return Array.from(element.childNodes).map(node => {
                const html = serializeHtmlNode(node, replacements);
                observeWidgetOutput(node, html, replacements, 'html');
                return html;
            }).join('');
        }

        function serializeHtmlNode(node, replacements) {
            if (node.nodeType === 3) {
                return sanitizeHtml(node.nodeValue || '');
            }

            if (node.nodeType !== 1) return '';

            const tag = node.tagName.toLowerCase();
            if (['script', 'style', 'button', 'svg'].includes(tag)) return '';
            if (tag === 'br') return '<br>';

            const content = serializeHtmlChildren(node, replacements);
            const component = node.getAttribute('data-d-component');
            if (component === 'divider') return '<hr>';
            if (WIDGET_LAYOUTS.has(component)) return `<div class="widget-${component}">${content}</div>`;
            const blockTags = new Set(['p', 'ul', 'ol', 'li', 'blockquote', 'strong', 'b', 'em', 'i']);

            if (/^h[1-6]$/.test(tag)) {
                return `<${tag}>${content}</${tag}>`;
            }

            if (blockTags.has(tag)) {
                const safeTag = tag === 'b' ? 'strong' : tag === 'i' ? 'em' : tag;
                return `<${safeTag}>${content}</${safeTag}>`;
            }

            if (tag === 'code') {
                return `<code>${sanitizeHtml(getCodeText(node).trim())}</code>`;
            }

            if (['div', 'section', 'article', 'main', 'span', 'message-content', 'model-response', 'user-query', 'response-element'].includes(tag)) {
                return content;
            }

            return content;
        }

        // ChatGPT web-search citations carry a utm_source=chatgpt.com tracking
        // parameter and/or live inside citation-marked wrappers. Ordinary links in
        // conversation text match neither signal, so they stay inline-only.
        function isCitationLink(link, href) {
            if (/[?&]utm_source=chatgpt\.com/i.test(href)) return true;
            return Boolean(link.closest?.('[class*="citation"], [data-testid*="citation"], [data-test-id*="citation"], [data-testid*="sources"], [data-test-id*="sources"]'));
        }

        function citationLabel(link, href) {
            const label = normalizeWhitespace(
                link.getAttribute?.('aria-label') ||
                link.getAttribute?.('title') ||
                link.textContent ||
                ''
            );
            // Numeric pills ("1", "2") and empty labels read poorly in a reference
            // list; fall back to the source hostname instead.
            if (label && !/^\[?\d{1,3}\]?$/.test(label)) return label;

            try {
                return new URL(href).hostname.replace(/^www\./, '') || href;
            } catch (error) {
                return href;
            }
        }

        // The 2026 ChatGPT transcript renders sources as buttons, not links: the
        // targets travel as JSON in data-assistant-sources-payload, one array per
        // pill (verified live 2026-09-25).
        function sourceReferenceItems(element) {
            let value = null;
            try {
                value = JSON.parse(element.getAttribute('data-assistant-sources-payload') || 'null');
            } catch (error) {
                return [];
            }
            return (Array.isArray(value) ? value : [value])
                .map(item => ({
                    href: String(item?.url || '').trim(),
                    label: normalizeWhitespace(item?.title || item?.attribution || '')
                }))
                .filter(item => /^https?:\/\//i.test(item.href) && !isUnsafeHref(item.href));
        }

        // Collected before UI stripping and link flattening so citation pills that
        // render as buttons or inside removable chrome are still seen (issue #27).
        function collectCitations(clone) {
            const citations = [];
            const seenHrefs = new Set();
            const add = (href, label) => {
                if (seenHrefs.has(href)) return;
                seenHrefs.add(href);
                citations.push({ href, label });
            };

            queryAll(clone, 'a[href], [data-assistant-sources-payload]').forEach(element => {
                if (element.hasAttribute('data-assistant-sources-payload')) {
                    sourceReferenceItems(element).forEach(item => add(item.href, item.label || hostnameOf(item.href) || item.href));
                    return;
                }
                const href = String(element.href || element.getAttribute('href') || '').trim();
                if (isUnsafeHref(href) || !isCitationLink(element, href)) return;
                add(href, citationLabel(element, href));
            });

            return citations;
        }

        // An inline source reads as a link to its first target, like the anchor
        // pills it replaced. The trailing "Sources" control only repeats what the
        // References list already holds. Serialized straight to escaped output,
        // as processLinks does — page data never becomes a live attribute.
        function processSourceReferences(clone, format, replacements) {
            queryAll(clone, '[data-assistant-sources-payload]').forEach(element => {
                const [first] = sourceReferenceItems(element);
                if (!first || element.getAttribute('data-content-reference-type') === 'sources_footnote') {
                    element.remove();
                    return;
                }
                const label = normalizeWhitespace(element.querySelector('[data-assistant-reference-title]')?.textContent) ||
                    first.label || hostnameOf(first.href) || first.href;
                const replacement = format === 'markdown'
                    ? `[${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(first.href)})`
                    : addReplacement(replacements, `<a href="${sanitizeHtml(first.href)}">${sanitizeHtml(label)}</a>`);
                element.replaceWith(createTextNode(element, replacement));
            });
        }

        function renderReferences(citations, format) {
            if (!citations.length) return '';

            if (format === 'markdown') {
                const lines = citations.map((citation, index) =>
                    `${index + 1}. [${escapeMarkdownLinkText(citation.label)}](${escapeMarkdownUrl(citation.href)})`);
                return `\n\n**References:**\n\n${lines.join('\n')}`;
            }

            const items = citations.map(citation =>
                `<li><a href="${sanitizeHtml(citation.href)}">${sanitizeHtml(citation.label)}</a></li>`).join('');
            return `\n<div class="references"><strong>References:</strong><ol>${items}</ol></div>`;
        }

        // Render only the conversation's own structured components. Keep the live
        // control state where the component displays it; never inspect the chat
        // composer, other forms or a widget's scripts, handlers or backing state.
        const WIDGET_SELECTOR = '[data-d-component]';
        const WIDGET_LAYOUTS = new Set(['card', 'grid', 'grid-item', 'carousel', 'carousel-item', 'row', 'caption', 'pressable', 'button']);
        const widgetBars = new WeakMap();
        const widgetItems = new WeakSet();

        function widgetCharts(root) {
            // A horizontal chart has repeated label/value pairs with a decorative
            // bar inside the row or directly beneath it. Preserve the actual values
            // even when the author uses different units or approximate labels.
            const bars = new Map();
            for (const row of queryAll(root, '[data-d-component="row"]')) {
                if (row.closest('pre, code, table')) continue;
                const container = row.nextElementSibling?.matches('[data-d-component="box"]') &&
                    row.parentElement.children.length === 2 ? row.parentElement : row;
                if (container.querySelector('a, code, pre, img, table, button, input, svg, [role="slider"]')) continue;
                const bar = queryAll(container, '[style]').find(node => /^\d{1,3}(?:\.\d+)?%$/.test(node.style.width) &&
                    node.style.height && !node.textContent.trim());
                if (!bar || parseFloat(bar.style.width) > 100) continue;
                const cells = Array.from(row.children, cell => normalizeWhitespace(cell.textContent)).filter(Boolean);
                if (cells.length !== 2 || !/\d/.test(cells[1]) ||
                    normalizeWhitespace(container.textContent).replace(/\s/g, '') !== cells.join('').replace(/\s/g, '')) continue;
                bars.set(container, { cells, width: parseFloat(bar.style.width) });
            }
            for (const node of bars.keys()) {
                const group = [];
                let cursor = node;
                while (bars.has(cursor)) {
                    group.push({ item: cursor, ...bars.get(cursor) });
                    bars.delete(cursor);
                    cursor = cursor.nextElementSibling;
                }
                if (group.length < 2) continue;
                const table = node.ownerDocument.createElement('table');
                const header = table.insertRow();
                const prev = node.previousElementSibling;
                const labels = prev?.matches('[data-d-component="row"]') ? queryAll(prev, '[role="columnheader"]') : [];
                const names = labels.length === 2 ? labels.map(label => normalizeWhitespace(label.textContent)) :
                    ['Label', group.every(row => row.cells[1].endsWith('%')) ? 'Value (%)' : 'Value'];
                if (labels.length === 2) labels.forEach(label => label.remove());
                for (const name of names) {
                    const cell = node.ownerDocument.createElement('th');
                    cell.scope = 'col';
                    cell.textContent = name;
                    header.appendChild(cell);
                }
                node.before(table);
                for (const { item, cells, width } of group) {
                    const row = table.insertRow();
                    for (const value of cells) row.insertCell().textContent = value;
                    widgetBars.set(row, width);
                    item.remove();
                }
            }
            for (const row of queryAll(root, '[data-d-component="row"]')) {
                if (row.closest('pre,code') || row.children.length !== 3) continue;
                const [left, spacer, right] = row.children;
                if (!left.matches('p') || !right.matches('p') || spacer.childNodes.length ||
                    !(spacer.dataset.dComponent === 'spacer' || /^\d+px$/.test(spacer.style.width))) continue;
                if (Array.from(row.childNodes).some(node => node.nodeType === 3 && node.textContent.trim())) continue;
                const line = root.ownerDocument.createElement('p');
                line.append(...left.childNodes, ' — ', ...right.childNodes);
                row.replaceWith(line);
            }
        }

        function incrementWidgetStat(stats, key, amount = 1) {
            if (stats && amount > 0) stats[key] = (stats[key] || 0) + amount;
        }

        function widgetSection(doc, label) {
            const line = doc.createElement('p');
            const title = doc.createElement('strong');
            title.textContent = label;
            line.append(title);
            return line;
        }

        function widgetMedia(nodes, media, budget, stats, literal, format) {
            for (const node of nodes('[data-d-inline]')) {
                if (/^\+\d+$/.test(node.textContent.trim())) node.before(' ');
            }
            for (const image of nodes('img, svg')) {
                if (image.parentElement.closest('svg') || image.closest('[data-d-component="icon"]')) continue;
                if (image.matches('svg') && image.closest('button, [role="button"]') &&
                    !image.matches('[data-d-component="svg"], [role="img"]')) {
                    image.remove();
                    continue;
                }
                const source = media.get(image);
                if (source === DUPLICATE_MEDIA) continue;
                const alt = image.getAttribute('alt') || image.getAttribute('aria-label');
                if (image.matches('img') && !source?.graphic) {
                    if (!alt && image.closest('[data-d-inline]') && [image, image.parentElement].some(node =>
                        [node.style.width, node.style.height].every(value => /^\d+px$/.test(value) && parseInt(value, 10) <= 16))) {
                        image.remove();
                    } else if (!source) incrementWidgetStat(stats, 'missingImages');
                    else if (isSafeRemoteImageSource(source)) {
                        const url = new URL(source);
                        if (url.username || url.password || url.search || url.hash || url.pathname.includes('/backend-api/')) {
                            media.delete(image);
                            incrementWidgetStat(stats, 'missingImages');
                        } else incrementWidgetStat(stats, 'linkedImages');
                    } else if (budget.deferred?.has(source)) budget.deferred.get(source).widget = true;
                    if (alt) image.setAttribute('alt', alt);
                    continue;
                }
                const { token, caption } = widgetGraphic(image, source?.graphic, budget);
                const doc = image.ownerDocument;
                const target = doc.createElement('img');
                const card = image.closest('[data-d-component="card"], [data-d-component="grid-item"], [data-d-component="carousel-item"]');
                const heading = queryAll(card || image.parentElement, 'h1, h2, h3, h4, [data-d-component="title"]')
                    .find(label => label.closest('[data-d-component="card"], [data-d-component="grid-item"], [data-d-component="carousel-item"]') === card);
                target.alt = normalizeWhitespace(alt || heading?.textContent || 'Graphic');
                if (token) media.set(target, token);
                else if (!caption || (budget.deferred && getWindow(doc)?.CanvasRenderingContext2D)) incrementWidgetStat(stats, 'missingImages');
                const description = doc.createElement('p');
                if (caption) description.textContent = 'Graphic text: ' + (format === 'markdown'
                    ? caption.replace(/[\\`*_\[\]()<>|/:&]/g, '\\$&') : caption);
                if (token || !caption) image.before(target);
                if (caption) image.before(description);
                image.remove();
            }
        }

        function widgetSliders(nodes, stats, literal) {
            for (const slider of nodes('[data-d-component="slider"]')) {
                const thumbs = queryAll(slider, '[role="slider"]');
                if (!thumbs.length) continue;
                const values = thumbs.map(thumb => thumb.getAttribute('aria-valuetext') || thumb.getAttribute('aria-valuenow')).filter(Boolean);
                const first = thumbs[0];
                const min = first.getAttribute('aria-valuemin');
                const max = first.getAttribute('aria-valuemax');
                const label = first.getAttribute('aria-label');
                const marks = queryAll(slider, '*').filter(node => !node.children.length && !node.closest('[role="slider"]'))
                    .map(node => normalizeWhitespace(node.textContent)).filter(Boolean);
                let value = values.join(' to ');
                const row = slider.previousElementSibling;
                if (row?.matches('[data-d-component="row"]') && row.querySelector('label') && !row.querySelector('input,button,svg,img')) {
                    const cells = Array.from(row.children).filter(node => node.textContent.trim());
                    if (cells.length === 2) {
                        const [name, display] = cells;
                        const shown = normalizeWhitespace(display.textContent);
                        if (/^[^\d+-]*[+-]?\d+(?:\.\d+)?%?$/.test(shown) && value &&
                            Number(shown.replace(/[^\d.+-]/g, '')) === Number(value)) value = '';
                        const line = slider.ownerDocument.createElement('p');
                        line.append(normalizeWhitespace(name.textContent) + ' — ', ...display.childNodes);
                        row.replaceWith(line);
                    }
                }
                const parts = [value, min && max && 'Range ' + min + ' to ' + max, ...marks].filter(Boolean);
                if (!parts.length) continue;
                const line = slider.ownerDocument.createElement('p');
                line.textContent = (label && label !== 'Slider' ? literal(label) + ': ' : '') + parts.map(literal).join(' · ');
                slider.replaceWith(line);
                incrementWidgetStat(stats, 'controls', thumbs.length);
            }
        }

        function widgetControls(clone, controls, live, stats, literal, isWidget) {
            const doc = clone.ownerDocument;
            // Resolve associations before replacing any controls. A label may
            // describe multiple fields, or be a hidden accessible name.
            const names = new Map(queryAll(clone, '[id]').map(node => [node.id, node]));
            const labelled = queryAll(clone, 'label[for]');
            const used = new Set();
            const inputs = new Map();
            controls.forEach((node, index) => {
                if (!clone.contains(node) || !isWidget(node)) return;
                const source = live[index];
                const type = source.matches('input') ? source.type : source.getAttribute('role') || source.type;
                const toggle = /^(checkbox|radio|switch)$/.test(type);
                const root = source.closest('[data-d-component="card"]') || source.closest(WIDGET_SELECTOR)?.parentElement;
                const wrapper = node.closest('label');
                const labels = labelled.filter(label => node.id && label.htmlFor === node.id && isWidget(label));
                const references = (source.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
                const named = references.map(id => names.get(id)).filter(label => label && isWidget(label));
                const ariaName = references.map(id => {
                    const element = source.ownerDocument.getElementById(id);
                    return root?.contains(element) && !element.matches('input, select, textarea, script, style') ? element.textContent : '';
                }).join(' ').trim() || source.getAttribute('aria-label');
                const associated = wrapper ? [wrapper] : labels;
                const name = normalizeWhitespace(ariaName || associated.map(item => item.textContent).join(' '));
                let value;
                if (toggle) {
                    const checked = source.matches('input') ? (source.indeterminate ? 'mixed' : String(source.checked))
                        : source.getAttribute('aria-checked');
                    if (type === 'radio') value = checked === 'true' ? '(selected)' : checked === 'false' ? '(not selected)' : '';
                    else value = checked === 'true' ? '[x]' : checked === 'false' ? '[ ]' :
                        checked === 'mixed' ? (name ? '(partially checked)' : '[-]') : '';
                } else if (source.matches('select')) {
                    value = Array.from(source.selectedOptions, option => option.textContent).join(', ');
                } else if (source.matches('[role="slider"]')) {
                    value = source.getAttribute('aria-valuetext') || source.getAttribute('aria-valuenow');
                } else if (source.matches('input') && /^(number|range|date|time|month|week|text)$/.test(source.type) &&
                    !/password|cc-|one-time-code/i.test(source.autocomplete)) {
                    value = source.value;
                }
                if (!value && !(name && (toggle || node.matches('button[id]:empty')))) {
                    if (node.matches('input, select')) node.remove();
                    return;
                }
                const line = doc.createElement('p');
                if (toggle || !value) {
                    if (value) line.append(value + ' ');
                    if (!ariaName && associated.length === 1) {
                        if (wrapper) node.remove();
                        line.append(...associated[0].childNodes);
                    } else if (name) line.append(literal(name));
                    else if (node.matches('button')) line.append(...node.childNodes);
                    else {
                        node.replaceWith(' ' + value + ' ');
                        incrementWidgetStat(stats, 'controls');
                        return;
                    }
                    line.dataset.dComponent = 'list-item';
                } else {
                    const slider = source.matches('[role="slider"]');
                    const prefix = name && name !== 'Slider' ? literal(name) + (slider ? ': ' : ' — ') : '';
                    line.append(prefix + literal(normalizeWhitespace(value)));
                    const card = node.closest('[data-d-component="card"]');
                    if (card && !inputs.has(card)) inputs.set(card, line);
                }
                (wrapper || node).replaceWith(line);
                for (const item of [...labels, ...named]) if (!item.contains(line)) used.add(item);
                incrementWidgetStat(stats, 'controls');
            });
            for (const item of used) if (!item.querySelector('input,select,button,img,pre')) item.remove();
            for (const [card, line] of inputs) {
                const grid = card.querySelector('[data-d-component="grid"]');
                if (!grid || !grid.querySelector('[data-d-component="caption"]') || !(line.compareDocumentPosition(grid) & 4)) continue;
                const labels = queryAll(card, 'h1,h2,h3,h4,p,strong').map(node => normalizeWhitespace(node.textContent).toLowerCase());
                if (!labels.includes('inputs')) line.before(widgetSection(doc, 'Inputs'));
                if (!labels.includes('results')) grid.before(widgetSection(doc, 'Results'));
            }
        }

        function widgetLists(nodes, literal) {
            for (const list of nodes('[role="list"]')) {
                const title = normalizeWhitespace(list.getAttribute('aria-label'));
                if (title && !list.textContent.includes(title)) list.prepend(widgetSection(list.ownerDocument, literal(title)));
                for (const item of queryAll(list, '[role="listitem"]')) item.dataset.dComponent = 'list-item';
            }
            for (const card of nodes('[data-d-component="card"]')) {
                if (!queryAll(card, 'h1,h2,h3,p').some(node => /^\s*[€$£¥]\d/.test(node.textContent))) continue;
                const divider = card.querySelector('[data-d-component="divider"]');
                const features = [];
                for (let node = divider?.nextElementSibling; node?.querySelector('[data-d-component="icon"]'); node = node.nextElementSibling) {
                    features.push(node);
                }
                if (features.length < 2) continue;
                features[0].before(widgetSection(card.ownerDocument, 'Features'));
                for (const node of features) node.dataset.dComponent = 'list-item';
            }
            for (const icon of nodes('[data-d-component="icon"]')) {
                const name = icon.getAttribute('aria-label') || icon.querySelector('title')?.textContent ||
                    ({ x: '✗', check: '✓' })[icon.dataset.icon];
                icon.replaceWith(name ? literal(name) + ' ' : '');
            }
            const options = new Set();
            for (const node of nodes('button[data-d-component], [role="button"][data-d-component]')) {
                const option = node.dataset.dComponent === 'pressable';
                const selected = node.getAttribute('aria-pressed') === 'true' || node.getAttribute('aria-selected') === 'true';
                const disabled = node.disabled || node.getAttribute('aria-disabled') === 'true';
                const block = node.ownerDocument.createElement('div');
                block.dataset.dComponent = option ? 'list-item' : 'button';
                if (!option) block.append('Action: ');
                if (selected) block.append('✓ ');
                if (disabled) block.append('(disabled) ');
                for (const child of queryAll(node, 'h1,h2,h3,h4,p,[data-d-component="row"]')) {
                    if (!child.closest('pre, code')) child.replaceWith(...child.childNodes, ' ');
                }
                if (!node.textContent.trim() && node.getAttribute('aria-label')) block.append(literal(node.getAttribute('aria-label')));
                block.append(...node.childNodes);
                const parent = node.parentElement;
                if (option) options.add(block);
                const wrapper = option && parent.matches('[data-d-component="grid-item"]') && parent.children.length === 1 ? parent : node;
                wrapper.replaceWith(block);
            }
            for (const item of nodes('[data-d-component="list-item"]')) {
                if (!item.parentElement || item.closest('ul')) continue;
                const parent = item.parentElement;
                const list = item.ownerDocument.createElement('ul');
                item.before(list);
                let next = item;
                while (next?.matches('[data-d-component="list-item"]')) {
                    const line = item.ownerDocument.createElement('li');
                    next.normalize();
                    line.append(...next.childNodes);
                    widgetItems.add(line);
                    list.append(line);
                    const current = next;
                    next = next.nextSibling;
                    while (next?.nodeType === 3 && !next.textContent.trim()) next = next.nextSibling;
                    if (next?.nodeType !== 1) next = null;
                    current.remove();
                }
                if (list.children.length > 1 && options.has(item)) {
                    if (parent.dataset.dComponent === 'grid' && parent.children.length === 1) parent.replaceWith(list);
                    list.before(widgetSection(list.ownerDocument, 'Options'));
                }
            }
        }

        function prepareWidgets(original, clone, format, options, mediaSources) {
            if (!original.querySelector(WIDGET_SELECTOR)) return;
            const stats = options.widgetStats;
            const selector = 'input, select, button[id]:empty, [role="slider"], [role="checkbox"], [role="radio"], [role="switch"]';
            const live = queryAll(original, selector);
            const controls = queryAll(clone, selector);
            const literal = value => format === 'markdown'
                ? String(value).replace(/[\\`*_\[\]()<>|/]/g, '\\$&') : value;
            const isWidget = node => node.closest(WIDGET_SELECTOR) &&
                !node.closest('pre, code, code-block, [data-message-actions], [data-chat-exporter-ui]');
            // A cloned field loses CSS inherited from the live page. Check the
            // actual field and its ancestors before exposing a live form value.
            const win = getWindow(original.ownerDocument);
            const visibility = new WeakMap();
            const hidden = element => {
                if (!visibility.has(element)) {
                    const style = win?.getComputedStyle?.(element);
                    visibility.set(element, element.matches('.sr-only, [hidden], [aria-hidden="true"]') ||
                        style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0');
                }
                return visibility.get(element);
            };
            controls.forEach((field, index) => {
                if (!isWidget(field)) return;
                for (let source = live[index]; source; source = source.parentElement) {
                    if (hidden(source)) {
                        field.remove();
                        return;
                    }
                }
            });
            for (const node of queryAll(clone, '[hidden], [aria-hidden="true"], [style]')) {
                if ((isWidget(node) || node.querySelector(WIDGET_SELECTOR) || (node.hidden && !node.closest('pre,code'))) &&
                    (node.hidden || node.getAttribute('aria-hidden') === 'true' ||
                    node.style.display === 'none' || node.style.visibility === 'hidden')) node.remove();
            }
            const roots = queryAll(clone, WIDGET_SELECTOR).filter(node => isWidget(node) && !node.parentElement.closest(WIDGET_SELECTOR));
            if (roots.length) observeRenderedWidgets(stats, options.widgetTurn, roots, clone, options.widgetsOnly);
            if (options.widgetsOnly) clone.replaceChildren(...roots);
            if (stats) {
                for (const node of roots) {
                    stats.widgets++;
                    if (widgetKind(node) === 'unknown') stats.unknown++;
                }
            }
            const nodes = selector => queryAll(clone, selector).filter(isWidget);
            nodes('[data-d-component="grid-item"], [data-d-component="carousel-item"]').forEach(item => widgetItems.add(item));
            for (const strong of nodes('strong, b')) {
                while (strong.nextSibling?.matches?.('strong,b')) {
                    const next = strong.nextSibling;
                    strong.append(...next.childNodes);
                    next.remove();
                }
            }
            for (const title of nodes('h1, h2, h3, h4')) {
                if (!title.matches('[data-d-component="title"]') && !title.closest('[data-d-component="grid-item"]')?.querySelector('[data-d-component="caption"]')) continue;
                if (!/^[€$£¥]?\d[\d,.+% –-]*(?:[kmbx]\+?|months?|years?)?$/i.test(title.textContent.trim())) continue;
                const line = clone.ownerDocument.createElement('p');
                line.append(...title.childNodes);
                title.replaceWith(line);
            }
            widgetSliders(nodes, stats, literal);
            widgetControls(clone, controls, live, stats, literal, isWidget);
            widgetLists(nodes, literal);
            const budget = options.imageBudget || createImageBudget(options);
            budget.widgetStats = stats;
            widgetMedia(nodes, mediaSources, budget, stats, literal, format);
            widgetCharts(clone);
        }

        function serializeMessageContent(element, format, options = {}) {
            const clone = element.cloneNode(true);
            const replacements = [];

            annotatePreWrapElements(element, clone);
            const mediaSources = annotateMediaSources(element, clone, options.imageBudget || createImageBudget(options));
            prepareWidgets(element, clone, format, options, mediaSources);
            if (options.pageFiles) collectPageFiles(clone, options.pageFiles);
            const citations = collectCitations(clone);
            processSourceReferences(clone, format, replacements);
            // Cards implemented as buttons disappear with the rest of the UI if
            // they are not converted first (issue #32).
            processCards(clone, format, replacements);
            removeUiElements(clone);
            if (options.stripMessageMetadata) {
                queryAll(clone, MESSAGE_TIMESTAMP_SELECTOR).forEach(element => element.remove());
            }
            processCodeBlocks(clone, format, replacements);
            processMath(clone);
            processMedia(clone, format, replacements, mediaSources);
            processLinks(clone, format, replacements);
            processTables(clone, format, replacements);

            if (format === 'markdown') {
                if (isVerbatimTextElement(clone)) {
                    return preWrapText(clone).trim();
                }

                const markdown = cleanMarkdown(serializeMarkdownChildren(clone, { replacements }));
                observeWidgetOutput(clone, markdown, replacements, format);
                return (restoreReplacements(markdown, replacements) + renderReferences(citations, format)).trim();
            }

            const html = serializeHtmlChildren(clone, replacements)
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            observeWidgetOutput(clone, html, replacements, format);
            return restoreReplacements(html, replacements) + renderReferences(citations, format);
        }

        function detectProvider(doc) {
            const url = doc.defaultView?.location?.href || '';
            if (/gemini\.google\.com/i.test(url) || doc.querySelector('user-query, model-response')) return 'gemini';
            return 'chatgpt';
        }

        function providerFor(providerName, doc) {
            const id = providerName || detectProvider(doc);
            return PROVIDERS[id] || PROVIDERS.chatgpt;
        }

        function meaningfulScore(element) {
            const richCount = richContentCount(element);
            return normalizeWhitespace(element.textContent).length + richCount * 200;
        }

        function richContentCount(element) {
            const structured = queryAll(element, 'pre, code-block, table, img, canvas, video, audio, annotation, script[type^="math/tex"], [data-d-component]').length;
            const cards = Array.from(element?.querySelectorAll?.('*') || []).filter(candidate => Boolean(cardSignal(candidate))).length;
            return structured + cards;
        }

        function isValidMessage(element, provider) {
            // Our own progress UI is in the page while the sweep runs. It lives
            // outside the conversation container and carries no message markers, so
            // it should never match — this is belt and braces, because a UI element
            // captured as a message would end up in the reader's export.
            if (element?.closest?.('[data-chat-exporter-ui]')) return false;

            const scope = messageScope(element, provider);
            const text = normalizeWhitespace(scope?.textContent);
            const richCount = richContentCount(scope);

            if (!text && richCount === 0) return false;
            if (text.length > 200000) return false;
            if (matches(element, 'nav, aside, header, footer, form, menu')) return false;
            if (element.querySelector('textarea, input[type="text"], [contenteditable="true"]') &&
                !matches(element, '[data-message-author-role], [data-message-role], [data-chatgpt-search-unit-key], [data-chatgpt-search-message-ids]')) return false;
            if (getClassName(element).match(/\b(typing|loading|spinner)\b/i)) return false;

            return true;
        }

        function findMessages(doc, provider) {
            for (const selector of provider.messageSelectors) {
                const messages = topLevelElements(queryAll(doc, selector)).filter(element => isValidMessage(element, provider));
                if (messages.length > 0) {
                    console.log(`[Chat Exporter] ${provider.id}: using selector "${selector}" (${messages.length} messages)`);
                    return messages;
                }
            }

            const container = doc.querySelector('[role="main"], main, [class*="conversation"], [class*="chat"]');
            if (!container) return [];

            return topLevelElements(queryAll(container, ':scope > article, :scope > section, :scope > div')).filter(element => isValidMessage(element, provider));
        }

        // The selector that currently matches at least one real message, or null.
        function resolveMessageSelector(doc, provider) {
            for (const selector of provider.messageSelectors) {
                if (topLevelElements(queryAll(doc, selector)).some(element => isValidMessage(element, provider))) return selector;
            }
            return null;
        }

        // Every element the message selector matches, including turns the provider
        // has mounted but not filled in yet — isValidMessage hides those, and a
        // sweep needs to know they exist so it can wait for them. The selector is
        // passed in because a screenful can be entirely mid-mount, and rediscovering
        // it from that snapshot would find nothing at all.
        function findMessageCandidates(doc, selector) {
            return selector ? topLevelElements(queryAll(doc, selector)) : [];
        }

        function selectContentRoot(messageElement, provider) {
            const scope = messageScope(messageElement, provider);
            const roots = Array.from(new Set([messageElement, scope].filter(Boolean)));
            const candidates = [...roots];

            provider.contentSelectors.forEach(selector => {
                roots.forEach(root => {
                    if (matches(root, selector)) candidates.push(root);
                    candidates.push(...queryAll(root, selector));
                });
            });

            return Array.from(new Set(candidates))
                .filter(Boolean)
                .sort((a, b) => meaningfulScore(b) - meaningfulScore(a))[0] || messageElement;
        }

        // The role a signed-in transcript unit renders: from its key, or, for a
        // generated image (which has no key), from the "ChatGPT said:" label that
        // is its sibling.
        function transcriptUnitRole(element) {
            const keyed = String(element.getAttribute?.('data-chatgpt-search-unit-key') || '').match(/:(user|assistant)$/)?.[1];
            if (keyed || !element.hasAttribute?.('data-chatgpt-search-message-ids')) return keyed || '';
            for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
                if (sibling.hasAttribute('data-chatgpt-search-message-ids')) break;
                const role = sibling.getAttribute('data-conversation-role');
                if (role === 'user' || role === 'assistant') return role;
            }
            return '';
        }

        function identifySender(element, index, provider) {
            const tag = element.tagName.toLowerCase();
            if (tag === 'user-query') return { sender: 'You', reliable: true };
            if (tag === 'model-response') return { sender: provider.assistantName, reliable: true };

            const unitRole = transcriptUnitRole(element);
            if (unitRole) return { sender: unitRole === 'user' ? 'You' : provider.assistantName, reliable: true };

            const roleSelector = '[data-message-author-role], [data-message-role], [data-author], [data-sender]';
            const roleCarrier = matches(element, roleSelector) ? element : element.querySelector?.(roleSelector);
            const role = roleCarrier?.getAttribute('data-message-author-role') || roleCarrier?.getAttribute('data-message-role') ||
                roleCarrier?.getAttribute('data-author') || roleCarrier?.getAttribute('data-sender');
            if (role) {
                const normalizedRole = role.toLowerCase();
                if (normalizedRole === 'user') return { sender: 'You', reliable: true };
                if (['assistant', 'model', 'bot', 'chatgpt', 'gemini'].includes(normalizedRole)) {
                    return { sender: provider.assistantName, reliable: true };
                }
            }

            const classAndAttrs = [
                getClassName(element),
                element.getAttribute('aria-label'),
                element.getAttribute('data-testid'),
                element.getAttribute('data-test-id')
            ].filter(Boolean).join(' ').toLowerCase();

            if (classAndAttrs.match(/\b(user|human|query)\b/)) return { sender: 'You', reliable: false };
            if (classAndAttrs.match(/\b(assistant|model|response|chatgpt|gemini|bard)\b/)) return { sender: provider.assistantName, reliable: false };

            const textStart = normalizeWhitespace(element.textContent).slice(0, 220).toLowerCase();
            if (/^(i understand|i can help|here's|i'll|let me|i'd be happy|certainly|of course|absolutely)/.test(textStart)) {
                return { sender: provider.assistantName, reliable: false };
            }

            if (/^(can you|please help|how do i|i need|i want|help me|could you|explain|what is)/.test(textStart)) {
                return { sender: 'You', reliable: false };
            }

            return { sender: index % 2 === 0 ? 'You' : provider.assistantName, reliable: false };
        }

        function captureMessage(state, messageElement, provider, format) {
            const key = messageKey(messageElement, provider, state.container);
            if (state.seen.has(key)) return true;
            const contentRoot = selectContentRoot(messageElement, provider);
            const pageFiles = state.archive && provider.id === 'chatgpt' ? [] : null;
            const messageId = providerMessageId(messageElement, provider);
            const content = serializeMessageContent(contentRoot, format, {
                widgetTurn: providerIds(messageId)[0],
                stripMessageMetadata: true, imageBudget: state.imageBudget, pageFiles, widgetStats: state.widgetStats
            });
            // Empty mounted turns stay eligible for a later capture.
            if (!normalizeWhitespace(content) && !pageFiles?.length) return false;
            state.seen.add(key);

            const index = state.messages.length;
            const sender = identifySender(messageElement, index, provider);
            const timestamp = extractMessageTimestamp(messageElement, provider);
            const message = {
                sender: sender.sender,
                senderType: sender.sender === 'You' ? 'user' : 'assistant',
                reliableSender: sender.reliable,
                content,
                index,
                order: conversationOffset(messageElement, state.container, provider)
            };
            if (messageId) message.providerMessageId = messageId;
            if (pageFiles) {
                state.archive.set(message, {
                    messageId: providerIds(messageId)[0],
                    descriptors: pageFiles
                });
            }
            if (timestamp) Object.assign(message, timestamp);
            state.messages.push(message);
            state.lines = (state.lines || 0) + String(content).split('\n').length;
            return true;
        }

        // Where a message sits in the whole conversation, not in the viewport: the
        // sweep visits messages in whatever order the virtualizer mounts them, so
        // capture order is not conversation order.
        function conversationOffset(element, container, provider) {
            const rect = messageScope(element, provider)?.getBoundingClientRect?.();
            if (!rect) return 0;
            const scrolled = container ? container.scrollTop : (getWindow(element.ownerDocument)?.scrollY || 0);
            return rect.top + scrolled;
        }

        // A capture that starts at the top can still see turns the virtualizer left
        // mounted from the previous scroll position, which lands them in the export
        // ahead of the turns that actually precede them.
        function sortByConversationOrder(messages, provider) {
            messages.sort((a, b) => a.order - b.order || a.index - b.index);
            messages.forEach((message, index) => {
                message.index = index;
                delete message.order;

                // Providers without role markers fall back to alternating senders,
                // which was decided in capture order — redo it in reading order.
                const previous = messages[index - 1];
                if (message.reliableSender || !previous) return;
                const flipped = previous.senderType === 'user';
                message.sender = flipped ? provider.assistantName : 'You';
                message.senderType = flipped ? 'assistant' : 'user';
            });
            return messages;
        }

        function buildConversation(doc, provider, options, messages) {
            // Diagnostic counts are deliberately independent of conversation
            // text, account identifiers, DOM attributes and form values.
            if (options.debugWidgets === true) console.info('[Chat Exporter] Widget counts', options.widgetStats);
            const conversation = {
                version: ENGINE_VERSION,
                ...(options.debugWidgets === true && { widgetDiagnostics: options.widgetStats }),
                provider: provider.id,
                providerLabel: provider.assistantName,
                sourceLabel: provider.sourceLabel,
                title: extractConversationTitle(doc, provider),
                sourceUrl: options.includeSourceUrl === true ? doc.defaultView?.location?.href || '' : '',
                date: formatDate(options.date || new Date()),
                messages
            };
            conversationStats.set(conversation, options.widgetStats);
            return conversation;
        }

        function chatGptConversationId(doc) {
            try {
                const url = new URL(doc.defaultView?.location?.href || '');
                const match = url.pathname.match(/(?:^|\/)c\/([^/]+)/);
                return match ? decodeURIComponent(match[1]) : '';
            } catch (error) {
                return '';
            }
        }

        // ChatGPT wraps its inline citation markers in private-use code points:
        // U+E200 "cite" U+E202 "turn1search0" U+E201. They are invisible machinery,
        // not text — rendering payload markdown without removing them puts
        // "citeturn1search0" in the middle of a sentence.
        // The inner match excludes the delimiters instead of using a lazy
        // [\s\S]*?: markers never nest, so real input matches identically, and a
        // payload full of unclosed U+E200s scans linearly instead of quadratically
        // (CodeQL js/polynomial-redos).
        const PAYLOAD_CITATION_MARKER = /\uE200[^\uE200\uE201]*\uE201/g;
        const PAYLOAD_PRIVATE_USE = /[\uE200-\uE20F]/g;

        function stripPayloadMarkers(value) {
            return String(value ?? '').replace(PAYLOAD_CITATION_MARKER, '').replace(PAYLOAD_PRIVATE_USE, '');
        }

        function hostnameOf(href) {
            try {
                return new URL(href).hostname.replace(/^www\./, '');
            } catch (error) {
                return '';
            }
        }

        // metadata.content_references carries the real title and URL of each source
        // — strictly better than the DOM, where the same citation renders as a pill
        // labelled "W3C+1".
        function payloadCitations(message) {
            const references = message?.metadata?.content_references;
            if (!Array.isArray(references)) return [];

            const seen = new Set();
            const citations = [];
            references.forEach(reference => {
                if (reference?.type === 'client_defined_widget' || reference?.type === 'file') return;
                (Array.isArray(reference?.items) ? reference.items : []).forEach(item => {
                    const href = String(item?.url || '').trim();
                    if (!href || seen.has(href) || isUnsafeHref(href)) return;
                    seen.add(href);
                    citations.push({
                        href,
                        label: normalizeWhitespace(item?.title) || hostnameOf(href) || href
                    });
                });
            });
            return citations;
        }

        // Each marker is replaced in place by the source it points at, so a citation
        // reads as a link rather than vanishing.
        function resolvePayloadCitations(text, message, format) {
            const references = message?.metadata?.content_references;
            let result = String(text ?? '');

            if (Array.isArray(references)) {
                references.forEach(reference => {
                    // A widget's matched_text can be an entire fenced program.
                    // Only identified links get rewritten. stripPayloadMarkers
                    // below removes orphaned citation tokens without deleting prose.
                    if (reference?.type === 'client_defined_widget' || reference?.type === 'file') return;
                    const marker = reference?.matched_text;
                    if (typeof marker !== 'string' || !marker.trim()) return;

                    const item = (Array.isArray(reference.items) ? reference.items : [])
                        .find(candidate => candidate?.url && !isUnsafeHref(String(candidate.url)));
                    if (!item || !result.includes(marker)) return;

                    const href = String(item.url);
                    const label = normalizeWhitespace(item.title) || hostnameOf(href) || href;
                    const link = format === 'markdown'
                        ? ` ([${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(href)}))`
                        : ` (<a href="${sanitizeHtml(href)}">${sanitizeHtml(label)}</a>)`;
                    result = result.split(marker).join(link);
                });
            }

            return stripPayloadMarkers(result);
        }

        function payloadContentText(content) {
            if (!content || !Array.isArray(content.parts)) return '';
            return content.parts.map(part => {
                if (typeof part === 'string') return part;
                if (!part || typeof part !== 'object') return '';
                if (typeof part.text === 'string') return part.text;
                if (typeof part.content === 'string') return part.content;
                // A multimodal part is an asset pointer with no text of its own.
                // Returning '' for it is why an image-only turn rendered empty and
                // was dropped entirely; its media is added by the caller from
                // payloadAttachmentDescriptors.
                return '';
            }).filter(Boolean).join('\n\n').trim();
        }

        // ── Interface replies (issue #47) ─────────────────────────────────────
        //
        // GPT-6 can answer with an interface: options to pick, a button, a link
        // card. ChatGPT stores the model's source for it as the message part —
        // Markdown mixed with JSX-like component tags, `{@body const
        // [choice,setChoice] = DIL.useState("md")}` state and click handlers — and
        // compiles it into the controls the reader sees. The payload-first read
        // took that part for Markdown, so the source reached the reader's file.
        //
        // Beside every compiled program the server keeps a Markdown fallback for
        // clients that cannot run it: the prose, citations in the inline markup
        // resolvePayloadCitations already reads, and interactive parts reduced to
        // static text. That is the Markdown an export wants. Its location,
        // `metadata.model_dil_v2.fallbackMarkdown`, comes from a third-party
        // description of the feature (openui.com, 2026-10-08) and is unverified
        // against a live payload, so any `model_dil*` key is read, and a reply
        // without a fallback is converted from its source (renderDilSource).
        function dilFallbackMarkdown(message) {
            const metadata = message?.metadata;
            if (!metadata || typeof metadata !== 'object') return '';
            for (const key of Object.keys(metadata)) {
                if (!/^model_dil(?:_v\d+)?$/.test(key)) continue;
                const dil = metadata[key];
                const fallback = dil && typeof dil === 'object' ? (dil.fallbackMarkdown ?? dil.fallback_markdown) : null;
                if (typeof fallback === 'string' && fallback.trim()) return fallback;
            }
            return '';
        }

        const interfaceMessages = new WeakMap();
        const fallbackMessages = new WeakSet();

        // An interface reply reads as its fallback everywhere the export looks at
        // it. Only its text parts are replaced; an asset pointer stays, so an
        // image it carried is still found by payloadAttachmentDescriptors.
        function payloadInterfaceMessage(message) {
            if (!message || typeof message !== 'object' || message.author?.role !== 'assistant') return message;
            if (interfaceMessages.has(message)) return interfaceMessages.get(message);
            const fallback = dilFallbackMarkdown(message);
            let rendered = message;
            if (fallback) {
                const parts = Array.isArray(message.content?.parts) ? message.content.parts : [];
                // A pointer can also carry caption text. Keep the file identity
                // without letting the source caption override the readable reply.
                const assets = parts.filter(part => part && typeof part === 'object' &&
                    (part.asset_pointer || part.file_id || (typeof part.text !== 'string' && typeof part.content !== 'string')))
                    .map(({ text, content, ...asset }) => asset);
                rendered = { ...message, content: { content_type: 'text', ...message.content, parts: [fallback, ...assets] } };
                fallbackMessages.add(rendered);
            }
            interfaceMessages.set(message, rendered);
            return rendered;
        }

        // What follows reads interface source when no fallback was stored. The
        // rule is to keep what the reader could read — option labels in order,
        // a button's text, links, citations, code — and drop the machinery.
        // Nothing is evaluated: attributes are read as text, expressions skipped.

        // Names are matched case-sensitively. The source spells layouts and
        // controls in lower case and its own components in PascalCase, so
        // `Option<Card>` or `List<Row>` in prose is never one of them.
        const DIL_LAYOUT = new Set(['box', 'stack', 'grid', 'card', 'form', 'AppBlock', 'AsyncImageGroup']);
        const DIL_OPTIONS = new Set(['radio', 'checkbox', 'option', 'segment', 'tab']);
        const DIL_GROUPS = new Set(['radio-group', 'checkbox-group', 'toggle-group', 'segmented-control', 'select', 'tabs']);
        // Elements that hold nothing. One written without `/>` must not swallow
        // the text after it.
        const DIL_VOID = new Set(['icon', 'divider', 'separator', 'slider', 'Cite', 'Image', 'AsyncImage']);
        const DIL_COMPONENTS = new Set([...DIL_LAYOUT, ...DIL_OPTIONS, ...DIL_GROUPS, ...DIL_VOID,
            'row', 'text', 'title', 'button', 'Link', 'CodeBlock', 'Entity']);
        // Evidence that a part is interface source, which is what licenses
        // converting it at all. A lower-case tag counts only with an expression
        // attribute (`gap={3}`, `onChange={setChoice}`), which HTML never has, or
        // as `<icon name="…">`; a component counts only with an attribute
        // (`<Cite ref="…"/>`, `<Link url="…"/>`). A bare `<row>` or `<Link>` in a
        // sentence is someone's prose.
        const DIL_PASCAL = new Set(['Link', 'Cite', 'CodeBlock', 'Image', 'AsyncImage', 'AsyncImageGroup', 'Entity', 'AppBlock']);
        const DIL_LOWER_EVIDENCE = new Set(['box', 'row', 'stack', 'grid', 'card', 'icon', 'divider', 'slider',
            'radio', 'checkbox', 'segment', 'radio-group', 'checkbox-group', 'toggle-group', 'segmented-control']);
        // How far one tag, statement or binding may run, and how deep elements
        // nest. Bounded so that malformed input cannot make the scan quadratic or
        // the rendering recurse past the stack.
        const DIL_TAG_LIMIT = 4096;
        const DIL_STATEMENT_LIMIT = 4096;
        const DIL_BINDING_LIMIT = 256;
        const DIL_MAX_DEPTH = 64;

        function isDilComponent(name) {
            return DIL_COMPONENTS.has(name);
        }

        function isDilEvidenceName(name) {
            return DIL_PASCAL.has(name) || DIL_LOWER_EVIDENCE.has(name);
        }

        function isDilEvidence(name, region) {
            if (DIL_PASCAL.has(name)) return /[A-Za-z]/.test(region);
            if (!DIL_LOWER_EVIDENCE.has(name)) return false;
            return /[\w-]\s*=\s*\{/.test(region) || (name === 'icon' && /\bname\s*=\s*["']/.test(region));
        }

        // `{@body …}` opens a line of state. Svelte's `{@html}`, `{@const}` and
        // JSDoc's `{@link}` are other things, and stay.
        const DIL_STATEMENT = /^[ \t]*\{@body\b/;

        // Where a quoted, braced construct ends: the index after its closing
        // character, or -1. Quotes include backticks, so a template literal in a
        // handler cannot end the tag early.
        function dilScanEnd(source, from, limit, stopAt) {
            let depth = 0;
            let quote = '';
            const end = Math.min(source.length, from + limit);
            for (let at = from; at < end; at++) {
                const char = source[at];
                if (quote) {
                    if (char === '\\') at++;
                    else if (char === quote) quote = '';
                    continue;
                }
                if (char === '"' || char === "'" || char === '`') quote = char;
                else if (char === '{') depth++;
                else if (char === '}') {
                    depth--;
                    if (stopAt === '}' && depth === 0) return at + 1;
                    if (depth < 0) depth = 0;
                } else if (stopAt === '>' && depth === 0) {
                    if (char === '>') return at + 1;
                    // A second opener outside quotes or braces starts another
                    // tag. Avoid rescanning its attributes for each broken tag.
                    if (char === '<') return -1;
                }
            }
            return -1;
        }

        // CodeBlock can wrap a string in JSX braces. Decode only a single literal,
        // never substitutions, concatenation or any other executable expression.
        function dilCodeLiteral(value) {
            const quote = value[0];
            if (value.length < 2 || !['"', "'", '`'].includes(quote) || value.at(-1) !== quote) return null;
            const escapes = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
            let code = '';
            for (let at = 1; at < value.length - 1; at++) {
                const char = value[at];
                if (char === quote || (quote === '`' && value.startsWith('${', at))) return null;
                if (char !== '\\') {
                    code += char;
                    continue;
                }
                if (++at === value.length - 1) return null;
                const next = value[at];
                code += escapes[next] ?? (['"', "'", '`', '\\', '$'].includes(next) ? next : '\\' + next);
            }
            return code;
        }

        // Literal attributes only (`url="…"`, `title='…'`). An expression value is
        // state or a handler; it is blanked first so that `choice="md"` inside an
        // onClick is never read as an attribute.
        function dilAttributes(region, codeBlock) {
            const attributes = new Map();
            let plain = '';
            let depth = 0;
            let quote = '';
            for (let at = 0; at < region.length; at++) {
                const char = region[at];
                if (depth > 0) {
                    if (quote) {
                        if (char === '\\') at++;
                        else if (char === quote) quote = '';
                    } else if (char === '"' || char === "'" || char === '`') quote = char;
                    else if (char === '{') depth++;
                    else if (char === '}') depth--;
                    plain += ' ';
                    continue;
                }
                if (quote) {
                    if (char === quote) quote = '';
                    plain += char;
                    continue;
                }
                if (char === '"' || char === "'") quote = char;
                if (char === '{') {
                    const field = codeBlock && /(?:^|\s)(code|content)\s*=\s*$/i.exec(plain);
                    if (field) {
                        const end = dilScanEnd(region, at, DIL_TAG_LIMIT, '}');
                        if (end > 0) {
                            const literal = dilCodeLiteral(region.slice(at + 1, end - 1).trim());
                            if (literal !== null) attributes.set(field[1].toLowerCase(), literal);
                            plain += ' ';
                            at = end - 1;
                            continue;
                        }
                    }
                    depth = 1;
                    plain += ' ';
                    continue;
                }
                plain += char;
            }
            const pattern = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
            let match;
            while ((match = pattern.exec(plain)) !== null) {
                attributes.set(match[1].toLowerCase(), match[2] ?? match[3]);
            }
            return attributes;
        }

        // Each backtick run's closer — the next run of the same length within the
        // paragraph — found once, from the right, so the scan stays linear.
        function dilCodeSpanClosers(source) {
            const runs = [];
            for (let at = 0; at < source.length;) {
                if (source[at] !== '`') {
                    at++;
                    continue;
                }
                let end = at;
                while (source[end] === '`') end++;
                runs.push({ at, end });
                at = end;
            }
            const closers = new Map();
            if (!runs.length) return closers;
            const blankLines = [];
            const blank = /\n[ \t]*\n/g;
            let match;
            while ((match = blank.exec(source)) !== null) {
                blankLines.push(match.index);
                blank.lastIndex = match.index + 1;
            }
            const blankBetween = (from, to) => {
                let low = 0;
                let high = blankLines.length;
                while (low < high) {
                    const middle = (low + high) >> 1;
                    if (blankLines[middle] < from) low = middle + 1;
                    else high = middle;
                }
                return low < blankLines.length && blankLines[low] < to;
            };
            const next = new Map();
            for (let index = runs.length - 1; index >= 0; index--) {
                const run = runs[index];
                const length = run.end - run.at;
                const closer = next.get(length);
                if (closer && !blankBetween(run.end, closer.at)) closers.set(run.at, closer.end);
                next.set(length, run);
            }
            return closers;
        }

        // A fenced block runs to a closing fence of the same character, at least
        // as long, or to the end of the part. Layout indents it, so any leading
        // whitespace is allowed.
        function dilFenceEnd(source, from, fence) {
            let at = source.indexOf('\n', from);
            while (at >= 0) {
                const lineStart = at + 1;
                const lineEnd = source.indexOf('\n', lineStart);
                const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd).trim();
                if (line.length >= fence.length && line[0] === fence[0] && line.split('').every(char => char === fence[0])) {
                    return lineEnd < 0 ? source.length : lineEnd + 1;
                }
                at = lineEnd;
            }
            return source.length;
        }

        // A `{…}` in text is a value the widget computed while it ran, never words
        // the export can know. Only a member access, call or index counts: a
        // brace in maths — `x_{i}`, `\frac{a}{b}` — or a bare `{word}` stays.
        function isDilBinding(source, at, end, previousBindingEnd) {
            const previous = at === previousBindingEnd ? '' : source[at - 1] || '';
            if (previous && '_^\\}$'.includes(previous)) return false;
            if (/\\[A-Za-z]+$/.test(source.slice(Math.max(0, at - 32), at))) return false;
            const inner = source.slice(at + 1, end - 1);
            return /^[\t\x20-\x7e]+$/.test(inner) && /^\s*[A-Za-z_$][\w$]*\s*(?:\??\.|\(|\[)/.test(inner);
        }

        function parseDil(source) {
            const root = { name: '', attributes: new Map(), children: [] };
            const stack = [root];
            const closers = dilCodeSpanClosers(source);
            const downloads = new Set();
            let previousBindingEnd = -1;
            let evidence = false;
            let text = '';
            let at = 0;
            const top = () => stack[stack.length - 1];
            const flush = () => {
                if (text) top().children.push(text);
                text = '';
            };

            while (at < source.length) {
                const char = source[at];

                if (at === 0 || source[at - 1] === '\n') {
                    const newline = source.indexOf('\n', at);
                    const line = source.slice(at, newline < 0 ? source.length : newline);
                    const fence = /^[ \t]*(`{3,}|~{3,})/.exec(line);
                    if (fence) {
                        const end = dilFenceEnd(source, at, fence[1]);
                        text += source.slice(at, end);
                        at = end;
                        continue;
                    }
                    // `{@body …}` sets up state; the reader never sees it. A
                    // statement cut off mid-stream ends with its line.
                    const statement = DIL_STATEMENT.exec(line);
                    if (statement) {
                        const open = at + statement[0].length - '{@body'.length;
                        let end = dilScanEnd(source, open, DIL_STATEMENT_LIMIT, '}');
                        if (end < 0) {
                            const lineEnd = source.indexOf('\n', open);
                            end = lineEnd < 0 ? source.length : lineEnd;
                        }
                        evidence = true;
                        flush();
                        at = end;
                        continue;
                    }
                }

                if (char === '`') {
                    let end = at;
                    while (source[end] === '`') end++;
                    const close = closers.get(at) ?? end;
                    text += source.slice(at, close);
                    at = close;
                    continue;
                }

                if (char === '{') {
                    const next = source[at + 1] || '';
                    // `{#if …}`, `{:else}`, `{/each}`: only the keyword goes. Every
                    // branch's text stays, since which one showed is runtime state.
                    // Not evidence on its own: Svelte writes the same blocks.
                    if (/^\{(?:#(?:if|each|key|await)\s|:(?:else|then|catch)\b|\/(?:if|each|key|await)\s*\})/.test(source.slice(at, at + 12))) {
                        const end = dilScanEnd(source, at, DIL_BINDING_LIMIT, '}');
                        if (end > 0) {
                            flush();
                            at = end;
                            continue;
                        }
                    }
                    if (/[A-Za-z_$ \t]/.test(next)) {
                        const end = dilScanEnd(source, at, DIL_BINDING_LIMIT, '}');
                        if (end > 0 && isDilBinding(source, at, end, previousBindingEnd)) {
                            previousBindingEnd = end;
                            at = end;
                            continue;
                        }
                    }
                }

                if (char === '<') {
                    const closing = /^<\/([A-Za-z][\w-]*)\s*>/.exec(source.slice(at, at + 64));
                    if (closing && isDilComponent(closing[1])) {
                        // Close the nearest open element of that name; anything
                        // still open inside it closes with it. A closing tag with
                        // nothing to close is machinery too, and goes.
                        let open = stack.length - 1;
                        while (open > 0 && stack[open].name !== closing[1]) open--;
                        flush();
                        if (open > 0) stack.length = open;
                        at += closing[0].length;
                        continue;
                    }
                    const tag = /^<([A-Za-z][\w-]*)(?=\s|\/?>)/.exec(source.slice(at, at + 64));
                    if (tag && isDilComponent(tag[1])) {
                        const name = tag[1];
                        const end = dilScanEnd(source, at + tag[0].length, DIL_TAG_LIMIT, '>');
                        if (end > 0) {
                            const region = source.slice(at + tag[0].length, end - 1);
                            flush();
                            if (isDilEvidence(name, region)) evidence = true;
                            if (name === 'button' || name === 'Link') {
                                // Only literal sandbox destinations, never executable expressions.
                                for (const hit of region.matchAll(/["'](sandbox:(?:\/\/[\w.-]+)?\/mnt\/data\/[^"'\r\n]+)["']/g)) {
                                    downloads.add(hit[1]);
                                }
                            }
                            const element = { name, attributes: dilAttributes(region, name === 'CodeBlock'), children: [] };
                            top().children.push(element);
                            at = end;
                            if (/\/\s*$/.test(region) || DIL_VOID.has(name)) continue;
                            if (name === 'CodeBlock') {
                                // A code block's body is the reader's code, kept
                                // byte for byte up to its own closing tag.
                                const close = /<\/CodeBlock\s*>/g;
                                close.lastIndex = at;
                                const found = close.exec(source);
                                element.children.push({ raw: source.slice(at, found ? found.index : source.length) });
                                at = found ? found.index + found[0].length : source.length;
                                continue;
                            }
                            if (stack.length < DIL_MAX_DEPTH) stack.push(element);
                            continue;
                        }
                    }
                }

                text += char;
                at++;
            }

            flush();
            return { nodes: root.children, evidence, downloads };
        }

        // Lift the indentation layout gave a block of text, keeping each line's
        // indentation relative to the rest. The first line began after a tag, so
        // its indentation says nothing about the block's.
        function dilDedent(value) {
            const lines = String(value).split('\n');
            let indent = Infinity;
            lines.slice(1).forEach(line => {
                if (line.trim()) indent = Math.min(indent, /^[ \t]*/.exec(line)[0].length);
            });
            if (!Number.isFinite(indent) || indent === 0) return value;
            return lines.map((line, index) => (index === 0 ? line : line.slice(Math.min(indent, /^[ \t]*/.exec(line)[0].length)))).join('\n');
        }

        function dilFence(code) {
            let longest = 2;
            (code.match(/`+/g) || []).forEach(run => { longest = Math.max(longest, run.length); });
            return '`'.repeat(longest + 1);
        }

        function renderDilCode(node) {
            const raw = node.children.find(child => child && typeof child.raw === 'string')?.raw || '';
            let code = raw.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
            if (code.trim()) {
                const lines = code.split('\n');
                let indent = Infinity;
                lines.forEach(line => {
                    if (line.trim()) indent = Math.min(indent, /^[ \t]*/.exec(line)[0].length);
                });
                code = lines.map(line => line.slice(Math.min(indent, /^[ \t]*/.exec(line)[0].length))).join('\n');
            } else {
                code = String(node.attributes.get('code') ?? node.attributes.get('content') ?? '');
            }
            if (!code.trim()) return '\n\n[Code block unavailable]\n\n';
            const language = String(node.attributes.get('lang') || node.attributes.get('language') || '').trim();
            const fence = dilFence(code);
            return `\n\n${fence}${/^[\w+#.-]{1,24}$/.test(language) ? language : ''}\n${code}\n${fence}\n\n`;
        }

        function renderDilBlocks(nodes, separator) {
            return nodes.map(node => dilDedent(renderDilNode(node)).trim()).filter(Boolean).join(separator);
        }

        function renderDilNode(node) {
            if (typeof node === 'string') return node;
            if (typeof node.raw === 'string') return node.raw;
            const { name, attributes } = node;
            const inline = () => node.children.map(renderDilNode).join('').replace(/\s+/g, ' ').trim();
            const literal = () => ['label', 'title', 'text', 'name', 'alt'].map(key => attributes.get(key))
                .find(value => typeof value === 'string' && value.trim())?.trim() || '';

            if (name === 'icon') return '';
            if (name === 'slider') {
                const label = literal();
                return label ? `\n\n${label}\n\n` : '';
            }
            if (name === 'divider' || name === 'separator') return '\n\n---\n\n';
            if (name === 'CodeBlock') return renderDilCode(node);

            if (name === 'Cite') {
                // Handed to the citation machinery that already ships: a marker
                // with a matching content_reference becomes its source link, any
                // other is stripped.
                const reference = String(attributes.get('ref') || '').trim();
                return /^[\w-]{1,200}$/.test(reference) ? `\uE200cite\uE202${reference}\uE201` : '';
            }

            if (name === 'Link') {
                const href = String(attributes.get('url') || attributes.get('href') || '').trim();
                const label = literal() || inline() || href;
                if (!label) return '';
                return /^https?:\/\//i.test(href) && !isUnsafeHref(href)
                    ? `[${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(href)})`
                    : label;
            }

            if (name === 'Image' || name === 'AsyncImage') {
                const label = String(attributes.get('alt') || attributes.get('query') || attributes.get('title') || '').trim();
                return label ? `[Image: ${label}]` : '';
            }

            if (name === 'button') {
                const label = inline() || literal();
                return label ? `\n\n**${label}**\n\n` : '';
            }

            if (name === 'title') {
                const label = inline() || literal();
                return label ? `\n\n**${label}**\n\n` : '';
            }

            if (DIL_OPTIONS.has(name)) {
                const label = inline() || literal();
                return label ? `\n\n- ${label}\n\n` : '';
            }

            if (DIL_GROUPS.has(name)) {
                // Options are one list, offered in order.
                const lines = node.children.map(child => dilDedent(renderDilNode(child)).trim()).filter(Boolean);
                return lines.length ? `\n\n${lines.join('\n')}\n\n` : '';
            }

            if (name === 'row') {
                // A row reads as one line, unless what it holds has lines of its
                // own — code, a list — that joining would destroy.
                const parts = node.children.map(child => dilDedent(renderDilNode(child)).trim()).filter(Boolean);
                const line = parts.some(part => part.includes('\n')) ? parts.join('\n\n') : parts.join(' ');
                return line ? `\n\n${line}\n\n` : '';
            }

            if (name === 'text') return node.children.map(renderDilNode).join('');

            // A layout, or a component this release does not know: what it held,
            // in order, or failing that the label it carried.
            const blocks = renderDilBlocks(node.children, '\n\n');
            if (blocks) return `\n\n${blocks}\n\n`;
            const label = literal();
            return label ? `\n\n${label}\n\n` : '';
        }

        // Blank lines left by removed statements and block breaks collapse to one,
        // outside fenced code only: a blank line inside code is the code's own.
        function tidyDilMarkdown(value) {
            const lines = value.split('\n');
            const kept = [];
            let fence = null;
            lines.forEach(line => {
                const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line);
                if (fence) {
                    kept.push(line);
                    if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.trim().slice(marker[1].length).trim()) fence = null;
                    return;
                }
                if (marker) fence = marker[1];
                if (!line.trim()) {
                    if (kept.length && kept[kept.length - 1] === '') return;
                    kept.push('');
                    return;
                }
                // Two trailing spaces are a hard line break; keep those.
                kept.push(/\S {2,}$/.test(line) ? line : line.replace(/[ \t]+$/, ''));
            });
            return kept.join('\n').trim();
        }

        // Cheap first look: could this part hold interface source at all? Code is
        // not excluded here; parseDil, which skips it, has the final word.
        function mayHoldDilSource(source) {
            if (/(?:^|\n)[ \t]*\{@body\b/.test(source)) return true;
            const tags = /<([A-Za-z][\w-]*)/g;
            let match;
            while ((match = tags.exec(source)) !== null) {
                if (isDilEvidenceName(match[1])) return true;
            }
            return false;
        }

        // The entry point: a payload part in, readable Markdown out. A part with no
        // interface source outside code — every ordinary reply — is returned
        // exactly as it arrived.
        function renderDilSource(value) {
            const source = String(value ?? '');
            if (!mayHoldDilSource(source)) return source;
            const parsed = parseDil(source);
            if (!parsed.evidence) return source;
            return tidyDilMarkdown(parsed.nodes.map(renderDilNode).join(''));
        }

        function activePayloadMessages(payload) {
            const mapping = payload?.mapping;
            if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return [];
            const entries = [];
            const visited = new Set();
            let nodeId = payload.current_node;
            if (typeof nodeId !== 'string' || !nodeId) return [];
            while (nodeId != null) {
                if (typeof nodeId !== 'string' || !Object.prototype.hasOwnProperty.call(mapping, nodeId) || visited.has(nodeId)) return [];
                const node = mapping[nodeId];
                if (!node || typeof node !== 'object' || Array.isArray(node) || !Object.prototype.hasOwnProperty.call(node, 'parent')) return [];
                if (node.parent !== null && (typeof node.parent !== 'string' || !node.parent)) return [];
                if (node.message != null && (typeof node.message !== 'object' || Array.isArray(node.message))) return [];
                visited.add(nodeId);
                entries.push({ nodeId, node, message: node.message });
                nodeId = node.parent;
            }
            return entries.reverse().filter(entry => entry.message);
        }

        // ChatGPT keeps a reply that was stopped, failed or abandoned in its
        // record for good — as in_progress, or finished_partial_completion — and
        // only finished_successfully means a reply ran to its end.
        const STREAMING_STATUS = /^(?:in_progress|pending|waiting)$/;

        function payloadStatus(entry) {
            return String(payloadRenderableMessage(entry?.message)?.status || '');
        }

        function isInterruptedPayloadMessage(entry) {
            const status = payloadStatus(entry);
            return Boolean(status) && status !== 'finished_successfully' && entry?.message?.author?.role !== 'user';
        }

        // Only the end of a conversation can still be being written. An
        // interrupted reply earlier on is part of the record, not a gap in the
        // export — a real 93-message export was flagged incomplete for a reply
        // stopped two hours before its last turn. The final turn is judged by its
        // answer: a stale tool call beside a finished answer is not streaming.
        function hasUnfinishedPayloadMessages(entries) {
            let lastUser = -1;
            entries.forEach((entry, index) => {
                if (payloadMessageRole(entry.message) === 'user' && isMainPayloadMessage(entry, true)) lastUser = index;
            });
            const tail = entries.slice(lastUser + 1);
            const answers = mainPayloadMessages(tail, true);
            const streaming = entry => STREAMING_STATUS.test(payloadStatus(entry));
            return answers.length > 0 ? streaming(answers[answers.length - 1]) : tail.some(streaming);
        }

        const INTERRUPTED_NOTE = 'This response was not finished in ChatGPT; it ends here.';
        const UNSAVED_REPLY_NOTE = 'No reply: this response was interrupted in ChatGPT before any text was saved.';

        // Replies ChatGPT never finished, found between two prompts. One with no
        // saved text rendered nothing, so the export read as two prompts in a
        // row; each is keyed by the prompt it answered.
        function interruptedWithoutReply(entries, mainEntries) {
            const main = new Set(mainEntries);
            const found = new Map();
            let prompt = null;
            let answered = false;
            let interrupted = null;
            entries.forEach(entry => {
                if (main.has(entry) && payloadMessageRole(entry.message, true) === 'user') {
                    if (prompt && !answered && interrupted) found.set(prompt, interrupted);
                    prompt = entry;
                    answered = false;
                    interrupted = null;
                } else if (main.has(entry)) {
                    answered = true;
                } else if (prompt && !interrupted && isInterruptedPayloadMessage(entry)) {
                    interrupted = entry;
                }
            });
            return found;
        }

        // A reply cut off inside a code block leaves its fence open, and every
        // later message in the export would render as code. Close it where the
        // reply ends, as ChatGPT's own renderer does.
        function closeOpenFence(markdown) {
            let open = null;
            String(markdown).split('\n').forEach(line => {
                const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
                if (!fence) return;
                if (!open) {
                    // A backtick fence's info string cannot contain a backtick.
                    if (fence[1][0] !== '`' || !fence[2].includes('`')) open = fence[1];
                } else if (fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) {
                    open = null;
                }
            });
            return open ? `${markdown}\n${open}` : markdown;
        }

        // Regenerating an answer, or editing a prompt, leaves the previous version
        // in the mapping as a sibling branch. activePayloadMessages walks only the
        // branch currently on screen, so those older versions are invisible to the
        // export — they are part of the conversation's history but not its current
        // reading. Off by default because including them silently would change
        // every existing user's file; `includeVariants: true` opts in.
        function payloadVariantMessages(payload, activeEntries) {
            const mapping = payload?.mapping;
            if (!mapping || typeof mapping !== 'object') return [];

            const onActiveChain = new Set(activeEntries.map(entry => entry.nodeId));
            const variants = [];

            activeEntries.forEach(entry => {
                const parentId = entry.node?.parent;
                const children = parentId && Object.prototype.hasOwnProperty.call(mapping, parentId) ? mapping[parentId]?.children : null;
                const siblings = Array.isArray(children) ? children : [];
                siblings.forEach(siblingId => {
                    if (onActiveChain.has(siblingId)) return;
                    // Each discarded branch can itself be several turns deep.
                    const stack = [siblingId];
                    const seen = new Set();
                    while (stack.length > 0) {
                        const nodeId = stack.pop();
                        if (seen.has(nodeId) || onActiveChain.has(nodeId)) continue;
                        seen.add(nodeId);
                        const node = Object.prototype.hasOwnProperty.call(mapping, nodeId) ? mapping[nodeId] : null;
                        if (!node) continue;
                        if (node.message) {
                            variants.push({ nodeId, node, message: node.message, supersededBy: entry });
                        }
                        if (Array.isArray(node.children)) node.children.forEach(child => stack.push(child));
                    }
                });
            });

            return variants.filter(entry => isMainPayloadMessage(entry));
        }

        // Every payload pass asks each message for its report several times, and a
        // report can be a large JSON string; parse it once per message object.
        const embeddedReports = new WeakMap();

        function payloadEmbeddedReport(message) {
            if (!message || typeof message !== 'object') return null;
            if (!embeddedReports.has(message)) embeddedReports.set(message, readEmbeddedReport(message));
            return embeddedReports.get(message);
        }

        function readEmbeddedReport(message) {
            const metadata = message?.metadata;
            if (!metadata || typeof metadata !== 'object') return null;

            const objectValue = value => {
                if (value && typeof value === 'object') return value;
                if (typeof value !== 'string' || !value.trim()) return null;
                try {
                    const parsed = JSON.parse(value);
                    return parsed && typeof parsed === 'object' ? parsed : null;
                } catch (error) {
                    return null;
                }
            };

            // App-backed tool results are persisted under chatgpt_sdk. In current
            // Deep Research conversations widget_state is a JSON string, even though
            // the Apps SDK presents its parsed value to the iframe as widgetState.
            const sdk = objectValue(metadata.chatgpt_sdk);
            const widgetState = objectValue(sdk?.widget_state ?? sdk?.widgetState);
            const sdkToolMetadata = objectValue(
                sdk?.tool_response_metadata ?? sdk?.toolResponseMetadata);

            // The current Deep Research app receives this object as its
            // toolResponseMetadata and renders report_message inside a
            // cross-origin internal://deep-research iframe.
            const states = [
                widgetState,
                objectValue(widgetState?.venus_widget_state),
                sdkToolMetadata,
                objectValue(sdkToolMetadata?.venus_widget_state),
                metadata.venus_widget_state,
                metadata.tool_response_metadata?.venus_widget_state,
                metadata.toolResponseMetadata?.venus_widget_state
            ];
            for (const state of states) {
                const report = state?.report_message;
                if (report && typeof report === 'object') return report;
            }
            return null;
        }

        const renderableMessages = new WeakMap();

        function payloadRenderableMessage(message) {
            const report = payloadEmbeddedReport(message);
            if (!report) return payloadInterfaceMessage(message);
            if (renderableMessages.has(message)) return renderableMessages.get(message);
            const reportContent = report.content || (typeof report.text === 'string'
                ? { content_type: 'text', parts: [report.text] }
                : message.content);
            const rendered = {
                ...message,
                ...report,
                content: reportContent,
                author: { ...report.author, role: 'assistant' },
                create_time: report.create_time ?? message.create_time,
                metadata: { ...message.metadata, ...report.metadata }
            };
            // The rendered message still carries the SDK metadata it came from;
            // asking it for its report must not parse that metadata again.
            embeddedReports.set(rendered, report);
            renderableMessages.set(message, rendered);
            return rendered;
        }

        function isDirectDeepResearchResult(message) {
            const author = String(message?.author?.name || '').toLowerCase();
            const metadata = message?.metadata;
            const markedResearch = /deep[_-]?research|research_kickoff/.test(author) ||
                String(metadata?.async_task_type || '').toLowerCase() === 'research' ||
                Boolean(metadata?.deep_research_version);
            if (!markedResearch) return false;

            const contentType = String(message?.content?.content_type || '').toLowerCase();
            const text = payloadContentText(message?.content);
            // Some connector runs persist the report directly in the tool message
            // without widget_state or an async-result flag. A substantial Markdown
            // document is distinguishable from the short JSON/session kickoff result.
            return ['text', 'multimodal_text'].includes(contentType) &&
                text.length > 1000 && /^\s*#{1,3}\s+\S/m.test(text);
        }

        function isAsyncPayloadResult(message) {
            return message?.metadata?.is_async_task_result_message === true ||
                Boolean(payloadEmbeddedReport(message)) ||
                isDirectDeepResearchResult(message);
        }

        // A tool reply the reader sees is one that carries an image: a generated
        // picture, or a chart from code execution. ChatGPT stores both as `tool`
        // records, which is why image-only answers vanished from exports that read
        // the stored conversation. They carry no text (verified live 2026-09-27);
        // a tool record with images *and* text is the tool talking to the model —
        // files handed over with "Make sure to include in your response to cite
        // this file…" — and everything else a tool returns is plumbing too.
        function isToolMediaMessage(message) {
            return message?.author?.role === 'tool' && !payloadContentText(message.content) &&
                payloadAttachmentDescriptors(message).some(descriptor => descriptor.kind === 'image');
        }

        // `media` selects what an export rendered from the stored conversation
        // shows: tool images become assistant content, and an assistant record
        // with nothing in it (the empty reply stored after an image) is not an
        // answer. Page sweeps capture images from the page and match its turns by
        // id, so they keep the narrower selection.
        function isMainPayloadMessage(entry, media = false) {
            const message = entry?.message;
            const asyncResult = isAsyncPayloadResult(message);
            // Addressed to a tool — code, a search, an image prompt — and never
            // shown to the reader, even when its text is a redaction notice
            // ("This code was redacted.").
            if (!asyncResult && message?.recipient && message.recipient !== 'all') return false;
            const toolMedia = media && isToolMediaMessage(message);
            const rendered = payloadRenderableMessage(message);
            const role = asyncResult || toolMedia ? 'assistant' : rendered?.author?.role;
            if (role !== 'user' && role !== 'assistant') return false;
            // Deep Research now renders its completed report through a sandboxed
            // app iframe. The backing result can therefore be a visually-hidden
            // tool message even though the iframe is a visible assistant turn. The
            // private conversation record marks that message explicitly; keeping
            // it is the only page-context route to the cross-origin report text.
            if (message.metadata?.is_visually_hidden_from_conversation && !asyncResult) return false;
            if (asyncResult || toolMedia) return true;

            const contentType = String(rendered?.content?.content_type || '').toLowerCase();
            if (['thoughts', 'reasoning_recap', 'code', 'execution_output', 'tool_result'].includes(contentType)) return false;
            return !media || role === 'user' ||
                Boolean(payloadContentText(rendered?.content)) || payloadAttachmentDescriptors(rendered).length > 0;
        }

        // A record that shows nothing in any export — the empty reply stored
        // after a generated image, a reply interrupted before any text was saved —
        // is not a message the export can be missing.
        function isRenderablePayloadEntry(entry) {
            const message = payloadRenderableMessage(entry.message);
            return isAsyncPayloadResult(entry.message) || Boolean(payloadContentText(message?.content)) ||
                payloadAttachmentDescriptors(message).length > 0;
        }

        // Images a page capture embedded. A linked image is not counted: ChatGPT
        // serves uploads from signed URLs that expire, so the stored copy is still
        // the only one that lasts.
        function embeddedPageImageCount(content, format) {
            const pattern = format === 'markdown' ? /!\[[^\]]*\]\(data:image\//g : /<img class="exported-media" src="data:image\//g;
            return (String(content || '').match(pattern) || []).length;
        }

        function payloadMessageRole(message, media = false) {
            return isAsyncPayloadResult(message) || (media && isToolMediaMessage(message))
                ? 'assistant'
                : message?.author?.role;
        }

        // Reasoning models can store progress updates as ordinary assistant/text
        // messages in the payload even though the UI renders them inside one
        // "Worked for…" disclosure. Content type alone cannot distinguish those
        // updates from the final answer. At the conversation level the distinction
        // is structural: one user turn may have many assistant records, but only
        // the last eligible assistant record before the next user turn is the
        // visible response.
        function mainPayloadMessages(entries, media = false, mounted = null) {
            const eligible = entries.filter(entry => isMainPayloadMessage(entry, media) ||
                (mounted?.has(String(entry.message?.id || entry.nodeId)) && isMainPayloadMessage(entry)));
            return eligible.filter((entry, index) => {
                // A completed report or an image is content, not a progress
                // update, even when the assistant follows it with more text.
                if (isAsyncPayloadResult(entry.message) || (media && isToolMediaMessage(entry.message))) return true;
                if (payloadMessageRole(entry.message, media) !== 'assistant') return true;
                return payloadMessageRole(eligible[index + 1]?.message, media) !== 'assistant';
            });
        }

        // What a page sweep can match by id: the main messages, plus each visible
        // generated image, which the signed-in page renders as a unit of its own
        // listing the tool record's id (verified live 2026-09-27). The reply
        // selection is unchanged, so a caption the page shows is never folded
        // into its image as progress.
        function pagePayloadMessages(entries) {
            const main = new Set(mainPayloadMessages(entries));
            return entries.filter(entry => main.has(entry) ||
                (isToolMediaMessage(entry.message) && isMainPayloadMessage(entry, true)));
        }

        function payloadMessageMatches(conversation, entries) {
            const mainEntries = pagePayloadMessages(entries);
            const byId = new Map(mainEntries.map(entry => [String(entry.message.id || entry.nodeId), entry]));
            const used = new Set();
            const matches = new Map();
            // Every record a unit lists is on the page, though the unit is one
            // message: a gallery lists each of its generated images (verified live
            // 2026-09-27), and recovering the others added them a second time.
            const represented = new Set();
            const positionalFallbackIsSafe = mainEntries.length === conversation.messages.length;

            conversation.messages.forEach(message => {
                const listed = providerIds(message.providerMessageId).map(id => byId.get(id)).filter(Boolean);
                listed.forEach(candidate => represented.add(candidate));
                let entry = listed.find(candidate => !used.has(candidate)) || null;

                if (!entry && positionalFallbackIsSafe) {
                    entry = mainEntries.find(candidate => {
                        if (used.has(candidate)) return false;
                        const role = payloadMessageRole(candidate.message, true);
                        return role === message.senderType;
                    }) || null;
                }

                if (!entry) return;
                used.add(entry);
                represented.add(entry);
                matches.set(message, entry);
            });

            return { matches, represented };
        }

        function payloadReasoningRecaps(entries, media = false) {
            const recaps = new Map();
            const mainEntries = new Set(mainPayloadMessages(entries, media));
            let pending = [];

            const appendPending = value => {
                const text = stripPayloadMarkers(value).trim();
                if (text && !pending.includes(text)) pending.push(text);
            };

            entries.forEach(entry => {
                const message = entry.message;
                const role = payloadMessageRole(message, media);
                const contentType = String(message?.content?.content_type || '').toLowerCase();

                if (role === 'assistant' && contentType === 'reasoning_recap') {
                    appendPending(payloadContentText(message.content));
                    return;
                }

                if (role === 'user') {
                    pending = [];
                    return;
                }

                // ChatGPT stores the updates shown in its "Worked for…"
                // disclosure as ordinary assistant/text records immediately before
                // the visible answer. They are not separate conversation turns,
                // but dropping them loses content the reader can inspect in the UI.
                if (role === 'assistant' && isMainPayloadMessage(entry, media) && !mainEntries.has(entry)) {
                    appendPending(payloadContentText(message.content));
                    return;
                }

                if (role === 'assistant' && mainEntries.has(entry) && pending.length > 0) {
                    recaps.set(String(message.id || entry.nodeId), pending.join('\n\n'));
                    pending = [];
                }
            });

            return recaps;
        }

        function payloadAttachmentDescriptors(message) {
            const descriptors = new Map();
            const add = descriptor => {
                if (!descriptor) return;
                const key = descriptor.sandboxPath || descriptor.fileId || descriptor.name;
                if (!key) return;
                const existing = descriptors.get(key);
                if (existing) {
                    Object.entries(descriptor).forEach(([field, value]) => {
                        if (!existing[field] && value) existing[field] = value;
                    });
                    return;
                }
                descriptors.set(key, descriptor);
            };

            (Array.isArray(message?.metadata?.attachments) ? message.metadata.attachments : []).forEach(attachment => {
                const fileId = attachment?.id || attachment?.file_id || attachment?.library_file_id || '';
                const mimeType = String(attachment?.mime_type || attachment?.content_type || '');
                add({
                    kind: /^image\//i.test(mimeType) ? 'image' : 'file',
                    fileId: String(fileId || ''),
                    name: String(attachment?.name || attachment?.filename || attachment?.file_name || fileId || ''),
                    ...(attachment?.library_file_id ? { libraryFileId: String(attachment.library_file_id) } : {}),
                    mimeType
                });
            });

            // Pointers name a file as file-service://file-… or, for newer uploads
            // and every generated image, sediment://file_…. Read the id after the
            // scheme: searching the whole pointer took "file-service" for an id
            // (a bogus second "[Image: file-service]") and found nothing in the
            // underscore form, so generated images had no id to download by.
            const pointerFileId = pointer => String(pointer || '')
                .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').match(/^file[-_][a-z0-9_-]+/i)?.[0] || '';
            const generatedName = message?.author?.role === 'tool' ? 'Generated image' : '';

            (Array.isArray(message?.content?.parts) ? message.content.parts : []).forEach(part => {
                if (!part || typeof part !== 'object') return;
                const fileId = String(part.file_id || pointerFileId(part.asset_pointer));
                const mimeType = String(part.mime_type || part.content_type || part.metadata?.mime_type || '');
                const isImage = /^image\//i.test(mimeType) || /image/i.test(String(part.content_type || ''));
                add({
                    kind: isImage ? 'image' : 'file',
                    fileId,
                    name: String(part.name || part.filename || part.metadata?.name || (isImage && generatedName) || fileId || ''),
                    mimeType: /^image\//i.test(mimeType) ? mimeType : (isImage ? 'image/png' : mimeType)
                });
            });

            // A chart from code execution travels in the tool record's metadata.
            const outputs = message?.metadata?.aggregate_result?.messages;
            (Array.isArray(outputs) ? outputs : []).forEach(output => {
                const fileId = output?.message_type === 'image' ? pointerFileId(output.image_url) : '';
                if (fileId) add({ kind: 'image', fileId, name: 'Code output', mimeType: 'image/png' });
            });

            const sandboxPattern = /sandbox:(\/mnt\/data\/[^\s)\]"'<>]+)/g;
            for (const match of payloadContentText(message?.content).matchAll(sandboxPattern)) {
                // Sentence punctuation after a link is not part of the path. Trim
                // it by scanning back: /[.,;:!?*`]+$/ retried from every position
                // of a long punctuation run and took quadratic time (CodeQL
                // js/polynomial-redos).
                let end = match[1].length;
                while (end > 0 && '.,;:!?*`'.includes(match[1][end - 1])) end--;
                const sandboxPath = match[1].slice(0, end);
                const name = sandboxPath.split('/').filter(Boolean).pop() || 'Generated file';
                add({ kind: 'sandbox', sandboxPath, name });
            }

            return Array.from(descriptors.values());
        }

        async function fetchWithTimeout(doc, input, init = {}, timeout = METADATA_FETCH_TIMEOUT, consume = readJsonBody) {
            const win = getWindow(doc);
            const fetcher = win?.fetch?.bind(win);
            if (typeof fetcher !== 'function' || !Number.isFinite(timeout) || timeout <= 0) return null;

            const AbortControllerCtor = win?.AbortController || globalThis.AbortController;
            const controller = typeof AbortControllerCtor === 'function' ? new AbortControllerCtor() : null;
            const setTimer = win?.setTimeout?.bind(win) || setTimeout;
            const clearTimer = win?.clearTimeout?.bind(win) || clearTimeout;
            let timer;
            let expired = false;
            const deadline = new Promise(resolve => {
                timer = setTimer(() => {
                    expired = true;
                    controller?.abort();
                    resolve(null);
                }, timeout);
            });

            try {
                // Race the entire operation, including the body. Abort alone is
                // insufficient for a stalled/non-compliant fetch implementation.
                return await Promise.race([deadline, (async () => {
                    const response = await fetcher(input, {
                        credentials: 'include',
                        cache: 'no-store',
                        redirect: 'error',
                        referrerPolicy: 'no-referrer',
                        ...init,
                        ...(controller ? { signal: controller.signal } : {})
                    });
                    if (expired) {
                        response.body?.cancel?.().catch(() => {});
                        return null;
                    }
                    const body = await consume(response);
                    return { ok: response.ok, status: response.status, headers: response.headers, body };
                })()]);
            } catch (error) {
                return null;
            } finally {
                clearTimer(timer);
            }
        }

        function metadataRequestTimeout(doc, options) {
            const configured = options.metadataFetchTimeout ?? METADATA_FETCH_TIMEOUT;
            if (!options.metadataDeadline) return configured;
            return Math.max(0, Math.min(configured, options.metadataDeadline - now(getWindow(doc))));
        }

        // An image download moves bytes, not a small JSON answer, so it gets a
        // longer per-request timeout than metadata unless one was set explicitly.
        function attachmentRequestTimeout(doc, options) {
            return metadataRequestTimeout(doc, {
                ...options,
                metadataFetchTimeout: options.attachmentFetchTimeout ?? options.metadataFetchTimeout ?? ATTACHMENT_FETCH_TIMEOUT
            });
        }

        // Explicit budgets win; otherwise attachments get the metadata budget plus
        // a share per image, capped.
        function attachmentDeadline(doc, options, images, outerDeadline = Infinity) {
            const budget = options.attachmentMaxDuration ?? options.metadataMaxDuration ??
                Math.min(ATTACHMENT_MAX_DURATION, METADATA_MAX_DURATION + images * ATTACHMENT_TIME_PER_IMAGE);
            return Math.min(outerDeadline, now(getWindow(doc)) + budget);
        }

        async function readJsonBody(response) {
            if (!response) return null;
            try {
                return await response.json();
            } catch (error) {
                return null;
            }
        }

        // Cookies alone are not enough for chatgpt.com's private API: a cookie-only
        // read of a conversation the reader owns comes back as 404
        // "conversation_inaccessible" — the same status a deleted conversation
        // returns. Waiting for a 401 that never arrives meant the bearer-token
        // retry never fired, so every export silently lost its metadata and left a
        // red 404 in the console. The token is fetched up front instead, once per
        // export, and reused for every private-API call in the pass.
        function createChatGptAuth(options = {}) {
            return {
                token: typeof options.accessToken === 'string' ? options.accessToken : '',
                accountId: typeof options.accountId === 'string' ? options.accountId : '',
                sessionRead: false,
                signedOut: false,
                accountIds: null
            };
        }

        function chatGptAuthHeaders(auth) {
            const headers = {};
            if (auth?.token) headers.Authorization = `Bearer ${auth.token}`;
            // A workspace member acts as an account, not as themselves. Without
            // this the backend scopes the lookup to their personal account and
            // reports the workspace's own conversation as missing.
            if (auth?.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
            return headers;
        }

        async function readChatGptToken(doc, options, refresh = false) {
            const auth = options.chatGptAuth;
            if (!auth) return '';
            if (!refresh && (auth.token || auth.sessionRead)) return auth.token;

            const timeout = metadataRequestTimeout(doc, options);
            if (timeout <= 0) return auth.token;

            auth.sessionRead = true;
            const response = await fetchWithTimeout(doc, CHATGPT_SESSION_ENDPOINT, {}, timeout);
            // An unreachable session endpoint means "unknown", not "signed out" —
            // a cookie-only attempt is still worth making in that case.
            if (!response?.ok) return auth.token;

            const session = response.body;
            const token = typeof session?.accessToken === 'string' ? session.accessToken : '';
            auth.signedOut = !token;
            if (token) auth.token = token;
            return auth.token;
        }

        async function readChatGptAccountIds(doc, options) {
            const auth = options.chatGptAuth;
            if (!auth) return [];
            if (auth.accountIds) return auth.accountIds;
            auth.accountIds = [];

            const timeout = metadataRequestTimeout(doc, options);
            if (timeout <= 0) return auth.accountIds;

            const response = await fetchWithTimeout(doc, CHATGPT_ACCOUNTS_ENDPOINT, {
                headers: chatGptAuthHeaders({ token: auth.token })
            }, timeout);
            if (!response?.ok) return auth.accountIds;

            const payload = response.body;
            const accounts = payload?.accounts && typeof payload.accounts === 'object' ? payload.accounts : {};
            const ids = new Set();
            Object.values(accounts).forEach(entry => {
                const accountId = entry?.account?.account_id;
                if (typeof accountId === 'string' && accountId) ids.add(accountId);
            });
            auth.accountIds = Array.from(ids);
            return auth.accountIds;
        }

        function isChatGptAuthFailure(response, body) {
            if (!response) return false;
            if (response.status === 401 || response.status === 403) return true;
            if (response.status !== 404) return false;

            const detail = body?.detail;
            const code = String(detail?.code || body?.error_code || '').toLowerCase();
            if (CHATGPT_AUTH_ERROR_CODES.has(code)) return true;

            const message = String(typeof detail === 'string' ? detail : detail?.message || body?.message || '');
            return /log ?in|sign ?in|unauthori[sz]ed|not authenticated/i.test(message);
        }

        async function attemptChatGptJson(doc, options, endpoint) {
            const timeout = metadataRequestTimeout(doc, endpoint.startsWith('/backend-api/conversation/')
                ? { ...options, metadataFetchTimeout: options.conversationFetchTimeout ?? options.metadataFetchTimeout ?? CONVERSATION_FETCH_TIMEOUT }
                : options);
            if (timeout <= 0) return { reason: 'timeout' };

            const response = await fetchWithTimeout(doc, endpoint, {
                headers: chatGptAuthHeaders(options.chatGptAuth)
            }, timeout);
            if (!response) return { reason: 'network' };

            const body = response.body;
            if (response.ok) return { reason: 'ok', body };
            if (isChatGptAuthFailure(response, body)) return { reason: 'auth' };
            return { reason: `status:${response.status}` };
        }

        // Escalates only as far as it has to: the token already in hand, then a
        // fresh one in case the session rolled over mid-export, then each workspace
        // the reader belongs to. `attempt` makes one request and classifies it.
        async function fetchChatGptWith(doc, options, endpoint, attempt) {
            // Callers reaching this without a pass-scoped auth state get one rather
            // than a TypeError; the state is what makes a single token serve every
            // request in the export.
            const auth = options.chatGptAuth || (options.chatGptAuth = createChatGptAuth(options));
            await readChatGptToken(doc, options);
            // No session means the request can only 404. Skipping it keeps a
            // confusing error out of the reader's console.
            if (auth.signedOut && !auth.token) return { reason: 'signed-out' };

            let result = await attempt(doc, options, endpoint);
            if (result.reason !== 'auth') return result;

            const stale = auth.token;
            const refreshed = await readChatGptToken(doc, options, true);
            if (refreshed && refreshed !== stale) {
                result = await attempt(doc, options, endpoint);
                if (result.reason !== 'auth') return result;
            }

            for (const accountId of await readChatGptAccountIds(doc, options)) {
                if (accountId === auth.accountId) continue;
                auth.accountId = accountId;
                result = await attempt(doc, options, endpoint);
                if (result.reason !== 'auth') return result;
            }

            // Leaving the last losing account id in place would misdirect every
            // later request in this pass.
            auth.accountId = '';
            return result;
        }

        function fetchChatGptJson(doc, options, endpoint) {
            return fetchChatGptWith(doc, options, endpoint, attemptChatGptJson);
        }

        async function attemptChatGptText(doc, options, endpoint) {
            const timeout = metadataRequestTimeout(doc, options);
            if (timeout <= 0) return { reason: 'timeout' };

            const response = await fetchWithTimeout(doc, endpoint, {
                headers: {
                    ...chatGptAuthHeaders(options.chatGptAuth),
                    Accept: 'text/event-stream'
                }
            }, timeout, response => response.ok ? response.text() : readJsonBody(response));
            if (!response) return { reason: 'network' };
            if (response.ok) return { reason: 'ok', body: response.body };

            const body = response.body;
            if (isChatGptAuthFailure(response, body)) return { reason: 'auth' };
            return { reason: `status:${response.status}` };
        }

        function fetchChatGptText(doc, options, endpoint) {
            return fetchChatGptWith(doc, options, endpoint, attemptChatGptText);
        }

        function deepResearchTaskId(message) {
            const metadata = message?.metadata;
            const taskId = metadata?.async_task_id ?? metadata?.asyncTaskId;
            if (typeof taskId !== 'string' || !taskId) return '';
            const taskType = String(metadata?.async_task_type || '').toLowerCase();
            return /^deepresch_/i.test(taskId) || taskType === 'research' || metadata?.deep_research_version
                ? taskId
                : '';
        }

        function deepResearchFinalMessage(stream) {
            let finalMessage = null;
            String(stream || '').split(/\r?\n/).forEach(line => {
                const match = line.match(/^data:\s*(.+)$/);
                if (!match || match[1] === '[DONE]') return;
                try {
                    const event = JSON.parse(match[1]);
                    const candidate = event?.final_message ?? event?.finalMessage;
                    if (candidate) finalMessage = candidate;
                } catch (error) {
                    // A malformed progress event does not invalidate a later final
                    // message in the same stream.
                }
            });
            return finalMessage;
        }

        function normalizeDeepResearchFinalMessage(value, taskMessage, taskId) {
            let report = value?.message && typeof value.message === 'object' ? value.message : value;
            if (typeof report === 'string') {
                report = { content: { content_type: 'text', parts: [report] } };
            }
            if (!report || typeof report !== 'object') return null;

            const content = report.content || (typeof report.text === 'string'
                ? { content_type: 'text', parts: [report.text] }
                : null);
            if (!payloadContentText(content)) return null;

            return {
                ...report,
                id: report.id || `${taskMessage?.id || taskId}:deep-research-result`,
                author: { ...report.author, role: 'assistant' },
                content,
                create_time: report.create_time ?? taskMessage?.create_time,
                metadata: {
                    ...taskMessage?.metadata,
                    ...report.metadata,
                    async_task_id: taskId,
                    is_async_task_result_message: true,
                    is_visually_hidden_from_conversation: false
                }
            };
        }

        async function hydrateDeepResearchEntries(entries, doc, options) {
            const conversationId = chatGptConversationId(doc);
            if (!conversationId || !Array.isArray(entries) || entries.length === 0) return entries;

            const additions = new Map();
            const attemptedTasks = new Set();
            let unresolvedReports = 0;
            for (let index = 0; index < entries.length; index++) {
                const entry = entries[index];
                const taskId = deepResearchTaskId(entry.message);
                if (!taskId || isAsyncPayloadResult(entry.message) || attemptedTasks.has(taskId)) continue;
                attemptedTasks.add(taskId);

                const alreadyPresent = entries.some(candidate =>
                    candidate !== entry &&
                    isAsyncPayloadResult(candidate.message) &&
                    deepResearchTaskId(candidate.message) === taskId);
                if (alreadyPresent) continue;

                const endpoint = `/backend-api/tasks/${encodeURIComponent(taskId)}/stream?` +
                    `parent_conversation_id=${encodeURIComponent(conversationId)}` +
                    `&message_id=${encodeURIComponent(entry.message?.id || entry.nodeId)}`;
                const result = await fetchChatGptText(doc, options, endpoint);
                if (result.reason !== 'ok') {
                    unresolvedReports++;
                    console.warn(`[Chat Exporter] A Deep Research report could not be read (${result.reason}).`);
                    continue;
                }

                const message = normalizeDeepResearchFinalMessage(
                    deepResearchFinalMessage(result.body), entry.message, taskId);
                if (!message) {
                    unresolvedReports++;
                    console.warn('[Chat Exporter] A Deep Research task returned no completed report.');
                    continue;
                }

                let insertion = entries.findIndex((candidate, candidateIndex) =>
                    candidateIndex > index && candidate.message?.author?.role === 'user');
                if (insertion < 0) insertion = entries.length;
                const synthetic = {
                    nodeId: message.id,
                    node: { message, parent: entry.nodeId, children: [] },
                    message
                };
                const at = additions.get(insertion) || [];
                at.push(synthetic);
                additions.set(insertion, at);
                console.log('[Chat Exporter] Recovered a Deep Research report from its completed task record.');
            }

            const hydrated = [];
            for (let index = 0; index <= entries.length; index++) {
                hydrated.push(...(additions.get(index) || []));
                if (index < entries.length) hydrated.push(entries[index]);
            }

            // The frame is titled internal://deep-research today; its source names
            // the app too, so either one is enough to know a report is on screen.
            const hasDeepResearchFrame = queryAll(doc,
                'iframe[title*="deep-research"], iframe[src*="deep-research"]').length > 0;
            if (hasDeepResearchFrame && !hydrated.some(entry => isAsyncPayloadResult(entry.message))) {
                const carriers = hydrated.map(entry => {
                    const message = entry.message;
                    const metadata = message?.metadata;
                    const sdk = metadata?.chatgpt_sdk;
                    return {
                        role: message?.author?.role || '',
                        author: message?.author?.name || '',
                        contentType: message?.content?.content_type || '',
                        metadataKeys: metadata && typeof metadata === 'object' ? Object.keys(metadata) : [],
                        sdkKeys: sdk && typeof sdk === 'object' ? Object.keys(sdk) : []
                    };
                }).filter(candidate =>
                    candidate.role === 'tool' || candidate.author || candidate.sdkKeys.length > 0);
                unresolvedReports = Math.max(1, unresolvedReports);
                console.warn('[Chat Exporter] Deep Research iframe found, but its report was not present in the stored conversation.', carriers);
            }
            hydrated.unresolvedReports = unresolvedReports;
            return hydrated;
        }

        function chatGptMetadataNote(reason) {
            if (reason === 'signed-out') {
                return 'this tab has no signed-in ChatGPT session';
            }
            if (reason === 'auth') {
                return 'ChatGPT would not authorize the request for this conversation';
            }
            if (reason === 'timeout' || reason === 'network') {
                return 'the request to ChatGPT did not complete in time';
            }
            return `ChatGPT answered ${String(reason).replace(/^status:/, 'HTTP ')} — a temporary chat, a shared link or a deleted conversation has no stored copy to read`;
        }

        async function fetchChatGptPayload(doc, options) {
            if (options.chatGptMetadata === false) return null;
            const conversationId = chatGptConversationId(doc);
            if (!conversationId) return null;

            const endpoint = `/backend-api/conversation/${encodeURIComponent(conversationId)}`;
            const result = await fetchChatGptJson(doc, options, endpoint);
            if (result.reason === 'ok') return result.body;

            // This request may be the primary Markdown source. Failure says
            // nothing about whether a later DOM fallback is complete.
            console.info(`[Chat Exporter] The stored conversation could not be read: ${chatGptMetadataNote(result.reason)}. Completeness must be checked against the page.`);
            return null;
        }

        function imageMimeType(value) {
            const mime = String(value || '').split(';')[0].trim().toLowerCase();
            return /^image\/(?:png|jpe?g|gif|webp|avif|bmp)$/.test(mime) ? mime : '';
        }

        function bytesToDataUrl(bytes, mimeType, doc) {
            const win = getWindow(doc);
            const encode = win?.btoa?.bind(win) || (typeof btoa === 'function' ? btoa : null);
            if (!encode) return '';

            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 0x8000) {
                binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
            }
            return `data:${mimeType};base64,${encode(binary)}`;
        }

        function isSameOrigin(doc, url) {
            const location = getWindow(doc)?.location;
            if (!location?.href) return false;
            try {
                return new URL(url, location.href).origin === location.origin;
            } catch (error) {
                return false;
            }
        }

        async function readFileBody(response, maxBytes) {
            if (!response.ok) return null;
            const declaredSize = Number(response.headers?.get?.('content-length') || 0);
            if (declaredSize > maxBytes) {
                await response.body?.cancel?.();
                return null;
            }

            // Count bytes as they arrive; checking only after arrayBuffer() allowed
            // chunked or misleadingly sized responses to exhaust browser memory.
            if (response.body?.getReader) {
                const reader = response.body.getReader();
                const chunks = [];
                let size = 0;
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        size += value.byteLength;
                        if (size > maxBytes) {
                            await reader.cancel();
                            return null;
                        }
                        chunks.push(value);
                    }
                    const bytes = new Uint8Array(size);
                    let offset = 0;
                    for (const chunk of chunks) {
                        bytes.set(chunk, offset);
                        offset += chunk.byteLength;
                    }
                    return bytes;
                } finally {
                    reader.releaseLock();
                }
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            return bytes.byteLength <= maxBytes ? bytes : null;
        }

        // ChatGPT's signed content endpoint requires the active session. No
        // other URL from a download response should receive credentials.
        function isSignedChatFile(doc, url) {
            return url.protocol === 'https:' && isSameOrigin(doc, url.href) &&
                url.pathname === '/backend-api/estuary/content' &&
                Boolean(url.searchParams.get('id') && url.searchParams.get('sig'));
        }

        function isJsonFileEnvelope(doc, json) {
            if (json?.status !== 'success' || typeof json.download_url !== 'string' ||
                typeof json.file_name !== 'string' || !('file_size_bytes' in json) || !('mime_type' in json)) return false;
            try {
                const url = new URL(json.download_url);
                return isSignedChatFile(doc, url) || (url.protocol === 'https:' &&
                    url.hostname.endsWith('.oaiusercontent.com') && Boolean(url.searchParams.get('sig')));
            } catch {
                return false;
            }
        }

        // The first request can be either an API envelope or the actual file.
        // Preserve a direct JSON upload byte-for-byte. The signed second request
        // is always a file, so it can never supply another download URL.
        async function readDownloadResponse(doc, response, maxBytes, expectsJson) {
            const type = response.headers?.get?.('content-type') || '';
            if (!/application\/json/i.test(type) || /attachment/i.test(response.headers?.get?.('content-disposition') || '')) {
                return readFileBody(response, maxBytes);
            }
            if (!response.arrayBuffer && !response.body?.getReader) return readJsonBody(response);
            const envelopeLimit = 128 * 1024;
            const bytes = await readFileBody(response, expectsJson ? Math.max(maxBytes, envelopeLimit) : envelopeLimit);
            if (!bytes) return null;
            if (bytes.length > envelopeLimit) return bytes;
            try {
                const json = JSON.parse(new TextDecoder().decode(bytes));
                return expectsJson && !isJsonFileEnvelope(doc, json) ? bytes : json;
            } catch {
                return expectsJson ? bytes : null;
            }
        }

        async function fetchChatFile(doc, endpoint, options, maxBytes, descriptor) {
            const expectsJson = /\.json$/i.test(descriptor?.name) || /application\/json/i.test(descriptor?.mimeType);
            let timeout = attachmentRequestTimeout(doc, options);
            if (timeout <= 0) return null;
            // The same private API behind the same session: without the bearer
            // token this hands back the signed-out shape rather than the file.
            let response = await fetchWithTimeout(doc, endpoint, {
                headers: chatGptAuthHeaders(options.chatGptAuth)
            }, timeout, response => readDownloadResponse(doc, response, maxBytes, expectsJson));
            if (response?.status === 404 && descriptor?.unlisted) descriptor.notFound = true;
            if (!response?.ok) return null;

            let contentType = String(response.headers?.get?.('content-type') || '');
            let fileName = '';
            if (/application\/json/i.test(contentType) && !(response.body instanceof Uint8Array)) {
                const metadata = response.body;
                if (expectsJson && !isJsonFileEnvelope(doc, metadata)) return null;
                // This endpoint reports failure as HTTP 200 with an error envelope,
                // so response.ok says nothing about whether a file came back.
                if (metadata?.status === 'error' || Number(metadata?.file_size_bytes) > maxBytes) return null;
                fileName = String(metadata?.file_name || '');
                const downloadUrl = metadata?.download_url || metadata?.downloadUrl || metadata?.url;
                if (!downloadUrl || !isSafeRemoteImageSource(downloadUrl) || new URL(downloadUrl).protocol !== 'https:') return null;

                // The link points at a signed CDN URL. Sending the bearer token
                // there would hand the reader's ChatGPT credentials to a
                // third-party host, so only a same-origin hop stays authenticated.
                const signed = isSignedChatFile(doc, new URL(downloadUrl));
                if (!signed && isSameOrigin(doc, downloadUrl)) return null;
                timeout = attachmentRequestTimeout(doc, options);
                if (timeout <= 0) return null;
                response = await fetchWithTimeout(doc, downloadUrl, signed
                    ? { credentials: 'include', headers: chatGptAuthHeaders(options.chatGptAuth) }
                    : { credentials: 'omit', redirect: 'follow' }, timeout, response => readFileBody(response, maxBytes));
                if (!response?.ok) return null;
                contentType = String(response.headers?.get?.('content-type') || metadata.mime_type || '');
                if (/application\/json/i.test(contentType) && !expectsJson && !/\.json$/i.test(fileName)) return null;
            }

            const declaredSize = Number(response.headers?.get?.('content-length') || 0);
            if (declaredSize > maxBytes) return null;

            const bytes = response.body;
            if (!(bytes instanceof Uint8Array)) return null;
            if (bytes.byteLength > maxBytes) return null;
            return { bytes, contentType, fileName };
        }

        async function fetchEmbeddedImage(doc, descriptor, options) {
            if (!descriptor.fileId) return null;
            const maxBytes = options.maxEmbeddedImageBytes ?? MAX_EMBEDDED_IMAGE_BYTES;
            const endpoint = `/backend-api/files/download/${encodeURIComponent(descriptor.fileId)}?inline=true`;
            const file = await fetchChatFile(doc, endpoint, options, maxBytes);
            if (!file?.bytes.length) return null;
            const { bytes, contentType } = file;
            const mimeType = contentType && !/^application\/octet-stream(?:;|$)/i.test(contentType)
                ? imageMimeType(contentType) : imageMimeType(descriptor.mimeType);
            if (!mimeType) return null;
            const dataUrl = bytesToDataUrl(bytes, mimeType, doc);
            return dataUrl ? { dataUrl, size: bytes.byteLength } : null;
        }

        // Embeds the images a sweep deferred (see mediaSource): the blob's own
        // bytes, then a canvas drawing, then a labelled placeholder. Only tokens
        // that reached the export are read, so dropped media spends no budget.
        async function resolveDeferredMedia(messages, budget, doc, format, onImage) {
            const deferred = budget?.deferred;
            if (!deferred || deferred.size === 0) return;
            budget.deferred = null;
            const win = getWindow(doc);
            const until = now(win) + PAGE_MEDIA_MAX_DURATION;
            const tokens = Array.from(deferred.keys()).filter(token => messages.some(message => String(message.content).includes(token)));
            const resolved = new Map();
            for (const [index, token] of tokens.entries()) {
                const { url, element, graphic } = deferred.get(token);
                const maxBytes = Math.min(budget.perImage, budget.remaining);
                let dataUrl = '';
                if (graphic) {
                    const timeout = Math.min(1500, until - now(win));
                    if (timeout > 0 && maxBytes > 0) dataUrl = await drawWidgetGraphic(win, graphic, budget, timeout);
                } else if (maxBytes > 0) {
                    const timeout = Math.min(METADATA_FETCH_TIMEOUT, until - now(win));
                    const response = timeout > 0 && url ? await fetchWithTimeout(doc, url, { credentials: 'omit', redirect: 'error' }, timeout,
                        response => readFileBody(response, maxBytes)) : null;
                    const mimeType = imageMimeType(response?.headers?.get?.('content-type'));
                    if (response?.ok && mimeType && response.body instanceof Uint8Array && response.body.byteLength > 0) {
                        dataUrl = bytesToDataUrl(response.body, mimeType, doc);
                    }
                    if (!dataUrl && url) dataUrl = await retryImageRasterization(element, budget, win, until, deferred.get(token).direct ?? url);
                }
                if (dataUrl) budget.remaining -= embeddedImageSize(dataUrl);
                else if (graphic || deferred.get(token).widget) incrementWidgetStat(budget.widgetStats, 'missingImages');
                const report = deferred.get(token).report;
                if (report) report[dataUrl ? 'embedded' : 'unavailable']++;
                resolved.set(token, dataUrl);
                onImage?.(index + 1, tokens.length);
            }
            messages.forEach(message => {
                let content = String(message.content);
                resolved.forEach((dataUrl, token) => {
                    if (!content.includes(token)) return;
                    if (dataUrl) {
                        content = content.split(token).join(dataUrl);
                        return;
                    }
                    const label = alt => alt && alt !== 'Image' ? `[Image: ${alt}]` : '[Image]';
                    content = format === 'markdown'
                        ? content.replace(new RegExp(`!\\[((?:\\\\.|[^\\]\\\\])*)\\]\\(${token}\\)`, 'g'), (match, alt) => label(alt))
                        : content.replace(new RegExp(`<img class="exported-media" src="${token}" alt="([^"]*)">`, 'g'),
                            (match, alt) => `<span class="media-placeholder">${label(alt)}</span>`);
                });
                message.content = content;
            });
        }

        // Renders a payload message the DOM never showed us. Its parts are the
        // markdown the model actually produced, which is exactly what a markdown
        // export wants; HTML exports escape it and keep the paragraph breaks.
        function payloadMessageToExport(entry, assistantName, format, doc, options = {}) {
            const message = payloadRenderableMessage(entry.message);
            const isUser = payloadMessageRole(message) === 'user';
            const source = payloadContentText(message.content);
            // An interface reply with no stored fallback is converted from its
            // source (issue #47). A prompt is the reader's own text, and a Deep
            // Research report is a document; neither is ever rewritten.
            const isInterfaceCandidate = !isUser && !fallbackMessages.has(message) &&
                entry.message?.author?.role === 'assistant' && !isAsyncPayloadResult(entry.message);
            const readable = isInterfaceCandidate ? renderDilSource(source) : source;
            const text = resolvePayloadCitations(readable, message, format);
            // No text is not the same as no message: an image-only turn carries its
            // content in attachments, which the caller appends.
            const allowEmpty = options.allowEmpty === true;
            if (!text && !allowEmpty) return null;

            const content = !text ? '' : (format === 'markdown'
                ? closeOpenFence(text)
                : text.split(/\n{2,}/).map(block => `<p>${sanitizeHtml(block).replace(/\n/g, '<br>')}</p>`).join(''));

            const exported = {
                sender: isUser ? 'You' : assistantName,
                senderType: isUser ? 'user' : 'assistant',
                reliableSender: true,
                source: 'payload',
                // Retained for one release so anything reading the old flag keeps
                // working; `source` is the field to use.
                recovered: true,
                content
            };

            // The payload carries create_time, so a recovered message has no reason
            // to be the only one in the file without a timestamp.
            const iso = timestampIso(message.create_time);
            if (iso) {
                exported.timestampIso = iso;
                exported.timestamp = formatMessageTimestamp(iso, doc);
            }
            return exported;
        }

        // Inserts recovered messages at their true position without reordering what
        // the DOM gave us: each one lands after the last captured message that
        // precedes it in the conversation. Recovery is skipped entirely when no
        // captured message could be matched to the payload, because then there is
        // no anchor to place anything against.
        function alignWithPayload(conversation, mainEntries, matches, represented, format, doc) {
            const indexOfEntry = new Map(mainEntries.map((entry, index) => [entry, index]));
            const positionOf = new Map();
            matches.forEach((entry, message) => {
                if (indexOfEntry.has(entry)) positionOf.set(message, indexOfEntry.get(entry));
            });
            if (positionOf.size === 0) return { recovered: 0, reordered: 0 };

            // Missing means "not in the export", not "never on screen": a turn the
            // sweep saw but could never read is just as absent. Duplicate DOM
            // representations of one id match one entry, so they recover nothing.
            const missing = mainEntries.filter(entry => !represented.has(entry));

            let recovered = 0;
            missing.forEach(entry => {
                const native = payloadRenderableMessage(entry.message);
                const message = payloadMessageToExport(entry, conversation.providerLabel, format, doc, {
                    allowEmpty: payloadAttachmentDescriptors(native).length > 0
                });
                if (!message) return;
                message.content += renderReferences(payloadCitations(native), format);
                message.providerMessageId = String(entry.message.id || entry.nodeId);

                const target = indexOfEntry.get(entry);
                let insertAt = conversation.messages.length;
                for (let index = 0; index < conversation.messages.length; index++) {
                    const position = positionOf.get(conversation.messages[index]);
                    if (position !== undefined && position > target) {
                        insertAt = index;
                        break;
                    }
                }
                conversation.messages.splice(insertAt, 0, message);
                positionOf.set(message, target);
                matches.set(message, entry);
                represented.add(entry);
                recovered++;
            });

            // The sweep orders messages by scroll offset, measured at whatever
            // moment each one was captured. A virtualizer that changes heights
            // between those moments can make two neighbours compare wrongly — a
            // real export came out with an answer ahead of the question that
            // prompted it. The payload chain is the conversation's actual order, so
            // where it covers every message, it decides.
            let reordered = 0;
            const everyMessagePlaced = conversation.messages.every(message => positionOf.has(message));
            if (everyMessagePlaced) {
                const before = conversation.messages.slice();
                conversation.messages.sort((left, right) => positionOf.get(left) - positionOf.get(right));
                reordered = conversation.messages.reduce(
                    (count, message, index) => count + (before[index] === message ? 0 : 1), 0);
            }

            conversation.messages.forEach((message, index) => { message.index = index; });
            return { recovered, reordered };
        }

        function appendPayloadVariants(conversation, payload, entries, matches, format, doc) {
            const variants = payloadVariantMessages(payload, entries);
            if (variants.length === 0) return 0;

            const positionOfEntry = new Map();
            matches.forEach((entry, message) => positionOfEntry.set(entry, message));

            let added = 0;
            variants.forEach(variant => {
                const message = payloadMessageToExport(variant, conversation.providerLabel, format, doc);
                if (!message) return;

                message.variant = true;
                message.recovered = false;
                const note = 'Earlier version (replaced by a regeneration or edit)';
                message.content = format === 'markdown'
                    ? `*${note}*\n\n${message.content}`
                    : `<p><em>${sanitizeHtml(note)}</em></p>${message.content}`;

                // Sit next to the turn that replaced this one where we can find it,
                // otherwise at the end rather than at an arbitrary position.
                const superseding = positionOfEntry.get(variant.supersededBy);
                const at = superseding ? conversation.messages.indexOf(superseding) : -1;
                if (at >= 0) {
                    conversation.messages.splice(at + 1, 0, message);
                } else {
                    conversation.messages.push(message);
                }
                added++;
            });

            conversation.messages.forEach((message, index) => { message.index = index; });
            return added;
        }

        function appendMessageEnrichment(message, markdown, html, needle) {
            if (needle && message.content.includes(needle)) return;
            message.content = `${message.content}${message.content ? '\n\n' : ''}${markdown !== null ? markdown : html}`.trim();
        }

        function prependReasoning(message, recap, format) {
            if (!recap || message.content.includes(recap)) return;

            const body = sanitizeHtml(recap).replace(/\n/g, '<br>\n');
            const markup = format === 'markdown'
                ? `<small><strong>Reasoning / progress:</strong><br>\n${body}</small>`
                : `<small class="reasoning-recap"><strong>Reasoning / progress:</strong><br>${body}</small>`;
            message.content = `${markup}${message.content ? '\n\n' : ''}${message.content}`.trim();
        }

        function mountedReplyIds(doc, provider, entries) {
            const ids = new Set();
            const eligible = new Set(entries.filter(entry => entry.message?.author?.role === 'assistant' &&
                isMainPayloadMessage(entry)).map(entry => String(entry.message.id || entry.nodeId)));
            for (const element of queryAll(doc, WIDGET_SELECTOR + ', img')) {
                const holder = element.closest('[data-message-id], [data-message-uuid], [data-chatgpt-search-message-ids], [data-message-role][id]');
                if (!holder || element.closest('[hidden], [aria-hidden="true"]')) continue;
                const candidates = new Set(providerIds(providerMessageId(holder, provider)).filter(id => eligible.has(id)));
                if (candidates.size === 1) ids.add(candidates.values().next().value);
            }
            return ids;
        }

        // Some stored answers have text but no image metadata. Only borrow images
        // from an unambiguous, visible reply, never from its surrounding turn.
        async function captureStoredImages(rendered, doc, provider, options) {
            const replies = new Map();
            for (const { entry, message, descriptors } of rendered) {
                if (entry.message.author?.role !== 'assistant' || message.senderType !== 'assistant' ||
                    descriptors.some(item => item.kind === 'image')) continue;
                replies.set(String(entry.message.id || entry.nodeId), message);
            }
            const seen = new Map();
            // Give late sources a single shared render interval, then re-query
            // the document in case the provider replaced an entire image node.
            const delay = Math.min(options.scrollDelay ?? 350, options.maxDuration ?? 1000, 1000);
            if (delay > 0 && doc.querySelector('main img[alt]:not([src]):not([data-src]), [data-message-id] img[src=""]')) {
                await awaitRenderSettled(doc, doc.body, delay, delay);
            }
            for (const image of queryAll(doc, 'main img, [role="main"] img, [data-message-author-role="assistant"] img')) {
                const button = image.closest('button, [role="button"]');
                if (button && !/image|preview|enlarge|zoom/i.test(button.getAttribute('aria-label') || button.getAttribute('data-testid') || '')) continue;
                if (image.matches('[role="presentation"]') || image.closest(WIDGET_SELECTOR + ', [hidden], [aria-hidden="true"], ' +
                    '[data-testid*="avatar"], [data-testid*="citation"], [data-testid*="favicon"], ' +
                    '[data-message-author-role="user"], [data-message-role="user"], [data-chatgpt-search-unit-key$=":user"]')) continue;
                const holder = image.closest('[data-message-id], [data-message-uuid], [data-chatgpt-search-message-ids], [data-message-role][id]');
                if (!holder) continue;
                const ids = new Set(providerIds(providerMessageId(holder, provider)).filter(id => replies.has(id)));
                if (ids.size !== 1) continue;
                const message = replies.get(ids.values().next().value);
                if (!message) continue;
                const alt = normalizeWhitespace(image.alt || image.getAttribute('aria-label') || '');
                const src = directMediaSource(image);
                if ((!src && !alt) || (!alt && image.closest('a[href]')?.textContent.trim()) ||
                    (image.width > 0 && image.height > 0 && image.width <= 20 && image.height <= 20)) continue;
                if (!seen.has(message)) seen.set(message, new Set());
                if (seen.get(message).has(src || image) || (src && message.content.includes('](' + escapeMarkdownUrl(src) + ')'))) continue;
                seen.get(message).add(src || image);
                const source = mediaSource(image, options.imageBudget);
                const label = escapeMarkdownLinkText(alt || 'Image');
                const report = options.imageBudget.imageReport ??= {
                    observed: 0, embedded: 0, sourceLinks: 0, unavailable: 0, notExported: 0
                };
                report.observed++;
                if (options.imageBudget.deferred?.has(source)) options.imageBudget.deferred.get(source).report = report;
                else if (!source) report.unavailable++;
                else if (isSafeRemoteImageSource(source)) report.sourceLinks++;
                else report.embedded++;
                const line = source ? `![${label}](${escapeMarkdownUrl(source)})` : `[Image: ${label}]`;
                message.content = [message.content, line].filter(Boolean).join('\n\n');
            }
        }

        async function captureStoredWidgets(rendered, doc, provider, options) {
            await captureStoredImages(rendered, doc, provider, options);
            const byId = new Map();
            const pending = new Set();
            const stats = options.widgetStats;
            const record = (id, source) => {
                pending.add(id);
                observeStoredWidget(stats, id, source, byId.get(id).index + 1);
            };
            rendered.forEach(({ entry, message }, index) => {
                if (message.senderType !== 'assistant' || entry.message.author?.role !== 'assistant') return;
                const native = entry.message;
                const id = String(native.id || entry.nodeId);
                byId.set(id, { message, index });
                if (!Object.keys(native.metadata || {}).some(key => /^model_dil(?:_v\d+)?$/.test(key))) return;
                const source = payloadContentText(native.content);
                const fallback = dilFallbackMarkdown(native);
                // Some records contain only prose plus a fallback. Do not mistake
                // a literal code example or a static interface download for a card.
                const structured = parseDil(source).evidence;
                if (structured ? /<(?:card|grid|carousel|svg|slider|input|Image|AsyncImage)\b/.test(source) :
                    (!fallback || fallback.trim() !== source.trim()) && !/(?:^|\n)\s*(?:```|~~~)/.test(source)) record(id, source);
            });
            const snapshots = new Map();
            const partial = new Map();
            const positions = new Map();
            const seen = new Set();
            const unseen = new Set(byId.keys());
            const capture = (id, scope) => {
                try {
                    const content = serializeMessageContent(scope, 'markdown', {
                        imageBudget: options.imageBudget, widgetStats: stats, widgetsOnly: true, widgetTurn: id
                    });
                    if (!content) return;
                    snapshots.set(id, { content });
                    pending.delete(id);
                } catch (error) {
                    observeWidgetPlaceholder(stats, id, scope, true);
                }
            };
            const probe = container => {
                let loading = false;
                let visible = false;
                const turns = queryAll(doc, '[data-message-id], [data-message-uuid], [data-chatgpt-search-message-ids], [data-message-role][id]');
                for (const turn of turns) {
                    const ids = new Set(providerIds(providerMessageId(turn, provider)).filter(value => byId.has(value)));
                    const id = ids.size === 1 && ids.values().next().value;
                    if (!id || snapshots.has(id)) continue;
                    unseen.delete(id);
                    const scope = messageScope(turn, provider);
                    const widget = scope.querySelector(WIDGET_SELECTOR);
                    if (!widget && !pending.has(id)) continue;
                    if (!pending.has(id)) record(id, '');
                    seen.add(id);
                    visible = true;
                    if (container && container.contains(scope)) {
                        let box = scope.getBoundingClientRect();
                        if (!box.height) box = scope.parentElement.getBoundingClientRect();
                        const center = box.height ? box.top - container.getBoundingClientRect().top + (box.height - container.clientHeight) / 2 : 0;
                        positions.set(id, container.scrollTop + center);
                    }
                    if (!widget) {
                        observeWidgetPlaceholder(stats, id, scope);
                        if (scope.querySelector('[data-d-direction]:empty, [aria-busy="true"]')) loading = true;
                        continue;
                    }
                    const images = queryAll(scope, '[data-d-component] img, img[data-d-component]')
                        .filter(image => !image.closest('pre,code,[hidden],[aria-hidden="true"]'));
                    const missing = images.filter(image => !directMediaSource(image) ||
                        (getWindow(doc)?.CanvasRenderingContext2D && !image.complete && !/^data:/i.test(directMediaSource(image)))).length;
                    if (missing) {
                        observeWidgetPlaceholder(stats, id, scope);
                        const prior = partial.get(id);
                        partial.set(id, { scope, missing: Math.max(prior?.missing || 0, missing) });
                        loading = true;
                        continue;
                    }
                    if (partial.has(id)) incrementWidgetStat(stats, 'lateSources', partial.get(id).missing);
                    capture(id, scope);
                }
                return { visible, loading };
            };

            if (pending.size || doc.querySelector(WIDGET_SELECTOR)) {
                await recoverWidgetTurns(doc, provider, options, { byId, pending, partial, positions, probe, rendered, snapshots, unseen });
            }
            // An image that never finishes loading must not cost us the rest of
            // its widget. Only reuse nodes that still belong to this exact turn.
            for (const [id, { scope, missing }] of partial) {
                if (!pending.has(id)) continue;
                const turn = scope.matches('[data-message-id], [data-message-uuid], [data-chatgpt-search-message-ids], [data-message-role][id]')
                    ? scope : scope.querySelector('[data-message-id], [data-message-uuid], [data-chatgpt-search-message-ids], [data-message-role][id]');
                if (turn && providerIds(providerMessageId(turn, provider)).includes(id)) {
                    const stillMissing = queryAll(scope, '[data-d-component] img, img[data-d-component]')
                        .filter(image => !directMediaSource(image)).length;
                    incrementWidgetStat(stats, 'lateSources', missing - stillMissing);
                    capture(id, scope);
                }
            }
            await resolveDeferredMedia([...rendered.map(item => item.message), ...snapshots.values()], options.imageBudget, doc, 'markdown');
            for (const [id, snapshot] of snapshots) {
                const { message } = byId.get(id);
                const stored = message.content;
                const live = snapshot.content;
                if (stored.includes(live)) continue;
                message.content = live.includes(stored) ? live : live + '\n\n**Stored reply**\n\n' + stored;
            }
            if (pending.size) options.missingWidgetSnapshots = Array.from(pending, id => ({
                branchPosition: byId.get(id).index + 1,
                reason: seen.has(id) ? 'Matching turn was reached but no widget was visible.' : 'Matching turn was not reached.'
            }));
            if (stats) stats.unresolved = pending.size;
            return pending.size;
        }

        // Revisit only the stored turns still missing. A measured offset survives
        // unmounting. For a turn that has never mounted, estimate its position
        // from its place in the active branch and check neighbouring viewports.
        async function recoverWidgetTurns(doc, provider, options, scan) {
            const { byId, pending, partial, positions, probe, rendered, snapshots, unseen } = scan;
            const win = getWindow(doc);
            const deadline = now(win) + Math.min(options.maxDuration ?? 20000, 20000);
            const maxSteps = options.maxScrollSteps ?? DEFAULT_MAX_SCROLL_STEPS;
            const delay = options.scrollDelay ?? 350;
            const quiet = options.renderQuiet ?? RENDER_QUIET_INTERVAL;
            let steps = 0;
            const evidence = { directlyRevisitedWidgets: 0, widgetLoadingWaits: 0, widgetRetrySteps: 0, targetedWidgetRanges: 0,
                firstScanReachedOlderEdge: false, olderHistoryRetry: false, olderHistoryLoads: 0 };
            const wait = ms => new Promise(resolve => win.setTimeout(resolve, Math.max(0, Math.min(ms, deadline - now(win)))));
            let container = options.scroll === false ? null : findScrollContainer(doc, provider);
            const initial = probe(container);
            // A visible gallery can be the only evidence of other galleries in
            // prose-only records. Visit unmounted replies without treating every
            // undisplayed assistant reply as a missing widget.
            const discover = initial.visible && container;
            const active = () => (pending.size || (discover && unseen.size)) &&
                steps < maxSteps && now(win) < deadline && !doc.hidden;
            if (!active()) return;
            options.widgetScanEvidence = evidence;
            if (options.scroll !== false) {
                emitSafely(options, { phase: 'start', provider: provider.id, messages: snapshots.size, lines: 0 });
                const viewport = doc.querySelector('[data-app-action-timeline-scroll]');
                const readyBy = now(win) + 1200;
                while (!container && viewport && active() && now(win) < readyBy) {
                    await wait(50);
                    container = findScrollContainer(doc, provider);
                    probe(container);
                }
            }
            if (!container) {
                if (initial.visible) {
                    const readyBy = now(win) + Math.max(delay, initial.loading ? 350 : 0);
                    while (active() && now(win) < readyBy) {
                        await wait(Math.min(40, readyBy - now(win)));
                        probe(null);
                    }
                }
                return;
            }
            const start = container.scrollTop;
            const stop = async (top, targeted = false) => {
                if (!active() || !container.isConnected) return;
                steps++;
                if (targeted) evidence.widgetRetrySteps++;
                const range = scrollRange(container);
                container.scrollTop = Math.max(range.top, Math.min(top, range.bottom));
                await awaitRenderSettled(doc, container, Math.min(delay, deadline - now(win)), quiet);
                let state = probe(container);
                if (targeted && !state.visible && active() && delay > quiet) {
                    await wait(delay - quiet);
                    state = probe(container);
                }
                if (state.loading && active()) {
                    evidence.widgetLoadingWaits++;
                    const readyBy = now(win) + 350;
                    while (state.loading && active() && now(win) < readyBy) {
                        await wait(40);
                        state = probe(container);
                    }
                }
                if (!targeted || !initial.visible) emitSafely(options, {
                    phase: 'sweep', messages: snapshots.size, lines: 0,
                    percent: Math.floor(100 * snapshots.size / (snapshots.size + pending.size))
                });
            };
            const step = Math.max(1, container.clientHeight * 0.75);
            const estimated = id => positions.get(id) ?? scrollRange(container).top +
                ((byId.get(id).index + 0.5) * container.scrollHeight / rendered.length) - container.clientHeight / 2;
            // An older batch may arrive only while pinned to the loaded edge.
            // One full wait plus a retry remains bounded by the scan deadline.
            const olderHistory = async () => {
                const height = container.scrollHeight;
                const waitTime = options.historyWait ?? Math.min(HISTORY_WAIT, 3000);
                for (let i = 0; i < 2 && active(); i++) {
                    evidence.olderHistoryRetry ||= i === 1;
                    const until = now(win) + waitTime;
                    emitSafely(options, { phase: 'history', messages: snapshots.size, lines: 0 });
                    while (active() && now(win) < until) {
                        await wait(Math.max(20, Math.min(delay, 150)));
                        if (container.scrollHeight > height) {
                            evidence.olderHistoryLoads++;
                            return true;
                        }
                    }
                }
                return false;
            };
            try {
                // A mounted but lazy image can usually be recovered by bringing
                // just that turn into view. Avoid scrolling the entire transcript.
                for (const id of partial.keys()) {
                    if (!active()) break;
                    if (pending.has(id) && positions.has(id)) await stop(estimated(id), true);
                }
                if (!active()) return;
                const { reversed, top, bottom } = scrollRange(container);
                const direction = reversed ? -1 : 1;
                let target = reversed ? bottom : top;
                const reserve = Math.min(pending.size, Math.floor(maxSteps / 4));
                while (active() && steps < maxSteps - reserve) {
                    const before = container.scrollTop;
                    await stop(target);
                    const current = container.scrollTop;
                    const range = scrollRange(container);
                    if (reversed && current <= range.top && active()) {
                        evidence.firstScanReachedOlderEdge = true;
                        if (!await olderHistory()) break;
                    } else if ((!reversed && current >= range.bottom) || (target !== before && current === before)) break;
                    target = current + direction * step;
                }
                // Work in reading order. Some virtualizers only fill in their
                // placeholders on a forward visit. Try each gap before expanding.
                const targets = [...pending].sort((a, b) => estimated(a) - estimated(b));
                evidence.targetedWidgetRanges = targets.length;
                for (const offset of [0, 1, -1, 2, -2]) {
                    for (const id of targets) {
                        if (!active()) return;
                        if (!pending.has(id)) continue;
                        await stop(estimated(id) + offset * step, true);
                        if (!pending.has(id)) evidence.directlyRevisitedWidgets++;
                    }
                }
            } finally {
                container.scrollTop = start;
            }
        }

        // ─── Payload-first rendering ────────────────────────────────────────────
        // The payload is the markdown the model produced; the DOM is a rendering of
        // it. Reading the source directly avoids every artifact that comes from
        // scraping a rendering — screen-reader labels, escaped citation chips,
        // duplicated formulas — and needs no scroll sweep at all, so a long
        // conversation costs one request instead of a minute of scrolling.
        //
        // Markdown only, deliberately: HTML and PDF need rendered HTML, which the
        // DOM already provides natively and which the payload would require a
        // markdown parser to produce.
        async function renderConversationFromPayload(payload, doc, provider, options) {
            const format = 'markdown';
            const entries = await hydrateDeepResearchEntries(activePayloadMessages(payload), doc, options);
            // Rendering from the record is the only way to see what ChatGPT
            // stores as tool replies — generated images and charts — so here
            // they are content.
            const mainEntries = mainPayloadMessages(entries, true, mountedReplyIds(doc, provider, entries));
            if (mainEntries.length === 0) return null;

            const recaps = payloadReasoningRecaps(entries, true);
            const messages = [];
            const imageBudget = options.imageBudget;
            const rendered = mainEntries.map(entry => ({
                entry,
                message: payloadMessageToExport(entry, provider.assistantName, format, doc, { allowEmpty: true }),
                descriptors: payloadAttachmentDescriptors(payloadRenderableMessage(entry.message))
            })).filter(item => item.message);
            const unresolvedWidgets = await captureStoredWidgets(rendered, doc, provider, options);
            const images = rendered.reduce((count, item) =>
                count + item.descriptors.filter(descriptor => descriptor.kind === 'image').length, 0);
            const exportedEntries = new Map();
            const unsavedReplies = interruptedWithoutReply(entries, mainEntries);
            const imageOptions = { ...options, metadataDeadline: attachmentDeadline(doc, options, images, options.outerDeadline) };
            let imagesRead = 0;

            for (const { entry, message, descriptors } of rendered) {
                preserveInterfaceDownloads(message, entry.message);
                // ZIP keeps bytes directly, avoiding an extra base64 copy and the
                // inline-image budget. Keep identifiers in a per-export WeakMap.
                if (options.archive) {
                    options.archive.set(message, archiveRecord(entry, descriptors));
                }
                for (const descriptor of options.archive ? [] : descriptors) {
                    const name = descriptor.name || (descriptor.kind === 'image' ? 'Image attachment' : 'File attachment');

                    if (descriptor.kind === 'sandbox') {
                        const href = `sandbox:${descriptor.sandboxPath}`;
                        appendMessageEnrichment(message, `[File: ${escapeMarkdownLinkText(name)}](${escapeMarkdownUrl(href)})`, null, descriptor.sandboxPath);
                        continue;
                    }
                    if (descriptor.kind !== 'image') {
                        appendMessageEnrichment(message, `[File: ${name}]`, null, name);
                        continue;
                    }

                    let embedded = null;
                    if (attachmentRequestTimeout(doc, imageOptions) > 0 && imageBudget.remaining > 0) {
                        embedded = await fetchEmbeddedImage(doc, descriptor, { ...imageOptions, maxEmbeddedImageBytes: Math.min(imageBudget.perImage, imageBudget.remaining) });
                    }
                    imagesRead++;
                    emitSafely(options, {
                        phase: 'attachments',
                        messages: rendered.length,
                        lines: 0,
                        percent: 40 + Math.round(55 * imagesRead / images),
                        lastPreview: `Image ${imagesRead} of ${images}`
                    });
                    // Names repeat ("Generated image") and text can mention them;
                    // the file id is what makes an image this one.
                    const needle = descriptor.fileId || name;
                    if (embedded) {
                        imageBudget.remaining -= embedded.size;
                        appendMessageEnrichment(message, `![${escapeMarkdownLinkText(name)}](${embedded.dataUrl})`, null, needle);
                    } else {
                        appendMessageEnrichment(message, `[Image: ${name}]`, null, needle);
                    }
                }

                const recap = recaps.get(String(entry.message.id || entry.nodeId));
                if (options.includeReasoning !== false) prependReasoning(message, recap, format);

                const citations = payloadCitations(payloadRenderableMessage(entry.message));
                if (citations.length > 0) {
                    message.content = `${message.content}${renderReferences(citations, format)}`.trim();
                }

                if (message.senderType === 'assistant' && isInterruptedPayloadMessage(entry)) {
                    message.content = `${message.content}\n\n*${INTERRUPTED_NOTE}*`.trim();
                }

                // A turn with neither text nor media has nothing to export.
                if (!normalizeWhitespace(message.content) && !(options.archive && descriptors.length)) continue;
                message.index = messages.length;
                messages.push(message);
                exportedEntries.set(message, entry);

                const unsaved = unsavedReplies.get(entry);
                if (unsaved) {
                    const standIn = payloadMessageToExport(unsaved, provider.assistantName, format, doc, { allowEmpty: true });
                    standIn.content = `*${UNSAVED_REPLY_NOTE}*`;
                    standIn.index = messages.length;
                    messages.push(standIn);
                }
            }

            if (messages.length === 0) return null;

            const conversation = buildConversation(doc, provider, options, messages);
            conversation.source = 'payload';
            if (imageBudget.imageReport) conversation.imageReport = { ...imageBudget.imageReport };
            // A mounted card or image can be the whole visible reply, even when
            // there is neither text nor attachment metadata in the stored entry.
            const exported = new Set(exportedEntries.values());
            conversation.expectedMessages = mainEntries.filter(entry => exported.has(entry) || isRenderablePayloadEntry(entry)).length;
            conversation.unreachedMessages = conversation.expectedMessages - exported.size;
            conversation.unresolvedReports = entries.unresolvedReports || 0;
            conversation.unresolvedWidgets = unresolvedWidgets;
            if (options.missingWidgetSnapshots) conversation.missingWidgetSnapshots = options.missingWidgetSnapshots;
            if (options.widgetScanEvidence) conversation.widgetScanEvidence = options.widgetScanEvidence;
            conversation.missedMessages = 0;
            conversation.recoveredMessages = 0;
            // A payload is authoritative only for the messages we can render;
            // missing reports or unsupported empty records still leave holes.
            conversation.unfinishedMessages = hasUnfinishedPayloadMessages(entries);
            conversation.complete = conversation.unreachedMessages === 0 && !unresolvedWidgets &&
                conversation.unresolvedReports === 0 && !conversation.unfinishedMessages;
            conversation.metadataStatus = 'enriched';

            if (options.includeVariants === true) {
                // Paired by identity: an entry that rendered nothing would shift
                // every index-based pairing after it.
                conversation.variantMessages = appendPayloadVariants(conversation, payload, entries, exportedEntries, format, doc);
            } else {
                const available = payloadVariantMessages(payload, entries).length;
                conversation.variantMessages = 0;
                conversation.availableVariants = available;
                if (available > 0) {
                    console.info(`[Chat Exporter] This conversation has ${available} earlier version(s) of regenerated or edited turns. They are not in the export; pass includeVariants: true to include them.`);
                }
            }

            return conversation;
        }

        async function enrichChatGptConversation(conversation, doc, format, options) {
            if (conversation.provider !== 'chatgpt') return conversation;

            const win = getWindow(doc);
            const outerDeadline = options.metadataDeadline ?? Infinity;
            // One auth state for the whole pass: the conversation read discovers
            // the working token and account, and every file download reuses them.
            // The stored conversation gets the primary read's budget — it is what
            // proves the sweep complete and fills its holes, and a long one is
            // megabytes (issue #41). Only what follows it is optional and short.
            const enrichmentOptions = {
                ...options,
                metadataDeadline: Math.min(outerDeadline, now(win) +
                    (options.conversationMaxDuration ?? options.metadataMaxDuration ?? CONVERSATION_MAX_DURATION)),
                chatGptAuth: options.chatGptAuth || createChatGptAuth(options)
            };
            // The payload-first path may already have fetched (or failed to fetch)
            // this. Asking twice costs a second request and a second round of
            // console noise for the same answer.
            const payload = 'chatGptPayload' in options
                ? options.chatGptPayload
                : await fetchChatGptPayload(doc, enrichmentOptions);
            enrichmentOptions.metadataDeadline = Math.min(outerDeadline,
                now(win) + (options.metadataMaxDuration ?? METADATA_MAX_DURATION));
            if (!payload) {
                conversation.metadataStatus = 'unavailable';
                return conversation;
            }

            const activeEntries = activePayloadMessages(payload);
            if (activeEntries.length === 0) {
                conversation.metadataStatus = 'invalid';
                conversation.invalidPayload = true;
                return conversation;
            }
            const entries = await hydrateDeepResearchEntries(activeEntries, doc, enrichmentOptions);
            conversation.unfinishedMessages = hasUnfinishedPayloadMessages(entries);
            conversation.unresolvedReports = entries.unresolvedReports || 0;
            const { matches, represented } = payloadMessageMatches(conversation, entries);
            const recaps = payloadReasoningRecaps(entries);
            const imageBudget = options.imageBudget;

            // Compare identities, not counts: duplicate DOM representations must
            // not obscure whether each payload turn actually reached the export.
            const mainEntries = pagePayloadMessages(entries);
            const expectedEntries = mainEntries.filter(isRenderablePayloadEntry);
            conversation.expectedMessages = expectedEntries.length;
            const fromSweep = options.fromSweep === true;
            if (fromSweep) {
                conversation.unreachedMessages = expectedEntries.filter(entry => !represented.has(entry)).length;
            }

            // A virtualizer can end a sweep anywhere, and a message the sweep never
            // reached is simply absent from the DOM — there is nothing left to
            // re-read. The payload holds its text, so rather than report a hole,
            // fill it. The DOM stays the source for everything it did capture,
            // because it carries formatting the payload's raw parts do not.
            // Alternate versions the reader replaced. Appended after the message
            // that superseded them, clearly labelled, so the conversation still
            // reads in order.
            if (options.includeVariants === true) {
                conversation.variantMessages = appendPayloadVariants(conversation, payload, entries, matches, format, doc);
                if (conversation.variantMessages > 0) {
                    console.log(`[Chat Exporter] ${conversation.variantMessages} earlier version(s) of edited or regenerated turns were included.`);
                }
            } else {
                const available = payloadVariantMessages(payload, entries).length;
                conversation.variantMessages = 0;
                conversation.availableVariants = available;
                if (available > 0) {
                    console.info(`[Chat Exporter] This conversation has ${available} earlier version(s) of regenerated or edited turns. They are not in the export; pass includeVariants: true to include them.`);
                }
            }

            if (options.recoverMissing !== false && fromSweep) {
                const aligned = alignWithPayload(conversation, mainEntries, matches, represented, format, doc);
                conversation.recoveredMessages = aligned.recovered;
                if (aligned.recovered > 0) {
                    conversation.unreachedMessages = Math.max(0, (conversation.unreachedMessages || 0) - aligned.recovered);
                    console.log(`[Chat Exporter] ${aligned.recovered} message(s) the scroll sweep could not reach were recovered from ChatGPT's own record of this conversation.`);
                }
                if (aligned.reordered > 0) {
                    console.log(`[Chat Exporter] ${aligned.reordered} message(s) were put back into conversation order using ChatGPT's own record.`);
                }
            }

            // A reply interrupted before any text was saved shows nothing on the
            // page, so the export read as two prompts in a row. Say so where the
            // reply belongs, as the Markdown export does — unless the page shows a
            // reply of its own there.
            const unsavedReplies = interruptedWithoutReply(entries, mainPayloadMessages(entries, true));
            if (unsavedReplies.size > 0) {
                const messageOfEntry = new Map(Array.from(matches.entries(), ([message, entry]) => [entry, message]));
                unsavedReplies.forEach((reply, prompt) => {
                    const at = conversation.messages.indexOf(messageOfEntry.get(prompt));
                    if (at < 0 || conversation.messages[at + 1]?.senderType === 'assistant') return;
                    const standIn = payloadMessageToExport(reply, conversation.providerLabel, format, doc, { allowEmpty: true });
                    standIn.content = format === 'markdown' ? `*${UNSAVED_REPLY_NOTE}*` : `<p><em>${sanitizeHtml(UNSAVED_REPLY_NOTE)}</em></p>`;
                    conversation.messages.splice(at + 1, 0, standIn);
                });
                conversation.messages.forEach((message, index) => { message.index = index; });
            }

            const images = Array.from(matches.values()).reduce((count, entry) =>
                count + payloadAttachmentDescriptors(payloadRenderableMessage(entry.message))
                    .filter(descriptor => descriptor.kind === 'image').length, 0);
            const imageOptions = { ...enrichmentOptions, metadataDeadline: attachmentDeadline(doc, options, images, outerDeadline) };

            for (const [message, entry] of matches.entries()) {
                const nativeMessage = payloadRenderableMessage(entry.message);
                if (!message.timestamp) {
                    const iso = timestampIso(nativeMessage.create_time);
                    if (iso) {
                        message.timestampIso = iso;
                        message.timestamp = formatMessageTimestamp(iso, doc);
                    }
                }

                const descriptors = payloadAttachmentDescriptors(nativeMessage);
                if (descriptors.length > 0) message.attachments = descriptors;
                // The page already shows an upload's image in its turn; the stored
                // copy is added only for images the page did not embed, or the
                // export carried each upload twice.
                let shownOnPage = message.source ? 0 : embeddedPageImageCount(message.content, format);
                if (options.archive) {
                    preserveInterfaceDownloads(message, entry.message);
                    const page = options.archive.get(message)?.descriptors || [];
                    // Two files can share a name. Match the page ID to either
                    // stored ID and prefer an identified card over a name alone.
                    const stored = descriptors.filter(item => (item.kind !== 'image' || shownOnPage-- <= 0) &&
                        (item.fileId || !page.some(card => card.fileId && card.name === item.name)));
                    const extra = page.filter(card => !descriptors.some(item => card.fileId
                        ? card.fileId === item.fileId || card.fileId === item.libraryFileId
                        : card.name === item.name));
                    options.archive.set(message, archiveRecord(entry, [...stored, ...extra]));
                }

                for (const descriptor of options.archive ? [] : descriptors) {
                    const name = descriptor.name || (descriptor.kind === 'image' ? 'Image attachment' : 'File attachment');

                    if (descriptor.kind === 'image') {
                        if (shownOnPage > 0) {
                            shownOnPage--;
                            continue;
                        }
                        let embedded = null;
                        if (attachmentRequestTimeout(doc, imageOptions) > 0 && imageBudget.remaining > 0) {
                            embedded = await fetchEmbeddedImage(doc, descriptor, { ...imageOptions, maxEmbeddedImageBytes: Math.min(imageBudget.perImage, imageBudget.remaining) });
                        }
                        if (embedded) {
                            imageBudget.remaining -= embedded.size;
                            const markdown = `![${escapeMarkdownLinkText(name)}](${embedded.dataUrl})`;
                            const html = `<figure class="embedded-image"><img class="exported-media" src="${sanitizeHtml(embedded.dataUrl)}" alt="${sanitizeHtml(name)}"><figcaption>${sanitizeHtml(name)}</figcaption></figure>`;
                            appendMessageEnrichment(message, format === 'markdown' ? markdown : null, html, name);
                        } else {
                            const label = `[Image: ${name}]`;
                            const html = `<span class="media-placeholder">${sanitizeHtml(label)}</span>`;
                            appendMessageEnrichment(message, format === 'markdown' ? label : null, html, name);
                        }
                        continue;
                    }

                    if (descriptor.kind === 'sandbox') {
                        const href = `sandbox:${descriptor.sandboxPath}`;
                        const markdown = `[File: ${escapeMarkdownLinkText(name)}](${escapeMarkdownUrl(href)})`;
                        const html = `<a class="card-placeholder" href="${sanitizeHtml(href)}">${sanitizeHtml(`[File: ${name}]`)}</a>`;
                        appendMessageEnrichment(message, format === 'markdown' ? markdown : null, html, descriptor.sandboxPath);
                        continue;
                    }

                    const label = `[File: ${name}]`;
                    const html = `<span class="card-placeholder">${sanitizeHtml(label)}</span>`;
                    appendMessageEnrichment(message, format === 'markdown' ? label : null, html, name);
                }

                if (message.senderType === 'assistant' && isInterruptedPayloadMessage(entry)) {
                    appendMessageEnrichment(message, format === 'markdown' ? `*${INTERRUPTED_NOTE}*` : null,
                        `<p><em>${sanitizeHtml(INTERRUPTED_NOTE)}</em></p>`, INTERRUPTED_NOTE);
                }

                const nativeId = String(nativeMessage.id || entry.nodeId);
                const recap = recaps.get(nativeId);
                if (options.includeReasoning !== false) prependReasoning(message, recap, format);
            }

            conversation.metadataStatus = 'enriched';
            return conversation;
        }

        // Keep diagnostics separate from the returned transcript and archive.
        // The turn IDs only serve as keys for matching evidence during this pass.
        const widgetObservations = new WeakMap();
        const conversationStats = new WeakMap();
        function widgetStats(options) {
            const stats = { widgets: 0, controls: 0, unknown: 0, unresolved: 0 };
            widgetObservations.set(stats, { turns: new Map(), remaining: options.debugWidgets === true ? 2400 : 480 });
            return stats;
        }

        function observeStoredWidget(stats, id, source, position) {
            const turn = observedTurn(stats, id);
            if (!turn) return;
            turn.source = widgetSourceShape(source);
            if (Number.isSafeInteger(position) && position > 0) turn.position = position;
        }

        function observeWidgetPlaceholder(stats, id, scope, failed = false) {
            const turn = observedTurn(stats, id);
            if (!turn || turn.failure) return;
            if (failed) turn.failure = 'Widget capture failed.';
            if (turn.placeholder) return;
            const root = scope?.querySelector(WIDGET_SELECTOR);
            turn.reached = true;
            if (root) turn.placeholder = widgetDomShape(root, widgetObservations.get(stats));
        }

        function observedTurn(stats, id) {
            const scan = widgetObservations.get(stats);
            if (!scan || !id) return null;
            if (!scan.turns.has(id)) {
                if (scan.turns.size >= 64) return null;
                scan.turns.set(id, { samples: [] });
            }
            return scan.turns.get(id);
        }

        function widgetSourceShape(source) {
            return Array.from(String(source).slice(0, 32000).matchAll(/<(\/?)([A-Za-z0-9-]+)\b/g),
                ([, close, tag]) => '<' + close + (DIL_COMPONENTS.has(tag) ? tag : 'unknown') + '>').slice(0, 120).join('');
        }

        // Fixtures are built from a fixed vocabulary. Copying outerHTML and
        // deleting known bad attributes would miss private custom attributes,
        // form properties, CSS URLs and data embedded in unknown components.
        const diagnosticTag = /^(?:div|section|p|span|strong|b|em|i|a|button|input|label|select|option|ol|ul|li|br|hr|picture|source|img|canvas|svg|title|desc|text|table|thead|tbody|tr|th|td|meter|h[1-6]|pre|code)$/;
        const diagnosticSamples = new WeakMap();

        function widgetKind(node) {
            const name = node.getAttribute('data-d-component');
            return WIDGET_LAYOUTS.has(name) || /^(?:box|image|label|text|input|svg|slider|divider|icon|list-item|title|spacer)$/.test(name)
                ? name : 'unknown';
        }

        function widgetDomShape(root, scan) {
            function visit(node, depth) {
                if (--scan.remaining < 0 || depth > 32) return '[sample limit]';
                if (node.nodeType === 3) return node.nodeValue.trim() ? 'xxx' : ' ';
                if (node.nodeType !== 1 || node.matches('script, style, template, iframe, textarea, object, embed, [hidden], [aria-hidden="true"], [contenteditable], [data-chat-exporter-ui]')) return '';
                const tag = diagnosticTag.test(node.localName) ? node.localName : 'div';
                const attrs = [];
                if (node.hasAttribute('data-d-component')) attrs.push('data-d-component="' + widgetKind(node) + '"');
                const role = node.getAttribute('role');
                if (/^(?:button|checkbox|switch|radio|slider|img|list|listitem|tab)$/.test(role)) attrs.push('role="' + role + '"');
                for (const name of ['aria-checked', 'aria-pressed', 'aria-selected', 'aria-expanded']) {
                    const value = node.getAttribute(name);
                    if (/^(?:true|false|mixed)$/.test(value)) attrs.push(name + '="' + value + '"');
                }
                for (const name of ['alt', 'aria-label', 'aria-valuetext']) {
                    if (node.hasAttribute(name)) attrs.push(name + '="xxx"');
                }
                if (node.hasAttribute('data-mark')) attrs.push('data-mark');
                if (tag === 'input') {
                    if (!/^(?:number|range|date|month|time|week|radio|checkbox|text)$/.test(node.type) ||
                        /password|one-time-code|cc-/i.test(node.autocomplete)) return '';
                    attrs.push('type="' + node.type + '"');
                }
                if (tag === 'img' || tag === 'source') {
                    if (node.hasAttribute('src') || node.hasAttribute('srcset')) attrs.push('data-source="present"');
                    if (node.getAttribute('loading') === 'lazy') attrs.push('loading="lazy"');
                }
                let html = '<' + [tag, ...attrs].join(' ') + '>';
                if (/^(?:img|input|br|hr|source)$/.test(tag)) return html;
                for (const child of node.childNodes) {
                    html += visit(child, depth + 1);
                    if (scan.remaining <= 0) break;
                }
                return html + '</' + tag + '>';
            }
            return visit(root, 0);
        }

        function observeRenderedWidgets(stats, id, roots, clone, widgetsOnly) {
            const scan = widgetObservations.get(stats);
            if (!scan) return;
            const turn = observedTurn(stats, id || Symbol());
            if (!turn) return;
            if (scan.remaining <= 0) {
                if (!turn.samples.length) turn.truncated = true;
                return;
            }
            delete turn.failure;
            delete turn.output;
            turn.samples = [];
            for (const node of roots) {
                if (scan.remaining <= 0 || turn.samples.length >= 16) break;
                const sample = { kind: widgetKind(node), markup: widgetDomShape(node, scan) };
                turn.samples.push(sample);
                diagnosticSamples.set(node, sample);
            }
            // A root replaced by a table, slider or button no longer reaches the
            // serializer. Keep the masked combined output only for isolated
            // widget turns, never mixed replies containing unrelated prose.
            if (widgetsOnly || (roots.length === 1 && Array.from(clone.childNodes).every(node =>
                node.nodeType === 3 ? !node.nodeValue.trim() : roots[0] === node))) {
                diagnosticSamples.set(clone, turn);
            }
        }

        // Observe the actual serialization of the widget node without rerunning
        // extraction, changing the transcript, or including its sibling messages.
        function observeWidgetOutput(node, output, replacements, format) {
            const sample = diagnosticSamples.get(node);
            if (!sample) return;
            if (sample.samples?.every(item => item.output)) return;
            let text = output.slice(0, 4096);
            if (text.includes(MARKER_PREFIX) && replacements) {
                // Keep binary data and large generated tables out of diagnostics.
                for (const { marker, value } of replacements) {
                    if (text.includes(marker)) text = text.replaceAll(marker, () => value.slice(0, 4096)).slice(0, 4096);
                    if (!text.includes(MARKER_PREFIX)) break;
                }
            }
            if (format === 'markdown') {
                // Rebuild layout from a closed set of tokens. Even punctuation
                // used in free text, control values and URLs must stay private.
                sample.output = text.trim().split('\n').map(line => {
                    line = line.trim();
                    if (!line) return '';
                    if (/^\|.*\|$/.test(line)) return '|' + line.slice(1, -1).split('|')
                        .slice(0, 30).map(cell => /^:?-{2,}:?$/.test(cell.trim()) ? ' --- ' : ' xxx ').join('|') + '|';
                    if (/!\[.*\]\(/.test(line)) return '![xxx](xxx)';
                    if (/\[.*\]\(/.test(line)) return '[xxx](xxx)';
                    if (/^[-*] /.test(line)) return '- xxx';
                    if (/^#{1,6} /.test(line)) return '# xxx';
                    if (line.includes('**')) return '**xxx**';
                    return 'xxx';
                }).join('\n');
            } else {
                sample.output = text.split(/(<[^<>]*>)/g).map((part, i) => {
                    if (i % 2 === 0) return part.trim() ? 'xxx' : '';
                    const tag = /^<(\/?)([a-z0-9]+)\b/.exec(part);
                    return tag && diagnosticTag.test(tag[2]) ? '<' + tag[1] + tag[2] + '>' : '';
                }).join('');
            }
        }

        function widgetReport(conversation, format, options) {
            const stats = conversationStats.get(conversation);
            const scan = widgetObservations.get(stats);
            if (!scan) return null;
            widgetObservations.delete(stats);
            const missing = conversation.unresolvedWidgets || stats.unresolved || 0;
            if (options.debugWidgets !== true && !missing && !stats.missingImages && !stats.linkedImages) return null;

            const mode = ['zip', 'html', 'pdf', 'markdown'].includes(format) ? format : 'other';
            const evidence = conversation.widgetScanEvidence;
            const turns = Array.from(scan.turns.values());
            const lines = [
                'Widget diagnostic report',
                'Chat Exporter ' + ENGINE_VERSION + ' · ' + mode,
                'Fixture redaction: enabled',
                'Messages exported: ' + conversation.messages.length + (conversation.expectedMessages ? ' of ' + conversation.expectedMessages : ''),
                'Turns not reached: ' + (conversation.unreachedMessages || 0) + ' · Missed: ' + (conversation.missedMessages || 0) +
                    ' · Reports unavailable: ' + (conversation.unresolvedReports || 0) +
                    ' · Unfinished response: ' + (conversation.unfinishedMessages ? 'yes' : 'no'),
                'Scroll scan: ' + (options.scroll === false ? 'disabled' : 'enabled'),
                'Widgets observed: ' + stats.widgets + (scan.remaining > 0 && turns.length < 64 ?
                    ' in ' + turns.filter(turn => turn.samples.length).length + ' turn(s)' : '') +
                    ' · Unknown: ' + stats.unknown + ' · Controls: ' + stats.controls,
                'Missing widget snapshots: ' + missing,
                'Images unavailable: ' + (stats.missingImages || 0) + ' · Linked only: ' + (stats.linkedImages || 0) +
                    ' · Late sources: ' + (stats.lateSources || 0)
            ];
            if (evidence && [evidence.widgetRetrySteps, evidence.directlyRevisitedWidgets, evidence.widgetLoadingWaits].every(Number.isSafeInteger)) {
                lines.push('Widget retries: ' + evidence.widgetRetrySteps + ' · Direct revisits: ' +
                    evidence.directlyRevisitedWidgets + ' · Loading waits: ' + evidence.widgetLoadingWaits);
            }
            const sections = [];
            let ordinal = 0;
            for (const turn of turns) {
                const label = 'Widget turn ' + (++ordinal) + (turn.position ? ' (exported message ' + turn.position + ')' : '');
                const names = turn.samples.map(sample => sample.kind);
                const status = turn.failure || (turn.truncated ? 'Sample size limit reached.' :
                    turn.placeholder ? 'Widget did not finish rendering.' :
                    turn.reached ? 'No widget was visible.' : 'Matching turn was not reached.');
                lines.push(label + ' · ' + (turn.failure || names.join(', ') || status));
                const features = new Set();
                for (const sample of turn.samples) {
                    if (sample.markup.includes('<input ')) features.add('Input field');
                    if (sample.markup.includes('<img')) features.add('Image');
                    if (sample.markup.includes('<svg')) features.add('SVG graphic');
                    if (sample.markup.includes('role="slider"')) features.add('Slider');
                    if (sample.output?.includes('| --- ') || sample.output?.includes('<table>')) features.add('Table output');
                    if (sample.output?.includes('<meter>')) features.add('Chart bars');
                }
                if (features.size) lines.push('  ' + Array.from(features).join(' · '));
                const detail = ['<section><h2>' + label + '</h2>'];
                if (turn.source) detail.push('<h3>Stored widget source (structure only)</h3><pre>' + sanitizeHtml(turn.source) + '</pre>');
                if (!turn.samples.length) {
                    detail.push('<h3>Capture status</h3><pre>' + sanitizeHtml(turn.placeholder || status) + '</pre>');
                }
                for (const sample of turn.samples) {
                    detail.push('<article><h3>' + sample.kind + '</h3><div class="pair"><div><h4>Widget DOM</h4><pre>' +
                        sanitizeHtml(sample.markup) + '</pre></div><div><h4>Widget output</h4><pre>' +
                        sanitizeHtml(sample.output || 'No separate widget fragment.') + '</pre></div></div></article>');
                }
                if (turn.output) detail.push('<h3>Combined widget output</h3><pre>' + sanitizeHtml(turn.output) + '</pre>');
                sections.push(detail.join('\n') + '</section>');
            }
            if (scan.remaining <= 0 || scan.turns.size >= 64) lines.push('Structural samples limited for size.');
            const report = lines.join('\n');
            const fixture = [
                '<!doctype html><html lang="en"><head><meta charset="utf-8">',
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">',
                '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Redacted widget fixture</title>',
                '<style>body{font:16px/1.5 system-ui;max-width:70rem;margin:auto;padding:1.5rem;color:#182832}',
                '.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr));gap:1rem}',
                'pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f5f7;padding:1rem}h4{margin:0}</style></head><body>',
                '<h1>Redacted widget fixture</h1><p>Compare the captured structure with the exported markup. Text, URLs, identifiers, media and input values are omitted.</p>',
                '<pre>' + sanitizeHtml(report) + '</pre>', ...sections, '</body></html>'
            ].join('\n');
            return { report, fixture };
        }

        function showWidgetReport(doc, debug, incomplete) {
            doc.querySelector('[data-chat-exporter-ui="diagnostics"]')?.remove();
            const dialog = doc.createElement('dialog');
            dialog.setAttribute('data-chat-exporter-ui', 'diagnostics');
            dialog.setAttribute('aria-label', 'Widget diagnostic report');
            dialog.style.cssText = 'position:fixed;inset:0;z-index:2147483647;margin:auto;width:min(34rem,90vw);max-height:85vh;overflow:auto;box-sizing:border-box;padding:22px;border:1px solid #80919766;border-radius:16px;background:Canvas;color:CanvasText;font:14px/1.5 system-ui;box-shadow:0 10px 50px #0003';
            const add = (tag, text) => {
                const el = doc.createElement(tag);
                el.textContent = text;
                dialog.appendChild(el);
                return el;
            };
            add('h2', 'Widget diagnostic report').style.cssText = 'font-weight:650;font-size:19px;margin:0 0 8px';
            if (incomplete) add('p', 'Some content could not be captured. Let the reply finish, then retry with the chat in front.');
            const report = add('textarea', debug.report);
            report.readOnly = true;
            report.rows = 7;
            report.setAttribute('aria-label', 'Diagnostic details');
            report.style.cssText = 'display:block;font:13px/1.5 monospace;width:100%;box-sizing:border-box;margin:12px 0;padding:10px;border-radius:8px;border:1px solid #80919766;color:inherit;background:transparent';
            add('p', 'The optional fixture contains redacted structure only. Review it before sharing. Nothing is sent automatically.');
            const button = (label, action) => {
                const item = add('button', label);
                item.type = 'button';
                item.style.cssText = 'font:inherit;border:1px solid #80919777;padding:7px 10px;margin:12px 6px 0 0;border-radius:8px;cursor:pointer;background:transparent;color:inherit';
                item.addEventListener('click', action);
                return item;
            };
            const copy = button('Copy report', async () => {
                try {
                    await doc.defaultView.navigator.clipboard.writeText(debug.report);
                    copy.textContent = 'Copied';
                } catch {
                    report.focus();
                    report.select();
                    copy.textContent = 'Selected for manual copy';
                }
            });
            button('Download redacted HTML fixture', () => {
                downloadFile(doc, debug.fixture, 'chat-exporter-widget-debug.html', 'text/html;charset=utf-8');
            });
            button('Close', () => dialog.remove());
            dialog.addEventListener('cancel', () => dialog.remove());
            dialog.addEventListener('keydown', event => {
                if (event.key === 'Escape') dialog.remove();
            });
            doc.body.appendChild(dialog);
            if (typeof dialog.showModal === 'function') dialog.showModal();
            else dialog.setAttribute('open', '');
        }

        function extractConversation(options = {}) {
            options = { ...options, widgetStats: widgetStats(options) };
            const doc = resolveDocument(options.document);
            const provider = providerFor(options.provider, doc);
            const format = options.format || 'markdown';
            const state = { seen: new Set(), messages: [], container: null, imageBudget: createImageBudget(options), widgetStats: options.widgetStats };

            findMessages(doc, provider).forEach(messageElement => captureMessage(state, messageElement, provider, format));

            // A single pass reads the DOM in document order already; drop the
            // ordering key so the message shape stays the same.
            state.messages.forEach(message => {
                delete message.order;
                delete message.providerMessageId;
            });

            return buildConversation(doc, provider, options, state.messages);
        }

        // ─── Virtualized (lazy-loaded) conversations ─────────────────────────────
        // ChatGPT windows long conversations: messages scrolled out of view are
        // removed from the DOM entirely, so a single findMessages pass exports only
        // the visible fragment (issues #28, #29). The async path below sweeps the
        // scroll container from top to bottom, capturing and serializing each
        // message while its DOM nodes exist.

        // Where a scroller's top and bottom are. ChatGPT's signed-in transcript
        // scrolls a flex-direction: column-reverse container: it opens on the
        // newest message, scrollTop 0 is the *bottom*, and older history sits at
        // negative offsets. A sweep that pinned itself to scrollTop 0 started at
        // the end and had nowhere left to go (verified live 2026-09-27).
        function scrollRange(scroller) {
            const travel = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            let reversed = scroller.scrollTop < 0;
            if (!reversed) {
                try {
                    reversed = getWindow(scroller.ownerDocument)?.getComputedStyle?.(scroller)?.flexDirection === 'column-reverse';
                } catch (error) {
                    // Without computed style, the sign of scrollTop is the only clue.
                }
            }
            return reversed ? { top: -travel, bottom: 0, travel, reversed } : { top: 0, bottom: travel, travel, reversed };
        }

        // How much of the conversation a sweep has covered: from the top going
        // down, from the newest message going up.
        function sweepPercent(scroller, upward = false) {
            const range = scrollRange(scroller);
            const covered = upward ? range.bottom - scroller.scrollTop : scroller.scrollTop - range.top;
            return Math.min(99, Math.max(0, Math.round((covered / Math.max(1, range.travel)) * 100)));
        }

        function findScrollContainer(doc, provider, mounted = findMessages(doc, provider)) {
            const win = getWindow(doc);
            const root = doc.scrollingElement || doc.documentElement;
            const chat = provider.id === 'chatgpt';
            // A pinned preview may precede the transcript, and one answer can
            // have its own scrollbox. Count turns under each ancestor before
            // reading layout, so shared ancestors are measured only once.
            const counts = new Map();
            for (const turn of mounted) {
                for (let node = turn.parentElement; node && node !== root && node !== doc.documentElement; node = node.parentElement) {
                    counts.set(node, (counts.get(node) || 0) + 1);
                }
            }
            // During a remount the timeline itself can be the only clue.
            const timelines = new Set(chat ? queryAll(doc, '[data-app-action-timeline-scroll]') : []);
            for (const node of timelines) {
                if (!counts.has(node)) counts.set(node, 0);
            }

            let best = null;
            let hidden = null;
            for (const [node, count] of counts) {
                const marked = timelines.has(node);
                const height = node.clientHeight;
                if (height <= 0 || node.scrollHeight - height <= (marked ? 0 : 10)) continue;
                let overflow = '';
                try {
                    const style = win?.getComputedStyle?.(node);
                    overflow = style?.overflowY || style?.overflow || '';
                } catch (error) {
                    // Dimensions still give a useful fallback without styles.
                }
                // Hidden overflow permits programmatic scrolling, unlike clip.
                // An unmarked hidden wrapper can also be a layout boundary, so
                // prefer ordinary scrollers, including the document, over it.
                if (chat && overflow === 'hidden' && !marked) {
                    if (!hidden || count > counts.get(hidden)) hidden = node;
                    continue;
                }
                if (overflow && !['auto', 'scroll', 'overlay'].includes(overflow) && !(marked && overflow === 'hidden')) continue;
                if (!best || count > counts.get(best) || (count === counts.get(best) && marked && !timelines.has(best))) best = node;
            }
            if (best) return best;
            return root && root.scrollHeight > root.clientHeight + 10 ? root : hidden;
        }

        // Wait for the provider to finish mounting whatever the scroll revealed,
        // instead of sleeping a fixed guess. Resolves as soon as the container has
        // been quiet for `quiet` ms, and never waits longer than the old fixed
        // delay — so this can only be faster, never less thorough. Falls back to
        // the plain sleep where MutationObserver is unavailable.
        function awaitRenderSettled(doc, container, maxWait, quiet) {
            const win = getWindow(doc);
            const setTimer = win?.setTimeout?.bind(win) || setTimeout;
            const clearTimer = win?.clearTimeout?.bind(win) || clearTimeout;
            const ObserverCtor = win?.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);

            if (typeof ObserverCtor !== 'function' || !container || typeof container.isConnected !== 'boolean') {
                return new Promise(resolve => setTimer(resolve, maxWait));
            }

            return new Promise(resolve => {
                let quietTimer = null;
                let settled = false;
                const observer = new ObserverCtor(() => {
                    clearTimer(quietTimer);
                    quietTimer = setTimer(finish, quiet);
                });

                function finish() {
                    if (settled) return;
                    settled = true;
                    clearTimer(quietTimer);
                    clearTimer(ceiling);
                    try {
                        observer.disconnect();
                    } catch (error) {
                        // Already gone; nothing to release.
                    }
                    resolve();
                }

                const ceiling = setTimer(finish, maxWait);
                try {
                    observer.observe(container, { childList: true, subtree: true, characterData: true });
                } catch (error) {
                    finish();
                    return;
                }
                // Nothing mounting at all still costs one quiet interval, not a
                // full delay.
                quietTimer = setTimer(finish, quiet);
            });
        }

        // An answer still being written would be exported half-finished. Rather
        // than hunt for a "stop generating" button — a test id that changes with
        // every redesign — watch whether the newest message is still growing.
        async function awaitStreamingSettled(doc, provider, wait, outOfTime) {
            const sample = () => {
                const messages = findMessages(doc, provider);
                const last = messages[messages.length - 1];
                return last ? normalizeWhitespace(last.textContent).length : 0;
            };

            let previous = sample();
            await wait(STREAM_SETTLE_INTERVAL);
            if (sample() === previous) return true;

            console.log('[Chat Exporter] The answer is still being written — waiting for it to finish before exporting.');
            let stable = 0;
            while (stable < 2 && !outOfTime()) {
                previous = sample();
                await wait(STREAM_SETTLE_INTERVAL);
                stable = sample() === previous ? stable + 1 : 0;
            }
            return stable >= 2;
        }

        // Content is not identity: repeated prompts and replies are real turns.
        // Stable provider/turn ids collapse duplicate representations. Without an
        // id, use scroller position when measurable; otherwise retain distinct
        // DOM nodes rather than guessing from a text prefix.
        function messageKey(element, provider, container = null) {
            const id = providerMessageId(element, provider);
            if (id) return `id:${id}`;
            const scope = messageScope(element, provider);
            const testId = scope?.getAttribute?.('data-testid') || scope?.getAttribute?.('data-test-id') || '';
            if (/^conversation-turn-\d+$/.test(testId)) return `turn:${testId}`;
            if (container && scope?.getBoundingClientRect?.().height > 0) {
                return `position:${conversationOffset(element, container, provider)}:${scope.tagName}:${identifySender(element, 0, provider).sender}`;
            }
            return scope || element;
        }

        // Markdown from ChatGPT reads the payload first; everything else, and every
        // failure, falls through to the DOM sweep below unchanged.
        function canUsePayloadSource(doc, provider, format, options) {
            if (options.sourceFromPayload === false) return false;
            if (options.chatGptMetadata === false) return false;
            if (provider.id !== 'chatgpt') return false;
            if (format !== 'markdown') return false;
            // A shared link or temporary chat has no stored conversation to read.
            return Boolean(chatGptConversationId(doc));
        }

        async function extractConversationFull(options = {}) {
            options = { ...options, imageBudget: { ...createImageBudget(options), deferred: new Map() }, widgetStats: widgetStats(options) };
            const doc = resolveDocument(options.document);
            const provider = providerFor(options.provider, doc);
            const format = options.format || 'markdown';

            if (canUsePayloadSource(doc, provider, format, options)) {
                const emit = event => emitSafely(options, event);
                try {
                    emit({ phase: 'start', provider: provider.id, messages: 0, lines: 0 });
                    emit({ phase: 'payload', messages: 0, lines: 0, percent: 10 });

                    const win = getWindow(doc);
                    const payloadOptions = {
                        ...options,
                        metadataDeadline: Math.min(options.metadataDeadline ?? Infinity,
                            now(win) + (options.conversationMaxDuration ?? options.metadataMaxDuration ?? CONVERSATION_MAX_DURATION)),
                        outerDeadline: options.metadataDeadline ?? Infinity,
                        chatGptAuth: options.chatGptAuth || createChatGptAuth(options)
                    };
                    const payload = await fetchChatGptPayload(doc, payloadOptions);
                    if (payload) {
                        // Optional reports/media get their own short budget after
                        // the primary conversation has finished downloading.
                        payloadOptions.metadataDeadline = Math.min(options.metadataDeadline ?? Infinity,
                            now(win) + (options.metadataMaxDuration ?? METADATA_MAX_DURATION));
                        emit({ phase: 'rendering', messages: 0, lines: 0, percent: 40 });
                        const conversation = await renderConversationFromPayload(payload, doc, provider, payloadOptions);
                        if (conversation) {
                            const lines = conversation.messages.reduce(
                                (total, message) => total + String(message.content).split('\n').length, 0);
                            const last = conversation.messages[conversation.messages.length - 1];
                            emit({
                                phase: 'done',
                                percent: 100,
                                messages: conversation.messages.length,
                                lines,
                                complete: conversation.complete,
                                expectedMessages: conversation.expectedMessages || 0,
                                unreachedMessages: conversation.unreachedMessages || 0,
                                unresolvedReports: conversation.unresolvedReports || 0,
                                ...conversation.widgetScanEvidence,
                                recoveredMessages: 0,
                                lastSender: last ? last.sender : '',
                                lastPreview: last ? normalizeWhitespace(last.content).slice(0, 90) : ''
                            });
                            console.log(`[Chat Exporter] Read ${conversation.messages.length} messages from ChatGPT's own record.`);
                            return conversation;
                        }
                    }
                    // Remember what we learned so the DOM path does not re-ask.
                    options = { ...options, chatGptPayload: payload || null, chatGptAuth: payloadOptions.chatGptAuth };
                    console.info('[Chat Exporter] Falling back to reading the page, which requires scrolling the whole conversation.');
                } catch (error) {
                    // Any failure here is a reason to read the page instead, never a
                    // reason to fail the export.
                    console.warn('[Chat Exporter] Could not read the stored conversation; reading the page instead.', error);
                }
            }
            return readPage(doc, provider, format, options);
        }

        async function readPage(doc, provider, format, options) {
            const scrollDelay = options.scrollDelay ?? 350;
            const renderQuiet = options.renderQuiet ?? RENDER_QUIET_INTERVAL;
            const maxScrollSteps = options.maxScrollSteps ?? DEFAULT_MAX_SCROLL_STEPS;
            const historyWait = options.historyWait ?? HISTORY_WAIT;
            const win = getWindow(doc);
            const setTimer = win?.setTimeout?.bind(win) || setTimeout;
            const wait = ms => new Promise(resolve => setTimer(resolve, ms));

            const container = options.scroll === false ? null : findScrollContainer(doc, provider);

            const emitProgress = event => emitSafely(options, event);

            const state = { seen: new Set(), messages: [], container, lines: 0, imageBudget: options.imageBudget,
                archive: options.archive, widgetStats: options.widgetStats };
            const seenKeys = new Set();
            // Turns that were on screen but had nothing to serialize yet. They are
            // the reason for the return pass below.
            const pendingKeys = new Set();
            let messageSelector = null;
            // Returns how many turns on screen are not readable yet. Only those
            // are worth a second look: a turn that never fills in — an
            // interrupted reply's empty unit — once made every later step wait
            // twice, and a live sweep took 370 ms a step.
            const capture = () => {
                messageSelector = messageSelector || resolveMessageSelector(doc, provider);
                let waiting = 0;
                findMessageCandidates(doc, messageSelector).forEach(messageElement => {
                    const key = messageKey(messageElement, provider, state.container);
                    if (seenKeys.has(key)) return;
                    // A virtualizer mounts the turn before it fills in the text, so
                    // a message seen empty must stay eligible for a later pass —
                    // marking it seen here would drop it from the export for good.
                    if (isValidMessage(messageElement, provider) && captureMessage(state, messageElement, provider, format)) {
                        seenKeys.add(key);
                        pendingKeys.delete(key);
                        return;
                    }
                    pendingKeys.add(key);
                    waiting++;
                });
                return waiting;
            };

            // An export must not be able to hang the page: every phase runs against
            // one wall-clock budget, however slow the provider is.
            // Extended, not consumed, while the tab is hidden — see awaitVisible.
            let deadline = now(win) + (options.maxDuration ?? DEFAULT_MAX_DURATION);
            const outOfTime = () => now(win) >= deadline;
            let hiddenBudget = options.maxHiddenWait ?? MAX_HIDDEN_WAIT;

            // A hidden tab gets its timers throttled and its off-screen rendering
            // suspended, so the sweep crawls and the provider may never mount the
            // turns being scrolled to. Waiting beats exporting a fragment.
            // Waiting for the reader used to be charged to the export's own clock:
            // a backgrounded tab burned the whole maxDuration doing nothing, said
            // so once, and then saved whatever happened to be mounted. The wait now
            // draws on its own budget and gives the time back, so raising
            // maxDuration no longer just buys a longer stall.
            const awaitVisible = async () => {
                if (!doc.hidden) return true;
                if (hiddenBudget <= 0) return false;

                console.warn('[Chat Exporter] This tab is in the background — bring it to the front to continue. The export clock is paused while it waits.');
                emitProgress(describe('hidden'));
                const startedHidden = now(win);
                while (doc.hidden && now(win) - startedHidden < hiddenBudget) {
                    await wait(200);
                }

                const waited = now(win) - startedHidden;
                hiddenBudget -= waited;
                // Time spent waiting on a person is not time spent exporting.
                deadline += waited;

                if (doc.hidden) {
                    console.warn(`[Chat Exporter] Still in the background after ${Math.round(waited / 1000)}s — exporting only what is currently on the page.`);
                    return false;
                }
                console.log('[Chat Exporter] Tab is back in front — resuming the sweep.');
                emitProgress(describe('resumed'));
                return true;
            };

            // Minutes of silence during a long sweep are indistinguishable from a
            // hang, which is how a working export gets abandoned.
            let lastProgress = now(win);
            const reportProgress = (scroller, upward = false) => {
                if (now(win) - lastProgress < PROGRESS_INTERVAL) return;
                lastProgress = now(win);
                console.log(`[Chat Exporter] Sweeping… ${sweepPercent(scroller, upward)}% · ${state.messages.length} messages captured so far.`);
            };

            // Wait for the newest answer to stop growing before anything is read,
            // whether or not there is a container to sweep.
            const describe = phase => {
                const last = state.messages[state.messages.length - 1];
                return {
                    phase,
                    messages: state.messages.length,
                    lines: state.lines || 0,
                    lastSender: last ? last.sender : '',
                    lastPreview: last ? normalizeWhitespace(String(last.content).replace(/<[^>]+>/g, ' ')).slice(0, 90) : ''
                };
            };

            emitProgress({ ...describe('start'), provider: provider.id });

            if (options.awaitStreaming !== false) emitProgress(describe('streaming'));
            const settled = options.awaitStreaming === false
                ? true
                : await awaitStreamingSettled(doc, provider, wait, outOfTime);

            // On temporary chats and HTML exports there is no stored-record pass
            // to wait for the first visible widget images to acquire a source.
            const lazy = queryAll(doc, 'main img[alt], [data-message-author-role] img[alt], [data-d-component] img, img[data-d-component]')
                .filter(image => !directMediaSource(image) && !image.closest('[hidden], [aria-hidden="true"]'));
            if (lazy.length && !outOfTime()) {
                const until = Math.min(deadline, now(win) + scrollDelay);
                while (now(win) < until && lazy.some(image => image.isConnected && !directMediaSource(image))) {
                    await wait(Math.min(40, until - now(win)));
                }
                incrementWidgetStat(state.widgetStats, 'lateSources', lazy.filter(image => image.closest(WIDGET_SELECTOR) && directMediaSource(image)).length);
            }
            state.imageBudget.trackPageImages = true;
            const ordinary = lazy.filter(image => !image.closest(WIDGET_SELECTOR) && image.alt && image.isConnected);
            if (ordinary.length) {
                state.imageBudget.imageReport = {
                    observed: 0, embedded: 0, unavailable: 0, sourceLinks: 0, notExported: 0,
                    lateSources: ordinary.filter(image => directMediaSource(image)).length
                };
                state.imageBudget.lazyImages = new Set(ordinary);
            }

            // Replaces a container that client-side navigation swapped out from
            // under the sweep; writes to a detached node go nowhere.
            const reattach = scroller => {
                if (scroller.isConnected !== false) return scroller;
                const replacement = findScrollContainer(doc, provider);
                if (replacement) state.container = replacement;
                return replacement;
            };

            const sweepDownward = async scroller => {
                // Pin to the top until the container stops growing so providers
                // that lazily prepend older history finish loading it. Two stable
                // rounds, because a virtualizer can pause between batches.
                let previousHeight = -1;
                let stableHeights = 0;
                let guard = 0;
                while (stableHeights < 2 && guard++ < maxScrollSteps && !outOfTime()) {
                    scroller.scrollTop = scrollRange(scroller).top;
                    // Deliberately the full delay, not the mutation-driven
                    // settle: this loop waits on a *network* fetch of older
                    // history, which produces no DOM mutation until it lands.
                    // Settling on quiet here would declare "no more history"
                    // after 60ms and start the sweep below the real top. It
                    // runs a handful of times, so it is not worth the risk.
                    await wait(scrollDelay);
                    stableHeights = scroller.scrollHeight === previousHeight ? stableHeights + 1 : 0;
                    previousHeight = scroller.scrollHeight;
                }

                capture();

                // Sweep down in overlapping steps, capturing whatever the
                // virtualizer renders at each stop. Progress is judged by messages
                // captured and by reaching the bottom — never by scrollTop alone,
                // because swapping rendered turns for shorter placeholders can drag
                // scrollTop backwards mid-sweep and would end the sweep early,
                // exporting only the fragment captured so far.
                let stalls = 0;
                guard = 0;
                while (guard++ < maxScrollSteps && !outOfTime()) {
                    await awaitVisible();
                    const current = reattach(scroller);
                    if (!current) break;
                    scroller = current;

                    const beforeTop = scroller.scrollTop;
                    const beforeCount = state.messages.length;
                    scroller.scrollTop = beforeTop + Math.max(scroller.clientHeight * 0.75, 200);
                    await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);

                    // Turns mount before their text renders. Give the ones that were
                    // not ready a moment and look again here, while they are still on
                    // screen — once the sweep moves on they are gone, and providers
                    // that snap back to the newest message make a return trip
                    // impossible.
                    if (capture() > 0 && !outOfTime()) {
                        await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                        capture();
                    }

                    reportProgress(scroller);
                    emitProgress({ ...describe('sweep'), percent: sweepPercent(scroller) });

                    if (scroller.scrollTop > beforeTop || state.messages.length > beforeCount) {
                        stalls = 0;
                        continue;
                    }
                    if (scroller.scrollTop >= scrollRange(scroller).bottom - BOTTOM_TOLERANCE) break;
                    if (++stalls >= MAX_SCROLL_STALLS) break;
                }

                // However the sweep ended — bottom reached, stalled, or out of
                // steps — finish at the bottom. A stall can end the loop
                // anywhere, and the final capture used to run at whatever
                // position that happened to be: a real conversation stalled at
                // 85% and shipped without its last two messages, which are
                // exactly the ones a reader notices are missing.
                if (!outOfTime()) {
                    scroller.scrollTop = scrollRange(scroller).bottom;
                    await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                    if (capture() > 0 && !outOfTime()) {
                        await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                    }
                }
                return scroller;
            };

            // A column-reverse transcript (signed-in ChatGPT) opens on its newest
            // message and loads older history only while the view is held at the
            // top, in batches that arrived 1-6 s apart on a real conversation
            // (verified live 2026-09-27). Pinning to the top first saw one batch
            // settle, took it for the start, and swept the newest 15 of 166
            // messages. Sweeping up from the newest message loads each batch on
            // the way, and positions measured from the bottom never move when
            // history is prepended above them.
            const awaitOlderHistory = async scroller => {
                const height = scroller.scrollHeight;
                emitProgress(describe('history'));
                let quietSince = now(win);
                while (now(win) - quietSince < historyWait && !outOfTime()) {
                    scroller.scrollTop = scrollRange(scroller).top;
                    await wait(Math.min(scrollDelay, 250));
                    if (scroller.scrollHeight !== height) return true;
                    if (doc.hidden) {
                        if (!(await awaitVisible())) return false;
                        quietSince = now(win);
                    }
                }
                return scroller.scrollHeight !== height;
            };

            const sweepUpward = async scroller => {
                scroller.scrollTop = scrollRange(scroller).bottom;
                await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                capture();

                let stalls = 0;
                let guard = 0;
                while (guard++ < maxScrollSteps && !outOfTime()) {
                    await awaitVisible();
                    const current = reattach(scroller);
                    if (!current) break;
                    scroller = current;

                    const beforeTop = scroller.scrollTop;
                    const beforeCount = state.messages.length;
                    scroller.scrollTop = beforeTop - Math.max(scroller.clientHeight * 0.75, 200);
                    await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                    if (capture() > 0 && !outOfTime()) {
                        await awaitRenderSettled(doc, scroller, scrollDelay, renderQuiet);
                        capture();
                    }

                    reportProgress(scroller, true);
                    // Coverage of what has loaded so far: it reads lower after a
                    // batch of older history lands, rather than sitting at 99%
                    // while half the conversation is still to come.
                    emitProgress({ ...describe('sweep'), percent: sweepPercent(scroller, true) });

                    if (scroller.scrollTop < beforeTop || state.messages.length > beforeCount) {
                        stalls = 0;
                        continue;
                    }
                    if (scroller.scrollTop <= scrollRange(scroller).top + BOTTOM_TOLERANCE) {
                        if (await awaitOlderHistory(scroller)) {
                            stalls = 0;
                            continue;
                        }
                        break;
                    }
                    if (++stalls >= MAX_SCROLL_STALLS) break;
                }
                return scroller;
            };

            if (container) {
                const originalTop = container.scrollTop;
                let scroller = container;

                try {
                    await awaitVisible();

                    if (scrollRange(scroller).reversed) {
                        scroller = await sweepUpward(scroller);
                    } else {
                        scroller = await sweepDownward(scroller);
                    }
                    capture();
                } finally {
                    // Whatever happened, the reader gets their scroll position back.
                    try {
                        scroller.scrollTop = originalTop;
                    } catch (error) {
                        // The container went away; nothing to restore.
                    }
                }
            } else {
                capture();
            }

            // The sweep's deadline bounds the sweep. Reading the stored conversation
            // afterwards has budgets of its own: it is what can still complete an
            // export whose sweep ran out of time (issue #41).
            const sweptInTime = !outOfTime();
            await resolveDeferredMedia(state.messages, state.imageBudget, doc, format, (done, total) => emitProgress({
                ...describe('attachments'), percent: Math.round(100 * done / total), lastPreview: `Image ${done} of ${total}`
            }));
            const conversation = buildConversation(doc, provider, options, sortByConversationOrder(state.messages, provider));
            emitProgress({ ...describe('metadata'), percent: 100 });
            try {
                await enrichChatGptConversation(conversation, doc, format, { ...options, fromSweep: true });
            } catch (error) {
                // Metadata is an enhancement over the DOM capture. A changed
                // private endpoint must never prevent the conversation export.
                console.warn('[Chat Exporter] Per-message metadata could not be added:', error);
            }

            // Turns that were on screen but never became readable, less those the
            // stored conversation has since filled in. Saying so beats handing
            // over a short file that looks complete.
            const exportedIds = new Set(conversation.messages.flatMap(message => providerIds(message.providerMessageId)));
            const missed = Array.from(pendingKeys).filter(key =>
                !(typeof key === 'string' && key.startsWith('id:') && providerIds(key.slice(3)).some(id => exportedIds.has(id)))).length;
            conversation.messages.forEach(message => {
                delete message.providerMessageId;
                if (!message.source) message.source = 'dom';
            });
            conversation.source = 'dom';
            conversation.missedMessages = missed;
            if (state.imageBudget.imageReport) {
                const report = state.imageBudget.imageReport;
                report.notExported = Math.max(0, report.observed - report.embedded - report.unavailable - report.sourceLinks);
                conversation.imageReport = { ...report };
            }
            // An export can look clean and still be short: every turn the sweep saw
            // was captured, but the sweep never reached the top. Only the payload
            // can tell us that, and it is the difference between a heuristic and
            // proof — proof that also stands in for a sweep that ran out of time.
            const unreached = conversation.unreachedMessages || 0;
            const verified = conversation.metadataStatus === 'enriched' && unreached === 0;
            conversation.complete = missed === 0 && unreached === 0 && !conversation.unresolvedReports &&
                !conversation.invalidPayload && !conversation.unfinishedMessages && settled && (sweptInTime || verified);
            if (unreached > 0) {
                console.warn(`[Chat Exporter] ${unreached} of ${conversation.expectedMessages} messages in this conversation were never reached by the scroll sweep. Raise maxDuration and keep the tab in the foreground.`);
            }
            if (!settled) {
                console.warn('[Chat Exporter] The answer was still being written when the export ran out of time; the last message may be cut off.');
            }
            emitProgress({
                ...describe('done'),
                percent: 100,
                complete: conversation.complete,
                expectedMessages: conversation.expectedMessages || 0,
                unreachedMessages: conversation.unreachedMessages || 0,
                unresolvedReports: conversation.unresolvedReports || 0,
                recoveredMessages: conversation.recoveredMessages || 0
            });
            if (!conversation.complete) {
                console.warn(`[Chat Exporter] Export may be incomplete: ${conversation.messages.length} messages captured, ${missed} turn(s) never finished rendering${sweptInTime ? '' : ', and the sweep ran out of time'}. Keep the tab in the foreground and try again.`);
            }
            return conversation;
        }

        // The tab title, minus whatever the provider stamps on it.
        function documentTitleFor(doc, provider) {
            const rawTitle = String(doc.title || '');
            return normalizeWhitespace(
                provider.documentTitleSuffix ? rawTitle.replace(provider.documentTitleSuffix, '') : rawTitle
            );
        }

        // First selector in the cascade that yields a non-generic title, if any.
        function selectorTitleFor(doc, provider) {
            for (const selector of provider.titleSelectors) {
                const title = normalizeWhitespace(doc.querySelector(selector)?.textContent);
                if (title && !provider.genericTitlePattern.test(title)) return { selector, title };
            }
            return null;
        }

        function extractConversationTitle(doc, provider) {
            const docTitle = documentTitleFor(doc, provider);
            const usableDocTitle = docTitle && !provider.genericTitlePattern.test(docTitle) ? docTitle : '';

            // A guessed selector cannot outrank a tab title the provider is known to
            // keep accurate. Gemini's cascade matched its model picker and titled a
            // conversation "Flash-Lite"; the tab said what it actually was.
            if (provider.preferDocumentTitle && usableDocTitle) return usableDocTitle;

            const selectorTitle = selectorTitleFor(doc, provider);
            if (selectorTitle) return selectorTitle.title;

            return usableDocTitle || provider.defaultTitle;
        }

        // ─── Selector health check ───────────────────────────────────────────────
        // Provider markup drifts silently: an export keeps succeeding on a fallback
        // selector until one day nothing matches and the failure reaches a user as
        // "No messages found". Reading the real page is the only way to know, so
        // this reports what each selector in the shipped cascade actually matches.
        // It is generated into selector-doctor.js from this same source, which is
        // what stops the check itself from drifting away from the exporters.

        function describeSelector(doc, provider, selector) {
            const matched = topLevelElements(queryAll(doc, selector));
            const valid = matched.filter(element => isValidMessage(element, provider)).length;
            return { selector, matched: matched.length, valid };
        }

        async function probeChatGptApi(doc, options) {
            if (providerFor(options.provider, doc).id !== 'chatgpt') return null;
            const conversationId = chatGptConversationId(doc);
            if (!conversationId) return { conversationId: '', reason: 'no-conversation-id' };

            const probeOptions = {
                ...options,
                metadataDeadline: now(getWindow(doc)) + (options.metadataMaxDuration ?? METADATA_MAX_DURATION),
                chatGptAuth: createChatGptAuth(options)
            };
            const result = await fetchChatGptJson(
                doc,
                probeOptions,
                `/backend-api/conversation/${encodeURIComponent(conversationId)}`
            );
            return {
                conversationId,
                reason: result.reason,
                tokenObtained: Boolean(probeOptions.chatGptAuth.token),
                accountScoped: Boolean(probeOptions.chatGptAuth.accountId),
                payloadMessages: result.reason === 'ok'
                    ? mainPayloadMessages(activePayloadMessages(result.body)).length
                    : 0
            };
        }

        // A long conversation can need more wall clock than the sweep is allowed,
        // and the only symptom is a short file with a warning after the fact. The
        // page itself says how far it has to scroll, so the cost is knowable up
        // front.
        function estimateSweep(container, options) {
            if (!container) return null;
            const scrollDelay = options.scrollDelay ?? 350;
            const renderQuiet = options.renderQuiet ?? RENDER_QUIET_INTERVAL;
            const budget = options.maxDuration ?? DEFAULT_MAX_DURATION;
            const step = Math.max(container.clientHeight * 0.75, 200);
            const steps = Math.ceil(Math.max(0, container.scrollHeight - container.clientHeight) / step);
            // A step costs one quiet interval when the provider renders promptly,
            // and is capped at scrollDelay when it does not — twice that for a step
            // whose turns mount late enough to need the second look.
            const bestMs = steps * renderQuiet;
            const worstMs = steps * scrollDelay * 2;
            return {
                steps,
                estimatedSeconds: Math.round(bestMs / 1000),
                worstCaseSeconds: Math.round(worstMs / 1000),
                budgetSeconds: Math.round(budget / 1000),
                // Judged on the typical cost with headroom, not the pathological
                // ceiling: a provider that never settles would blow any budget, and
                // warning about that on every long conversation is the same crying
                // wolf that got two other warnings demoted.
                fitsBudget: bestMs * 2 <= budget
            };
        }

        async function diagnose(options = {}) {
            const doc = resolveDocument(options.document);
            const provider = providerFor(options.provider, doc);
            const container = findScrollContainer(doc, provider);
            const messages = findMessages(doc, provider);

            const selectorTitle = selectorTitleFor(doc, provider);
            const documentTitle = documentTitleFor(doc, provider);
            const resolvedTitle = extractConversationTitle(doc, provider);

            const report = {
                version: ENGINE_VERSION,
                provider: provider.id,
                url: doc.defaultView?.location?.href || '',
                hidden: Boolean(doc.hidden),
                messageSelectors: provider.messageSelectors.map(selector => describeSelector(doc, provider, selector)),
                resolvedMessageSelector: resolveMessageSelector(doc, provider),
                contentSelectors: provider.contentSelectors.map(selector => ({
                    selector,
                    matched: queryAll(doc, selector).length
                })),
                turnSelector: {
                    selector: provider.turnSelector,
                    matched: queryAll(doc, provider.turnSelector).length
                },
                title: {
                    resolvedBy: resolvedTitle === selectorTitle?.title ? selectorTitle.selector : 'document.title',
                    value: resolvedTitle,
                    documentTitle,
                    rawDocumentTitle: normalizeWhitespace(doc.title),
                    selectorCandidate: selectorTitle ? `${selectorTitle.selector} => "${selectorTitle.title}"` : null
                },
                scrollContainer: container
                    ? `${container.tagName.toLowerCase()} (${container.scrollHeight}px in ${container.clientHeight}px)`
                    : 'none — single-pass export',
                sweep: estimateSweep(container, options),
                messagesFound: messages.length,
                domTimestamps: queryAll(doc, MESSAGE_TIMESTAMP_SELECTOR).length
            };

            report.api = await probeChatGptApi(doc, options);

            // A cascade that only matches on its last entry still works, and is
            // exactly what a silent drift looks like one release before it breaks.
            const winner = report.messageSelectors.findIndex(entry => entry.valid > 0);
            report.warnings = [
                report.messagesFound === 0 ? 'No messages matched any selector — the exporter would fail on this page.' : '',
                winner > 0 ? `Falling back to selector #${winner + 1} of ${report.messageSelectors.length}; earlier entries no longer match.` : '',
                // Not a warning for a provider that prefers the tab on purpose —
                // crying wolf about designed behaviour is how real warnings get
                // ignored.
                !selectorTitle && !provider.preferDocumentTitle
                    ? 'Every titleSelector missed; the title comes from the tab.' : '',
                // The failure that shipped in v0.9.4: a selector matched page chrome
                // (Gemini's model picker) and won over an accurate tab title.
                selectorTitle && documentTitle && selectorTitle.title !== documentTitle
                    ? `A title selector matched "${selectorTitle.title}" but the tab says "${documentTitle}" — one of them is page chrome.`
                    : '',
                report.api && report.api.reason !== 'ok' && report.api.reason !== 'no-conversation-id'
                    ? `Per-message metadata is unavailable here (${report.api.reason}).` : '',
                report.hidden ? 'This tab is in the background; a real export would be throttled.' : '',
                report.sweep && !report.sweep.fitsBudget
                    ? `This conversation needs about ${report.sweep.steps} scroll steps — ${report.sweep.estimatedSeconds}s at best, ${report.sweep.worstCaseSeconds}s if turns mount slowly — against a ${report.sweep.budgetSeconds}s budget. Export with a larger maxDuration, e.g. ChatExporterEngine.exportConversationFull({ provider: '${provider.id}', format: 'markdown', maxDuration: ${Math.max(120, Math.ceil(report.sweep.worstCaseSeconds * 1.5 / 30) * 30)}000 }).`
                    : '',
            ].filter(Boolean);

            // Context, not problems. Mixing the two is how a warning list stops
            // being read at all.
            report.notes = [
                report.api?.reason === 'ok' && report.api.payloadMessages > report.messagesFound
                    ? `The conversation has ${report.api.payloadMessages} messages; ${report.messagesFound} are in the page right now. A real export scrolls to reach the rest — this check does not.`
                    : '',
                report.sweep && report.sweep.fitsBudget
                    ? `About ${report.sweep.steps} scroll steps, ~${report.sweep.estimatedSeconds}s of a ${report.sweep.budgetSeconds}s budget.`
                    : ''
            ].filter(Boolean);

            return report;
        }

        function renderMarkdown(conversation) {
            const source = conversation.sourceUrl
                ? `**Source:** [${conversation.sourceLabel}](${conversation.sourceUrl})\n`
                : `**Source:** ${conversation.sourceLabel}\n`;
            const lines = [
                `# ${conversation.title}\n`,
                `**Date:** ${conversation.date}`,
                source,
                '---\n'
            ];
            if (conversation.complete === false) {
                lines.push(`> ${incompleteNotice(conversation)}\n`);
            }

            if (conversation.missingFiles) {
                lines.push(`> ${conversation.missingFiles} file(s) unavailable. See missing-files.txt in the ZIP.\n`);
            }
            conversation.messages.forEach(message => {
                const timestamp = message.timestamp ? ` · ${message.timestamp}` : '';
                lines.push(`### **${message.sender}**${timestamp}\n`, message.content, '\n---\n');
            });

            return `${lines.join('\n').trim()}\n`;
        }

        function incompleteNotice(conversation) {
            return 'Chat Exporter: this export may be incomplete.' +
                (conversation.unresolvedWidgets ? ` ${conversation.unresolvedWidgets} interactive reply snapshot(s) unavailable. Stored text retained.` : '') +
                (conversation.unresolvedReports ? ` ${conversation.unresolvedReports} Deep Research report(s) could not be recovered.` : '') +
                (conversation.invalidPayload ? ' The stored conversation branch could not be validated; only the page was captured.' : '') +
                (conversation.unfinishedMessages ? ' A response was unfinished in the stored conversation.' : '') +
                ' Compare it with the original conversation before relying on it.';
        }

        function renderHtmlDocument(conversation, options = {}) {
            const isPdf = options.format === 'pdf';
            const source = sanitizeHtml(conversation.sourceUrl);
            const sourceMarkup = source
                ? `<a href="${source}">${sanitizeHtml(conversation.sourceLabel)}</a>`
                : sanitizeHtml(conversation.sourceLabel);
            const title = sanitizeHtml(conversation.title);
            const messages = conversation.messages.map(message => {
                const senderClass = message.senderType === 'user' ? 'user' : 'assistant';
                const timestamp = message.timestamp ?
                    `<time${message.timestampIso ? ` datetime="${sanitizeHtml(message.timestampIso)}"` : ''}>${sanitizeHtml(message.timestamp)}</time>` : '';
                return `
            <div class="message ${senderClass}">
                <div class="sender"><span>${sanitizeHtml(message.sender)}</span>${timestamp}</div>
                <div class="content">${message.content}</div>
            </div>`;
            }).join('');

            const pdfInstructions = isPdf ? `
        <div class="instructions no-print">
            <h3>Convert to PDF</h3>
            <ol>
                <li>Press Ctrl+P on Windows/Linux or Cmd+P on Mac.</li>
                <li>Set Destination to Save as PDF.</li>
                <li>Choose your preferred page size.</li>
                <li>Click Save.</li>
            </ol>
            <p><em>This instruction box will not appear in the PDF.</em></p>
        </div>` : '';

            return `<!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <meta name="referrer" content="no-referrer">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <title>${title} - ${conversation.date}</title>
        <style>
            @media print {
                body { margin: 0; }
                .no-print { display: none; }
                .message { page-break-inside: avoid; }
            }
            body {
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
                max-width: 840px;
                margin: auto;
                padding: 2rem;
                background: #fff;
                color: #333;
                line-height: 1.6;
            }
            .header {
                text-align: center;
                margin-bottom: 2rem;
                padding-bottom: 1rem;
                border-bottom: 2px solid #eee;
            }
            .metadata {
                color: #666;
                font-size: 0.9rem;
            }
            .message {
                margin-bottom: 1.5rem;
                padding: 1rem;
                border-radius: 8px;
                background: #f8f9fa;
            }
            .message.user {
                background: #eaf4ff;
            }
            .sender {
                font-weight: 700;
                color: #2c3e50;
                margin-bottom: 0.5rem;
                display: flex;
                align-items: baseline;
                justify-content: space-between;
                gap: 1rem;
            }
            .sender time {
                color: #667085;
                font-size: 0.8rem;
                font-weight: 400;
            }
            .content {
                white-space: pre-wrap;
                overflow-wrap: anywhere;
            }
            .widget-grid, .widget-carousel {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr));
                gap: 0.75rem;
            }
            .widget-card, .widget-carousel-item, .widget-pressable, .widget-button {
                padding: 0.8rem;
                border: 1px solid #d6dce2;
                border-radius: 8px;
                break-inside: avoid;
            }
            .widget-caption { color: #586573; font-size: 0.9em; }
            .widget-row { display: flex; justify-content: space-between; gap: 0.5rem; }
            .exported-media {
                display: block;
                max-width: 100%;
                height: auto;
                margin: 0.75rem 0;
                border-radius: 6px;
            }
            pre {
                background: #f4f4f4;
                padding: 1rem;
                border-radius: 4px;
                overflow-x: auto;
                border-left: 4px solid #007acc;
            }
            .code-block {
                background: #282c34;
                color: #abb2bf;
                border-left: 0;
            }
            .code-block code {
                white-space: pre;
            }
            .code-language {
                color: #d7dae0;
                font-size: 12px;
                margin-bottom: 8px;
                text-transform: uppercase;
            }
            code {
                font-family: Consolas, Monaco, "Courier New", monospace;
                font-size: 0.92rem;
            }
            table {
                width: 100%;
                border-collapse: collapse;
                margin: 1rem 0;
            }
            th, td {
                border: 1px solid #d9dde3;
                padding: 0.5rem;
                text-align: left;
                vertical-align: top;
            }
            th {
                background: #eef2f7;
            }
            .instructions {
                background: #fff8dc;
                border: 1px solid #e3c565;
                border-radius: 8px;
                padding: 1rem;
                margin-bottom: 1.5rem;
            }
        </style>
    </head>
    <body>
        ${pdfInstructions}
        ${conversation.complete === false ? `<p class="instructions">${sanitizeHtml(incompleteNotice(conversation))}</p>` : ''}
        <div class="header">
            <h1>${title}</h1>
            <div class="metadata">
                <div><strong>Date:</strong> ${sanitizeHtml(conversation.date)}</div>
                <div><strong>Source:</strong> ${sourceMarkup}</div>
                <div><strong>Messages:</strong> ${conversation.messages.length}</div>
            </div>
        </div>
        <div class="conversation">${messages}
        </div>
    </body>
    </html>`;
        }

        function render(conversation, format) {
            if (format === 'markdown') return renderMarkdown(conversation);
            if (format === 'pdf') return renderHtmlDocument(conversation, { format: 'pdf' });
            if (format === 'html') return renderHtmlDocument(conversation, { format: 'html' });
            throw new Error(`Unsupported export format: ${format}`);
        }

        // The conversation title has already been through the provider's cascade
        // and suffix cleanup; reading doc.title again here reintroduced whatever
        // the provider stamps on the tab.
        function filenameFor(conversation, format) {
            const safeTitle = normalizeWhitespace(conversation.title)
                .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '')
                .slice(0, 120)
                .replace(/[. ]+$/, '');

            if (format === 'markdown') {
                return safeTitle ? `${safeTitle} (${conversation.date}).md` : `${conversation.providerLabel}_Conversation_${conversation.date}.md`;
            }

            if (format === 'pdf') {
                return safeTitle ? `${safeTitle} (${conversation.date}) - PrintToPDF.html` : `${conversation.providerLabel}_Conversation_${conversation.date}_PrintToPDF.html`;
            }

            return safeTitle ? `${safeTitle} (${conversation.date}).html` : `${conversation.providerLabel}_Conversation_${conversation.date}.html`;
        }

        function mimeFor(format) {
            return format === 'markdown' ? 'text/markdown' : 'text/html';
        }

        // Parse just an inline image destination, advancing past each label once.
        // A regex over complete image expressions can rescan megabytes after every
        // malformed opening bracket. Payloads and labels are scanned linearly here.
        function markdownImageDestination(content, offset) {
            let cursor = offset + 2;
            let depth = 1;
            while (cursor < content.length && content[cursor] !== '\n' && depth) {
                const character = content[cursor++];
                if (character === '\\') cursor++;
                else if (character === '[') depth++;
                else if (character === ']') depth--;
            }
            const result = { next: cursor };
            if (depth || content[cursor++] !== '(') return result;
            while (/\s/.test(content[cursor] || '') && cursor < content.length) cursor++;
            const angled = content[cursor] === '<';
            if (angled) cursor++;
            const start = cursor;
            const prefix = /data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/iy;
            prefix.lastIndex = cursor;
            if (!prefix.exec(content)) return result;
            cursor = prefix.lastIndex;
            while (cursor < content.length) {
                const code = content.charCodeAt(cursor);
                if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
                    (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 61 ||
                    code === 9 || code === 10 || code === 13 || code === 32) cursor++;
                else break;
            }
            let end = cursor;
            while (end > start && /\s/.test(content[end - 1])) end--;
            if (angled && content[cursor++] !== '>') return { next: cursor };
            while (/\s/.test(content[cursor] || '') && cursor < content.length) cursor++;
            if ('"\'('.includes(content[cursor] || '\0')) {
                const delimiter = content[cursor++] === '(' ? ')' : content[cursor - 1];
                while (cursor < content.length && content[cursor] !== delimiter && content[cursor] !== '\n') {
                    if (content[cursor++] === '\\') cursor++;
                }
                if (content[cursor++] !== delimiter) return { next: cursor };
                while (/\s/.test(content[cursor] || '') && cursor < content.length) cursor++;
            }
            if (content[cursor] !== ')') return { next: cursor };
            return { start, end, next: cursor + 1 };
        }

        // Keep Markdown readable and portable: image bytes belong beside the text,
        // not in a multi-megabyte data URL. Only rewrite image syntax outside code.
        function bundleMarkdownImages(content, doc, assets = {}) {
            const { images = [], bySource = new Map(), sandbox, budget } = assets;
            const win = doc ? getWindow(doc) : null;
            const decode = win?.atob?.bind(win) || (typeof atob === 'function' ? atob : null);
            if (!decode) return { content, images };

            const tokens = /^([ \t>]*(?:- +)?)(`{3,}|~{3,})([^\n]*)(?:\n|$)|(`+)|(!\[)|<(\/?)(small|pre|code)\b[^<>\n]*>|(sandbox:(?:\/\/[\w.-]+)?\/mnt\/data\/)|^([ \t]*- )/gmi;
            const html = [];
            const parts = [];
            let fence = null;
            let inlineEnd = -1;
            let listIndent = 0;
            let written = 0;
            const escaped = offset => {
                let slashes = 0;
                while (offset > 0 && content[--offset] === '\\') slashes++;
                return slashes % 2 === 1;
            };
            let token;
            while ((token = tokens.exec(content))) {
                const [, indentation, fenceRun, info, ticks, imageStart, closingTag, tag, sandboxStart, listItem] = token;
                const offset = token.index;
                if (offset < inlineEnd) continue;
                if (tag) {
                    if (!fence) {
                        if (!closingTag) html.push(tag.toLowerCase());
                        else if (html.at(-1) === tag.toLowerCase()) html.pop();
                    }
                    continue;
                }
                // Reasoning recaps are raw HTML with <br> line breaks. Their literal
                // backticks must not open a Markdown fence over subsequent turns.
                if (html.length) continue;
                if (listItem) {
                    if (!fence) listIndent = listItem.length;
                    continue;
                }
                if (fenceRun) {
                    const indent = indentation.replace(/> ?/g, '').replace(/\t/g, '    ');
                    if (!fence && indent.includes('-')) listIndent = indent.length;
                    if (indent.length <= Math.max(3, listIndent)) {
                        if (fence) {
                            if (fenceRun[0] === fence[0] && fenceRun.length >= fence.length && !info.trim()) fence = null;
                        } else if (fenceRun[0] !== '`' || !info.includes('`')) fence = fenceRun;
                    }
                    continue;
                }
                if (fence || escaped(offset)) continue;
                if (ticks) {
                    const closing = new RegExp('(?<!`)' + ticks + '(?!`)', 'g');
                    closing.lastIndex = offset + ticks.length;
                    const end = closing.exec(content);
                    const paragraphEnd = content.indexOf('\n\n', offset);
                    if (end && (paragraphEnd < 0 || end.index < paragraphEnd)) inlineEnd = end.index + ticks.length;
                    continue;
                }
                // Generated files use Markdown links (including image links).
                // Don't download paths merely quoted in examples or code.
                if (sandboxStart && sandbox) {
                    const angled = content[offset - 1] === '<';
                    const open = offset - (angled ? 1 : 0);
                    if (!content.startsWith('](', open - 2)) {
                        // A raw generated path may appear in prose with no link label.
                        if (offset && !/[\s<]/.test(content[offset - 1])) continue;
                        let end = tokens.lastIndex;
                        while (end < content.length && !/[\s)\]"'<>`]/.test(content[end])) end++;
                        while (end > tokens.lastIndex && '.,;:!?*'.includes(content[end - 1])) end--;
                        if (end === tokens.lastIndex || (angled && content[end] !== '>')) continue;
                        const href = content.slice(offset, end);
                        const label = escapeMarkdownLinkText(sandboxDescriptor(href).name);
                        parts.push(content.slice(written, open), `[${label}](${sandbox(href)})`);
                        tokens.lastIndex = written = end + (angled ? 1 : 0);
                        continue;
                    }
                    if (escaped(open - 2)) continue;
                    let depth = 0;
                    let title = -1;
                    let quote = '';
                    let end = tokens.lastIndex;
                    const limit = Math.min(content.length, offset + 4096);
                    while (end < limit && content[end] !== '\n') {
                        const c = content[end];
                        if (quote) {
                            if (c === '\\' && end + 1 < limit && content[end + 1] !== '\n') end++;
                            else if (c === quote) quote = '';
                        } else if (angled ? c === '>' : c === ')' && depth === 0) break;
                        else if (!angled && !depth && (c === '"' || c === "'") && /[ \t]/.test(content[end - 1])) {
                            title = end;
                            quote = c;
                        } else if (c === '(') depth++;
                        else if (c === ')') depth--;
                        end++;
                    }
                    if (end >= limit || quote || content[end] !== (angled ? '>' : ')')) continue;
                    tokens.lastIndex = end + 1;
                    if (title >= 0) {
                        end = title;
                        while (end > offset && /[ \t]/.test(content[end - 1])) end--;
                    }
                    const href = content.slice(offset, end);
                    parts.push(content.slice(written, offset), sandbox(href));
                    written = end;
                    continue;
                }
                if (!imageStart || assets.linksOnly) continue;
                const destination = markdownImageDestination(content, offset);
                tokens.lastIndex = destination.next;
                if (destination.start === undefined) continue;
                const normalized = content.slice(destination.start, destination.end).replace(/\s/g, '');
                let image = bySource.get(normalized);
                if (!image) {
                    const size = embeddedImageSize(normalized);
                    if (!Number.isFinite(size) || size <= 0) continue;
                    const subtype = /^data:image\/([^;]+)/i.exec(normalized)[1].toLowerCase();
                    const extension = /^jpe?g$/.test(subtype) ? 'jpg' : subtype;
                    // Charge a unique image only once, before decoding its base64.
                    // An omitted data URL must not travel inside the documents.
                    if (budget && size > Math.min(budget.remaining, budget.perFile)) {
                        const omitted = `inline-image-${String(bySource.size + 1).padStart(3, '0')}.${extension}`;
                        budget.missing.push(omitted);
                        image = { omitted };
                    } else {
                        try {
                            const binary = decode(normalized.slice(normalized.indexOf(',') + 1));
                            const data = new Uint8Array(binary.length);
                            for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
                            image = { path: `images/image-${String(images.length + 1).padStart(3, '0')}.${extension}`, data };
                            images.push(image);
                            if (budget) budget.remaining -= data.length;
                        } catch (error) {
                            // Malformed provider text remains verbatim.
                            continue;
                        }
                    }
                    bySource.set(normalized, image);
                }
                if (image.omitted) {
                    const alt = content.slice(offset + 2, content.lastIndexOf(']', destination.start));
                    parts.push(content.slice(written, offset), `[Unavailable image: ${alt || image.omitted}]`);
                    written = destination.next;
                    continue;
                }
                parts.push(content.slice(written, destination.start), image.path);
                written = destination.end;
            }
            parts.push(content.slice(written));
            return { content: parts.join(''), images };
        }

        // On the cloned turn, replace private URLs with a descriptor before
        // anything can copy a signature or conversation id into the transcript.
        // Rebuild requests from ids, never from a link supplied by the chat.
        function collectPageFiles(root, descriptors) {
            const seen = new Set();
            for (const link of queryAll(root, 'a[href]')) {
                if (link.closest('pre, code, code-block')) continue;
                const href = link.getAttribute('href');
                if (!isSameOrigin(root.ownerDocument, href)) continue;
                const url = new URL(href, root.ownerDocument.location.href);
                const fileId = url.pathname.match(/^\/backend-api\/files\/download\/([^/]+)$/)?.[1];
                if (fileId) {
                    link.setAttribute('data-file-id', fileId);
                    link.removeAttribute('href');
                } else if (/^\/backend-api\/conversation\/[^/]+\/interpreter\/download$/.test(url.pathname)) {
                    const path = url.searchParams.get('sandbox_path');
                    if (path?.startsWith('/mnt/data/')) link.setAttribute('href', 'sandbox:' + escapeMarkdownUrl(path));
                    else link.removeAttribute('href');
                }
            }
            const selector = '[data-file-id], a[download], [data-testid="attachment"], [data-testid*="file-card"], [data-testid="generated-file"]';
            for (const card of queryAll(root, selector)) {
                if (!root.contains(card) || card.closest('pre, code, code-block') || /^sandbox:/i.test(cardHref(card))) continue;
                const inner = card.querySelector('[data-file-id], a[download]');
                if (inner && !card.hasAttribute('data-file-id')) continue;
                const fileId = card.getAttribute('data-file-id');
                const name = card.getAttribute('download') || card.getAttribute('data-filename') || cardLabel(card) || fileId;
                if (!name) continue;
                // Keep the page's own image when it can stand in for the API
                // file, but don't mistake a PDF or spreadsheet icon for the file.
                if ((card.matches('img, canvas') || card.querySelector('img, canvas')) &&
                    (!/\.[a-z0-9]{1,12}$/i.test(name) || /\.(png|jpe?g|gif|bmp|webp|avif)$/i.test(name))) continue;
                if (!seen.has(fileId || name)) descriptors.push({ kind: 'file', name, fileId });
                seen.add(fileId || name);
                // The local link (or unavailable notice) takes its place.
                card.remove();
            }
        }

        function archiveName(filename) {
            const requested = String(filename);
            const start = Math.max(requested.lastIndexOf('/'), requested.lastIndexOf('\\')) + 1;
            // A component must fit in a typical filesystem's 255 UTF-8 bytes,
            // including the extension and collision suffix. Never split a surrogate.
            const basename = requested.slice(start);
            const ext = basename.match(/\.[A-Za-z0-9]{1,12}$/)?.[0] || '';
            const short = basename.length > 160
                ? basename.slice(0, 160 - ext.length).replace(/[\uD800-\uDBFF]$/, '') : basename;
            let name = short.toWellFormed()
                .replace(/[<>:"|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
                .replace(/^[. ]+|[. ]+$/g, '');
            if (basename.length > 160) name = (name || 'Conversation') + ext;
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
            if (new TextEncoder().encode(name).length > 220) {
                name = Array.from(name).slice(0, 50).join('') + ext;
            }
            return name || 'Conversation';
        }

        function localHref(path) {
            return path.split('/').map(part => escapeMarkdownUrl(encodeURIComponent(part))).join('/');
        }

        function sandboxDescriptor(href) {
            let path = href.replace(/^sandbox:(?:\/\/[\w.-]+)?/i, '');
            try { path = decodeURIComponent(path); } catch { /* A literal percent in a filename. */ }
            return { kind: 'sandbox', sandboxPath: path, name: path.split('/').pop() || 'Generated file', href };
        }

        // File matched_text can be a filename in both the label and URL. Use
        // these references for fallback downloads, never as citation markers.
        function archiveRecord(entry, descriptors) {
            const references = entry.message.metadata?.content_references;
            const files = new Map();
            for (const ref of Array.isArray(references) ? references : []) {
                if (ref?.type !== 'file' || typeof ref.name !== 'string') continue;
                files.set(ref.name, { fileId: ref.id, libraryFileId: ref.library_file_id });
            }
            return { messageId: entry.message.id || entry.nodeId, descriptors, files };
        }

        async function downloadArchiveFile(doc, options, descriptor, messageId, maxBytes) {
            const { conversationId } = options;
            if (!conversationId || options.chatGptMetadata === false || !/^[a-z0-9_-]+$/i.test(conversationId)) return null;
            if (descriptor.kind === 'sandbox') {
                const path = descriptor.sandboxPath;
                if (!messageId || path.length > 4096 || !path.startsWith('/mnt/data/') ||
                    /[\\\u0000-\u001f]/.test(path) || path.split('/').slice(3).some(part => !part || part === '.' || part === '..')) return null;
                const query = new URLSearchParams({ message_id: messageId, sandbox_path: path, download_intent: 'true' });
                const result = await fetchChatFile(doc, `/backend-api/conversation/${conversationId}/interpreter/download?${query}`, options, maxBytes, descriptor);
                if (result) return result;
            }
            for (const id of new Set([descriptor.fileId, descriptor.libraryFileId])) {
                if (!id || !/^[a-z0-9_-]+$/i.test(id)) continue;
                const query = new URLSearchParams({ conversation_id: conversationId, inline: 'false' });
                const file = await fetchChatFile(doc, `/backend-api/files/download/${id}?${query}`, options, maxBytes, descriptor);
                if (file) return file;
            }
            return null;
        }

        // A fallback may omit a whole Markdown link or just a button's target.
        // Scan the readable source with the archive's Markdown parser so paths
        // shown as code examples never become downloads.
        function preserveInterfaceDownloads(message, native) {
            if (native?.author?.role !== 'assistant') return;
            const raw = payloadContentText(native.content);
            if (!raw.includes('sandbox:')) return;
            const fallback = dilFallbackMarkdown(native);
            if (!fallback && !mayHoldDilSource(raw)) return;
            const { evidence, downloads, nodes } = parseDil(raw);
            if (!evidence && !fallback) return;
            const scan = (markdown, visit) => bundleMarkdownImages(markdown, null, {
                linksOnly: true,
                sandbox(href) { visit(href); return href; }
            });
            if (fallback) {
                const readable = evidence ? tidyDilMarkdown(nodes.map(renderDilNode).join('')) : raw;
                scan(readable, href => downloads.add(href));
            }
            if (!downloads.size) return;
            const missing = new Map(Array.from(downloads, href => [sandboxDescriptor(href).sandboxPath, href]));
            scan(message.content, href => missing.delete(sandboxDescriptor(href).sandboxPath));
            for (const href of missing.values()) {
                const name = archiveName(sandboxDescriptor(href).name);
                appendMessageEnrichment(message, `[${escapeMarkdownLinkText(name)}](${escapeMarkdownUrl(href)})`, null);
            }
        }

        // A single extraction feeds every format. Only the visible fields and
        // local references below go into JSON, never session or provider objects.
        async function buildArchive(doc, conversation, options) {
            const images = [];
            const bySource = new Map();
            const attachments = [];
            const pending = new Map();
            const missing = [];
            const report = conversation.imageReport;
            for (let index = 0; report && index < report.unavailable + report.sourceLinks; index++) {
                missing.push('Inline image ' + (index + 1) + ' (no local copy)');
            }
            const widgets = conversationStats.get(conversation);
            for (let i = 0; i < widgets?.missingImages; i++) missing.push('Unavailable widget image ' + (i + 1));
            for (let i = 0; i < widgets?.linkedImages; i++) missing.push('Widget image available by link only ' + (i + 1));
            const budget = {
                remaining: options.maxTotalArchiveBytes ?? 512 * 1024 * 1024,
                perFile: options.maxArchiveFileBytes ?? 256 * 1024 * 1024,
                missing
            };
            const messages = conversation.messages.map(message => {
                const { messageId, descriptors = [], files } = options.archive.get(message) || {};
                const refs = [];
                const add = descriptor => {
                    const key = descriptor.kind === 'sandbox' ? JSON.stringify([messageId, descriptor.sandboxPath])
                        : descriptor.fileId || descriptor;
                    if (!pending.has(key)) pending.set(key, { descriptor, messageId });
                    const target = pending.get(key);
                    refs.push({ target, descriptor });
                    return `${MARKER_PREFIX}FILE_${refs.length - 1}__`;
                };
                const sandbox = message.senderType === 'assistant' ? href => {
                    const descriptor = sandboxDescriptor(href);
                    const ref = files?.get(descriptor.name);
                    if (descriptor.sandboxPath === '/mnt/data/' + descriptor.name && ref) {
                        Object.assign(descriptor, ref);
                    } else if (files?.size && !ref) {
                        descriptor.unlisted = true;
                    }
                    return add(descriptor);
                } : null;
                const { content } = bundleMarkdownImages(message.content, doc, { images, bySource, sandbox, budget });
                // Scan the rendered Markdown instead of the raw sandbox matches,
                // which can also include code samples and truncated filenames.
                descriptors.filter(item => item.kind !== 'sandbox').forEach(add);
                return { message, content, refs };
            });

            // Allow time for large downloads while bounding the whole batch.
            const duration = options.attachmentMaxDuration ?? options.metadataMaxDuration ??
                Math.min(15 * 60000, 120000 + pending.size * 12000);
            const request = {
                ...options,
                attachmentFetchTimeout: options.attachmentFetchTimeout ?? options.metadataFetchTimeout ?? 90000,
                metadataDeadline: Math.min(options.metadataDeadline ?? Infinity, now(getWindow(doc)) + duration)
            };
            const progress = (phase, percent, lastPreview) => emitSafely(options, {
                phase, percent, lastPreview, messages: messages.length
            });
            const previous = new Map();
            let number = 0;
            for (const target of pending.values()) {
                const { descriptor, messageId } = target;
                const limit = Math.min(budget.remaining, budget.perFile);
                progress('files', 60 + Math.floor(25 * number / pending.size), `File ${++number} of ${pending.size}`);
                let file;
                if (limit > 0) {
                    try {
                        file = await downloadArchiveFile(doc, request, descriptor, messageId, limit);
                    } catch {
                        // A broken file must not cost the reader the transcript.
                    }
                }
                // Only reuse a prior copy on a confirmed 404 for the same path
                // absent from this reply's file list. Never collapse revisions.
                const prior = previous.get(descriptor.sandboxPath);
                if (!file && descriptor.unlisted && descriptor.notFound && prior?.path) {
                    target.name = prior.name;
                    target.path = prior.path;
                    target.previousCopy = true;
                    continue;
                }
                if (descriptor.kind === 'sandbox') previous.set(descriptor.sandboxPath, target);
                const name = archiveName(file?.fileName || descriptor.name || 'Attachment');
                target.name = name;
                const type = file?.contentType || '';
                const generic = !type || /^application\/octet-stream/i.test(type);
                const extension = name.split('.').at(-1);
                const mime = generic ? imageMimeType(descriptor.mimeType) || imageMimeType('image/' + extension) : imageMimeType(type);
                if (!file || (/^text\/html/i.test(type) && !/\.html?$/i.test(name)) ||
                    (descriptor.kind === 'image' && (!mime || !file.bytes.length))) {
                    missing.push(name);
                    continue;
                }
                budget.remaining -= file.bytes.length;
                if (mime) {
                    const extension = mime.slice(6).replace('jpeg', 'jpg');
                    target.path = `images/image-${String(images.length + 1).padStart(3, '0')}.${extension}`;
                    target.image = true;
                    images.push({ path: target.path, data: file.bytes });
                } else {
                    // Prefixing by sequence keeps same-name uploads distinct even
                    // on case-insensitive filesystems and after name sanitization.
                    target.path = `files/${String(attachments.length + 1).padStart(3, '0')}-${name}`;
                    attachments.push({ path: target.path, data: file.bytes });
                }
            }

            const marker = new RegExp(`${MARKER_PREFIX}FILE_(\\d+)__`, 'g');
            const transcript = messages.map(({ message, content, refs }) => {
                const linked = content.replace(marker, (_, i) => {
                    const { target, descriptor } = refs[i];
                    return target.path ? localHref(target.path) : descriptor.href;
                });
                const lines = [linked];
                const files = [];
                const seen = new Set();
                for (const { target, descriptor } of refs) {
                    if (seen.has(target)) continue;
                    seen.add(target);
                    files.push({ name: target.name, path: target.path || null,
                        ...(target.previousCopy && { previousCopy: true }) });
                    if (target.previousCopy) {
                        lines.push(`*The repeated link to ${escapeMarkdownLinkText(target.name)} was unavailable. It points to the last copy from this chat.*`);
                    }
                    if (descriptor.kind === 'sandbox') continue;
                    const label = escapeMarkdownLinkText(target.name);
                    if (!target.path) lines.push(`[Unavailable file: ${label}]`);
                    else lines.push(`${target.image ? '!' : ''}[${label}](${localHref(target.path)})`);
                }
                return {
                    sender: message.sender, senderType: message.senderType,
                    timestamp: message.timestamp, timestampIso: message.timestampIso,
                    content: lines.filter(Boolean).join('\n\n'), attachments: files
                };
            });

            const snapshot = {
                title: conversation.title, date: conversation.date, provider: conversation.provider,
                complete: conversation.complete !== false && missing.length === 0,
                missingFiles: missing, messages: transcript
            };
            const content = renderMarkdown({ ...conversation, messages: transcript, missingFiles: missing.length });
            const stem = archiveName(options.filename || filenameFor(conversation, 'markdown')).replace(/\.(?:md|zip|pdf)$/i, '');
            progress('pdf', 87, 'Rendering the transcript');
            const pdf = await renderArchivePdf(doc, content, images);
            progress('zip', 96, 'Adding documents and files');
            const files = [
                { path: stem + '.md', data: content },
                { path: stem + '.pdf', data: pdf },
                { path: 'conversation.json', data: JSON.stringify(snapshot, null, 2) + '\n' },
                ...images, ...attachments
            ];
            if (missing.length) files.push({
                path: 'missing-files.txt',
                data: 'These files were unavailable or exceeded the export limits. Check the original chat.\n\n' + missing.join('\n') + '\n'
            });
            return { content, filename: stem + '.zip', files, missingFiles: missing, transcript };
        }

        let crcTable;
        function crc32(bytes) {
            if (!crcTable) {
                crcTable = new Uint32Array(256);
                for (let i = 0; i < 256; i++) {
                    let value = i;
                    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
                    crcTable[i] = value >>> 0;
                }
            }
            let crc = 0xffffffff;
            for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 0xff];
            return (crc ^ 0xffffffff) >>> 0;
        }

        // Stored ZIP entries need no third-party library or remote code. Raster
        // images are already compressed. Return Blob parts to avoid copying the
        // entire image collection into another contiguous buffer.
        function createZip(files, doc) {
            const win = doc ? getWindow(doc) : null;
            const Encoder = win?.TextEncoder || TextEncoder;
            const encoder = new Encoder();
            if (files.length > 0xffff) throw new Error('Too many files for a ZIP export.');
            const parts = [];
            const directory = [];
            let offset = 0;
            let directorySize = 0;
            files.forEach(file => {
                const name = encoder.encode(file.path);
                const data = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
                if (name.length > 0xffff || data.length > 0xffffffff || offset + 30 + name.length + data.length > 0xffffffff) {
                    throw new Error('This export exceeds the ZIP size limit.');
                }
                const crc = crc32(data);
                const local = new Uint8Array(30 + name.length);
                const header = new DataView(local.buffer);
                header.setUint32(0, 0x04034b50, true);
                header.setUint16(4, 20, true);
                header.setUint16(6, 0x0800, true); // UTF-8 filenames, stored method.
                header.setUint16(12, 0x0021, true); // Jan 1, 1980; no clock dependency.
                header.setUint32(14, crc, true);
                header.setUint32(18, data.length, true);
                header.setUint32(22, data.length, true);
                header.setUint16(26, name.length, true);
                local.set(name, 30);
                parts.push(local, data);

                const central = new Uint8Array(46 + name.length);
                const entry = new DataView(central.buffer);
                entry.setUint32(0, 0x02014b50, true);
                entry.setUint16(4, 20, true);
                entry.setUint16(6, 20, true);
                entry.setUint16(8, 0x0800, true);
                entry.setUint16(14, 0x0021, true);
                entry.setUint32(16, crc, true);
                entry.setUint32(20, data.length, true);
                entry.setUint32(24, data.length, true);
                entry.setUint16(28, name.length, true);
                entry.setUint32(42, offset, true);
                central.set(name, 46);
                directory.push(central);
                directorySize += central.length;
                offset += local.length + data.length;
            });
            if (offset + directorySize + 22 > 0xffffffff) throw new Error('This export exceeds the ZIP size limit.');
            const end = new Uint8Array(22);
            const footer = new DataView(end.buffer);
            footer.setUint32(0, 0x06054b50, true);
            footer.setUint16(8, files.length, true);
            footer.setUint16(10, files.length, true);
            footer.setUint32(12, directorySize, true);
            footer.setUint32(16, offset, true);
            return [...parts, ...directory, end];
        }

        function downloadFile(doc, content, filename, mimeType) {
            const win = getWindow(doc);
            const BlobCtor = win?.Blob || Blob;
            const urlApi = win?.URL || URL;
            const blob = new BlobCtor(Array.isArray(content) ? content : [content], { type: mimeType });
            const url = urlApi.createObjectURL(blob);
            const anchor = doc.createElement('a');

            anchor.href = url;
            anchor.download = filename;
            doc.body.appendChild(anchor);
            anchor.click();
            doc.body.removeChild(anchor);

            // Revoking synchronously can abort the download in Firefox-based
            // browsers; give the browser a moment to grab the blob first.
            const revoke = () => urlApi.revokeObjectURL(url);
            if (typeof win?.setTimeout === 'function') {
                win.setTimeout(revoke, 2000);
            } else {
                revoke();
            }
        }

        function finishExport(doc, conversation, format, options, archive) {
            if (conversation.messages.length === 0) {
                const message = 'No messages found. The page structure may have changed.';
                const win = getWindow(doc);
                if (typeof win?.alert === 'function') win.alert(message);
                console.warn(`[Chat Exporter] ${message}`);
                return { conversation, content: '' };
            }

            let content = archive?.content ?? render(conversation, format);
            let filename = archive?.filename || options.filename || filenameFor(conversation, format);
            let files = archive?.files || [];
            if (format === 'markdown' && options.bundleImages !== false) {
                const bundle = bundleMarkdownImages(content, doc);
                if (bundle.images.length) {
                    content = bundle.content;
                    const stem = archiveName(filename).replace(/\.(?:md|zip)$/i, '');
                    filename = stem + '.zip';
                    files = [{ path: stem + '.md', data: content }, ...bundle.images];
                }
            }

            if (options.download !== false) {
                downloadFile(doc, files.length ? createZip(files, doc) : content,
                    filename, files.length ? 'application/zip' : mimeFor(format));
                console.log(`[Chat Exporter] Exported ${conversation.messages.length} messages to ${filename}`);
            }

            const widgetDebug = widgetReport(conversation, format, options);
            let showedDiagnostics = false;
            if (widgetDebug && options.notify !== false) {
                try {
                    showWidgetReport(doc, widgetDebug, conversation.complete === false ||
                        Boolean(conversationStats.get(conversation)?.missingImages || conversationStats.get(conversation)?.linkedImages));
                    showedDiagnostics = true;
                } catch {
                    console.warn('[Chat Exporter] Widget diagnostic dialog unavailable.');
                }
            }

            // A short file that looks whole is worse than a warning: say so, once,
            // where the reader will see it.
            if (conversation.complete === false && options.notify !== false && !showedDiagnostics) {
                const win = getWindow(doc);
                const message = `Chat Exporter: this export may be incomplete — ${conversation.messages.length} messages captured` +
                    (conversation.expectedMessages ? ` of ${conversation.expectedMessages} in the conversation` : '') +
                    (conversation.missedMessages ? `, ${conversation.missedMessages} turn(s) never finished rendering` : '') +
                    (conversation.unreachedMessages ? `, ${conversation.unreachedMessages} never reached by the scroll sweep` : '') +
                    (conversation.unresolvedReports ? `, ${conversation.unresolvedReports} Deep Research report(s) unavailable` : '') +
                    (conversation.recoveredMessages ? `, ${conversation.recoveredMessages} recovered from ChatGPT's record` : '') +
                    '.\n\nKeep the ChatGPT tab in the foreground while exporting, then try again' +
                    (conversation.unreachedMessages ? ' with a larger maxDuration' : '') + '.';
                if (typeof win?.alert === 'function') win.alert(message);
            }

            const result = { conversation, content, filename, files };
            if (widgetDebug) result.widgetDebug = widgetDebug;
            if (archive) {
                const messages = conversation.messages.map((message, i) => ({ ...message, ...archive.transcript[i] }));
                result.conversation = { ...conversation, messages };
                result.missingFiles = archive.missingFiles;
            }
            return result;
        }

        function exportConversation(options = {}) {
            // ZIP always needs the async pass for downloads and PDF rendering.
            if (options.format === 'zip') return exportConversationFull(options);
            const doc = resolveDocument(options.document);
            const format = options.format || 'markdown';
            const conversation = extractConversation({
                ...options,
                document: doc,
                format
            });

            return finishExport(doc, conversation, format, options);
        }

        async function exportConversationFull(options = {}) {
            const doc = resolveDocument(options.document);
            const format = options.format || 'markdown';
            if (format !== 'zip') {
                const conversation = await extractConversationFull({ ...options, document: doc, format });
                return finishExport(doc, conversation, format, options);
            }

            let done;
            const archiveOptions = {
                ...options, document: doc, format: 'markdown', archive: new WeakMap(),
                conversationId: chatGptConversationId(doc),
                chatGptAuth: options.chatGptAuth || createChatGptAuth(options)
            };
            const conversation = await extractConversationFull({
                ...archiveOptions,
                onProgress(event) {
                    if (event.phase === 'done') done = event;
                    else emitSafely(options, { ...event, percent: Math.round((event.percent || 0) * 0.6) });
                }
            });
            const archive = conversation.messages.length ? await buildArchive(doc, conversation, archiveOptions) : null;
            const result = finishExport(doc, conversation, format, options, archive);
            const missingFiles = archive?.missingFiles.length || 0;
            emitSafely(options, { ...done, phase: 'done', percent: 100, missingFiles,
                chatComplete: conversation.complete !== false,
                complete: Boolean(archive && conversation.complete && !missingFiles) });
            return result;
        }

        return {
            version: ENGINE_VERSION,
            providers: PROVIDERS,
            detectProvider,
            diagnose,
            extractConversation,
            extractConversationFull,
            exportConversation,
            exportConversationFull,
            serializers: {
                markdown: renderMarkdown,
                html: conversation => renderHtmlDocument(conversation, { format: 'html' }),
                pdf: conversation => renderHtmlDocument(conversation, { format: 'pdf' })
            },
            internals: {
                serializeMessageContent,
                renderDilSource,
                extractCodeBlock,
                tableToMarkdown,
                tableToHtml,
                collectCitations,
                findScrollContainer,
                messageKey,
                bundleMarkdownImages,
                createZip
            }
        };
    });

    (function initChatExporterProgress(root, factory) {
        const progress = factory();

        if (root) {
            root.ChatExporterProgress = progress;
        }

        if (typeof module !== 'undefined' && module.exports) {
            module.exports = progress;
        }
    })(typeof globalThis !== 'undefined' ? globalThis : this, function buildChatExporterProgress() {
        'use strict';

        // A card pinned over the conversation while a sweep runs, so a long export
        // shows its work instead of looking like a frozen tab.
        //
        // Three rules govern everything here, and each one is a bug this project
        // has already paid for:
        //
        //  1. No HTML injection sinks. ChatGPT deployments can enforce Trusted
        //     Types, where innerHTML and friends throw. Nodes are built with
        //     createElement/textContent only, and styles are set per-property
        //     rather than injected as a stylesheet.
        //  2. The overlay can never break an export. Every entry point is wrapped;
        //     a failure here costs the reader a progress bar, never their file.
        //  3. The overlay must not be exportable. It carries data-chat-exporter-ui
        //     so the engine can exclude it, sits outside the conversation
        //     container, and is position: fixed so it cannot change the container's
        //     scroll height mid-sweep.

        const CONTAINER_ID = 'chat-exporter-progress';
        const LINGER_AFTER_DONE = 2600;

        const PHASE_LABEL = {
            start: 'Preparing export…',
            payload: 'Downloading conversation… large chats can take up to a minute',
            rendering: 'Preparing messages and attachments…',
            attachments: 'Embedding images…',
            streaming: 'Waiting for the answer to finish…',
            hidden: 'Paused — bring this tab to the front',
            resumed: 'Resuming…',
            sweep: 'Reading conversation…',
            history: 'Loading older messages…',
            metadata: 'Adding timestamps, attachments and any missed messages…',
            files: 'Downloading attachments…',
            pdf: 'Creating PDF…',
            zip: 'Packing ZIP…',
            done: 'Export complete'
        };

        function styleOf(element, styles) {
            Object.keys(styles).forEach(property => {
                try {
                    element.style[property] = styles[property];
                } catch (error) {
                    // A refused property is cosmetic; keep going.
                }
            });
        }

        function element(doc, tag, styles, text) {
            const node = doc.createElement(tag);
            if (styles) styleOf(node, styles);
            if (text !== undefined) node.textContent = text;
            return node;
        }

        function formatCount(value) {
            const number = Number(value) || 0;
            return number >= 1000 ? `${Math.floor(number / 1000)},${String(number % 1000).padStart(3, '0')}` : String(number);
        }

        function build(doc) {
            const card = element(doc, 'div', {
                position: 'fixed',
                left: '20px',
                bottom: '20px',
                zIndex: '2147483646',
                width: '300px',
                maxWidth: 'calc(100vw - 40px)',
                padding: '14px 16px',
                borderRadius: '12px',
                background: 'rgba(24, 24, 27, 0.94)',
                color: '#f4f4f5',
                font: '13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                boxShadow: '0 8px 28px rgba(0, 0, 0, 0.32)',
                // The reader must never have to fight this for a click.
                pointerEvents: 'none',
                transition: 'opacity 240ms ease'
            });
            card.id = CONTAINER_ID;
            card.setAttribute('data-chat-exporter-ui', 'progress');
            // Announced politely rather than stealing focus from the page.
            card.setAttribute('role', 'status');
            card.setAttribute('aria-live', 'polite');

            const title = element(doc, 'div', {
                fontWeight: '600',
                letterSpacing: '0.01em',
                marginBottom: '8px'
            }, 'Chat Exporter');

            const status = element(doc, 'div', {
                color: '#d4d4d8',
                marginBottom: '10px'
            }, PHASE_LABEL.start);

            const track = element(doc, 'div', {
                height: '5px',
                borderRadius: '999px',
                background: 'rgba(255, 255, 255, 0.14)',
                overflow: 'hidden'
            });
            const bar = element(doc, 'div', {
                height: '100%',
                width: '0%',
                borderRadius: '999px',
                background: '#22c55e',
                transition: 'width 200ms ease'
            });
            track.appendChild(bar);

            const stats = element(doc, 'div', {
                marginTop: '10px',
                color: '#a1a1aa',
                fontVariantNumeric: 'tabular-nums'
            }, '0 messages');

            const preview = element(doc, 'div', {
                marginTop: '6px',
                color: '#71717a',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis'
            }, '');

            card.appendChild(title);
            card.appendChild(status);
            card.appendChild(track);
            card.appendChild(stats);
            card.appendChild(preview);

            return { card, status, bar, stats, preview };
        }

        function create(doc, options = {}) {
            const noop = { onProgress() {}, destroy() {} };
            if (!doc || typeof doc.createElement !== 'function' || !doc.body) return noop;

            let parts = null;
            try {
                doc.getElementById(CONTAINER_ID)?.remove();
                parts = build(doc);
                doc.body.appendChild(parts.card);
            } catch (error) {
                console.warn('[Chat Exporter] Progress display unavailable; the export continues.', error);
                return noop;
            }

            const win = doc.defaultView;
            const setTimer = win?.setTimeout?.bind(win) || setTimeout;
            let removed = false;

            const destroy = () => {
                if (removed) return;
                removed = true;
                try {
                    parts.card.remove();
                } catch (error) {
                    // Already detached.
                }
            };

            const onProgress = event => {
                if (removed || !event) return;
                try {
                    const phase = String(event.phase || '');
                    parts.status.textContent = PHASE_LABEL[phase] || PHASE_LABEL.sweep;

                    if (typeof event.percent === 'number') {
                        parts.bar.style.width = `${Math.max(0, Math.min(100, event.percent))}%`;
                    }
                    if (phase === 'hidden') {
                        parts.bar.style.background = '#f59e0b';
                    } else if (phase !== 'done') {
                        parts.bar.style.background = '#22c55e';
                    }

                    const pieces = [`${formatCount(event.messages)} message${event.messages === 1 ? '' : 's'}`];
                    if (event.lines) pieces.push(`${formatCount(event.lines)} lines`);
                    if (phase === 'done' && event.expectedMessages) {
                        pieces[0] = `${formatCount(event.messages)} of ${formatCount(event.expectedMessages)} messages`;
                    }
                    parts.stats.textContent = pieces.join(' · ');

                    if (event.lastPreview) {
                        parts.preview.textContent = event.lastSender
                            ? `${event.lastSender}: ${event.lastPreview}`
                            : event.lastPreview;
                    }

                    if (phase !== 'done') return;

                    // Say plainly when the file is short: a green bar over an
                    // incomplete export is worse than no bar at all.
                    if (event.complete === false || event.chatComplete === false || event.missingFiles > 0) {
                        parts.status.textContent = event.unreachedMessages
                            ? `Incomplete — ${formatCount(event.unreachedMessages)} message(s) never loaded`
                            : event.unresolvedReports ? `Incomplete — ${formatCount(event.unresolvedReports)} research report(s) unavailable`
                            : event.missingFiles && event.chatComplete !== false ? 'ZIP created with missing files'
                            : 'Finished, but this export may be incomplete';
                        if (event.missingFiles > 0) {
                            const count = formatCount(event.missingFiles);
                            parts.preview.textContent = `${count} file${event.missingFiles === 1 ? '' : 's'} unavailable. See missing-files.txt in the ZIP.`;
                            parts.preview.style.whiteSpace = 'normal';
                            parts.preview.style.color = '#fbbf24';
                        }
                        parts.bar.style.background = '#f59e0b';
                    } else {
                        parts.bar.style.background = '#22c55e';
                        // Recovery is worth saying out loud: the reader's file is
                        // complete, but part of it did not come off the screen.
                        if (event.recoveredMessages) {
                            parts.status.textContent =
                                `Export complete — ${formatCount(event.recoveredMessages)} recovered from ChatGPT's record`;
                        }
                    }

                    if (options.linger === false) {
                        destroy();
                        return;
                    }
                    setTimer(() => {
                        try {
                            parts.card.style.opacity = '0';
                        } catch (error) {
                            // Cosmetic only.
                        }
                        setTimer(destroy, 260);
                    }, LINGER_AFTER_DONE);
                } catch (error) {
                    // A progress card that cannot draw itself gets out of the way.
                    destroy();
                }
            };

            return { onProgress, destroy };
        }

        return { create, CONTAINER_ID };
    });

    (function initChatExporterUi(root, factory) {
        const ui = factory();

        if (root) {
            root.ChatExporterUi = ui;
        }

        if (typeof module !== 'undefined' && module.exports) {
            module.exports = ui;
        }
    })(typeof globalThis !== 'undefined' ? globalThis : this, function buildChatExporterUi() {
        'use strict';

        const MENU_ID = 'chat-exporter-share-menu';
        const LAUNCHER_ID = 'chat-exporter-launcher';
        const EXPORT_ITEM_ATTRIBUTE = 'data-chat-exporter-item';
        const INSTALL_FLAG = '__CHAT_EXPORTER_UI_INSTALLED__';

        // Milliseconds to let ChatGPT finish rendering its header before deciding
        // that no native share control exists and mounting our own launcher.
        const DEFAULT_LAUNCHER_DELAY = 1500;

        // Milliseconds between share-control scans while the page mutates.
        const DEFAULT_SYNC_INTERVAL = 400;

        // Fixed geometry for renderIcon: [tag, attributes] per shape.
        const ICONS = {
            share: [
                ['circle', { cx: '18', cy: '5', r: '3' }],
                ['circle', { cx: '6', cy: '12', r: '3' }],
                ['circle', { cx: '18', cy: '19', r: '3' }],
                ['path', { d: 'm8.6 13.5 6.8 4M15.4 6.5l-6.8 4' }]
            ],
            link: [
                ['path', { d: 'M10 13a5 5 0 0 0 7.1.1l2-2A5 5 0 0 0 12 4l-1.1 1.1' }],
                ['path', { d: 'M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1' }]
            ],
            zip: [
                ['path', { d: 'M3 4h18v4H3z' }],
                ['path', { d: 'M5 8v12h14V8M10 12h4' }]
            ],
            markdown: [
                ['path', { d: 'M4 6h16v12H4z' }],
                ['path', { d: 'M7 15V9l3 3 3-3v6' }],
                ['path', { d: 'm16 12 2 2 2-2' }]
            ],
            pdf: [
                ['path', { d: 'M6 2h9l5 5v15H6z' }],
                ['path', { d: 'M14 2v6h6' }],
                ['path', { d: 'M9 16h6M9 12h3' }]
            ],
            download: [
                ['path', { d: 'M12 3v12' }],
                ['path', { d: 'm7 11 5 5 5-5' }],
                ['path', { d: 'M4 20h16' }]
            ]
        };

        function normalizeText(element) {
            return String(element?.textContent || '').replace(/\s+/g, ' ').trim();
        }

        function isVisible(element) {
            return Boolean(element?.getClientRects().length && !element.closest('[hidden], [aria-hidden="true"], [inert]') &&
                element.ownerDocument.defaultView.getComputedStyle(element).visibility !== 'hidden');
        }

        // DOMParser is also a Trusted Types sink. Build our fixed SVG geometry
        // directly so strict policies need no parser, HTML string, or exception.
        function renderIcon(doc, shapes) {
            const namespace = 'http://www.w3.org/2000/svg';
            const svg = doc.createElementNS(namespace, 'svg');
            const attributes = { width: '18', height: '18', viewBox: '0 0 24 24',
                fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'aria-hidden': 'true' };
            Object.entries(attributes).forEach(([key, value]) => svg.setAttribute(key, value));
            shapes.forEach(([tag, attributes]) => {
                const shape = doc.createElementNS(namespace, tag);
                Object.entries(attributes).forEach(([key, value]) => shape.setAttribute(key, value));
                svg.appendChild(shape);
            });
            return svg;
        }

        // The SPA can replace the header while our menu is open. Track its anchor
        // so the menu never survives the button it belongs to.
        const menuAnchors = new WeakMap();
        function closeShareMenu(doc) {
            const menu = doc.getElementById(MENU_ID);
            if (!menu) return;
            const anchor = menuAnchors.get(menu);
            if (anchor?.id === LAUNCHER_ID) anchor.setAttribute('aria-expanded', 'false');
            menu.remove();
        }

        // Both the native menu and the launcher offer the full download first.
        function exportOptions(actions) {
            return [
                ['zip', 'Export all (.zip)', actions.exportZip],
                ['markdown', 'Export to Markdown', actions.exportMarkdown],
                ['pdf', 'Export to PDF', actions.exportPdf]
            ];
        }

        function createMenuItem(doc, label, icon, action) {
            const item = doc.createElement('button');
            item.type = 'button';
            item.setAttribute('role', 'menuitem');
            item.style.cssText = [
                'display:flex', 'align-items:center', 'gap:10px', 'width:100%',
                'padding:10px 12px', 'border:0', 'border-radius:8px',
                'background:transparent', 'color:inherit', 'cursor:pointer',
                'font:inherit', 'font-size:14px', 'text-align:left'
            ].join(';');

            const glyph = renderIcon(doc, icon);
            if (glyph) item.appendChild(glyph);
            const text = doc.createElement('span');
            text.textContent = label;
            item.appendChild(text);

            item.addEventListener('mouseenter', () => {
                item.style.background = 'var(--surface-hover, rgba(127,127,127,.14))';
            });
            item.addEventListener('mouseleave', () => {
                item.style.background = 'transparent';
            });
            item.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                action(item);
            });
            return item;
        }

        function openShareMenu(doc, anchor, actions, options = {}) {
            closeShareMenu(doc);

            const menu = doc.createElement('div');
            menu.id = MENU_ID;
            menuAnchors.set(menu, anchor);
            if (anchor.id === LAUNCHER_ID) anchor.setAttribute('aria-expanded', 'true');
            menu.setAttribute('role', 'menu');
            menu.setAttribute('aria-label', 'Conversation export options');
            menu.style.cssText = [
                'position:fixed', 'z-index:100000', 'min-width:210px', 'padding:6px',
                'max-height:calc(100vh - 16px)', 'overflow-y:auto', 'box-sizing:border-box',
                'border:1px solid var(--border-light, rgba(127,127,127,.22))',
                'border-radius:12px', 'background:var(--main-surface-primary, #fff)',
                'color:var(--text-primary, #111)',
                'box-shadow:0 12px 32px rgba(0,0,0,.22)',
                'font-family:ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
            ].join(';');

            // Only offer the native Share dialog when there is a real share control
            // to hand the click back to — accounts with sharing disabled have none.
            if (options.includeNativeShare) {
                menu.appendChild(createMenuItem(doc, 'Share…', ICONS.share, () => {
                    closeShareMenu(doc);
                    actions.openNativeShare();
                }));
                menu.appendChild(createMenuItem(doc, 'Copy link', ICONS.link, async item => {
                    try {
                        await actions.copyLink();
                        item.querySelector('span').textContent = 'Copied!';
                        doc.defaultView.setTimeout(() => {
                            if (menu.isConnected) closeShareMenu(doc);
                        }, 650);
                    } catch (error) {
                        console.error('[Chat Exporter] Could not copy the conversation link.', error);
                        item.querySelector('span').textContent = 'Copy failed';
                    }
                }));
            }

            for (const [format, label, action] of exportOptions(actions)) {
                const item = createMenuItem(doc, label, ICONS[format], () => {
                    closeShareMenu(doc);
                    action();
                });
                item.setAttribute(EXPORT_ITEM_ATTRIBUTE, format);
                menu.appendChild(item);
            }

            doc.body.appendChild(menu);
            const anchorRect = anchor.getBoundingClientRect();
            const menuRect = menu.getBoundingClientRect();
            const view = doc.defaultView;
            menu.style.top = `${Math.min(view.innerHeight - menuRect.height - 8, anchorRect.bottom + 8)}px`;
            menu.style.left = `${Math.max(8, Math.min(view.innerWidth - menuRect.width - 8, anchorRect.right - menuRect.width))}px`;
        }

        function replaceItemLabel(doc, item, label) {
            const walker = doc.createTreeWalker(item, doc.defaultView.NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
                const trimmed = node.nodeValue.trim();
                if (!trimmed) continue;
                node.nodeValue = node.nodeValue.replace(trimmed, label);
                return true;
            }
            const text = doc.createElement('span');
            text.textContent = label;
            item.appendChild(text);
            return false;
        }

        function stripIdentity(item) {
            for (const attribute of ['data-state', 'id', 'aria-controls', 'aria-expanded', 'aria-haspopup', 'aria-label', 'aria-labelledby', 'title', 'data-testid', 'data-test-id']) {
                item.removeAttribute(attribute);
            }
            // Nested ids and test ids would make ChatGPT's own queries pick up our
            // clone instead of the item it cloned from.
            item.querySelectorAll('[id], [data-testid], [data-test-id]').forEach(element => {
                element.removeAttribute('id');
                element.removeAttribute('data-testid');
                element.removeAttribute('data-test-id');
            });
        }

        // The cloned row keeps ChatGPT's own <svg> element — and its sizing and
        // colour classes — while carrying our glyph.
        function replaceItemIcon(doc, item, markup) {
            const target = item.querySelector('svg');
            const icon = renderIcon(doc, markup);
            if (!target || !icon) return false;

            while (target.firstChild) target.removeChild(target.firstChild);
            target.setAttribute('viewBox', icon.getAttribute('viewBox') || '0 0 24 24');
            target.setAttribute('fill', 'none');
            target.setAttribute('stroke', 'currentColor');
            target.setAttribute('stroke-width', '2');
            for (const child of Array.from(icon.childNodes)) {
                target.appendChild(child);
            }
            return true;
        }

        function cloneNativeItem(doc, template, format, label, action) {
            const item = template.cloneNode(true);
            item.setAttribute(EXPORT_ITEM_ATTRIBUTE, format);
            stripIdentity(item);
            replaceItemLabel(doc, item, label);
            replaceItemIcon(doc, item, ICONS[format]);
            item.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                action();
                doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', {
                    key: 'Escape',
                    bubbles: true
                }));
            });
            return item;
        }

        function findMenus(root) {
            const selector = '[role="menu"], [data-radix-menu-content]';
            const menus = [];
            if (root.matches?.(selector)) menus.push(root);
            menus.push(...(root.querySelectorAll?.(selector) || []));
            return menus;
        }

        function testId(element) {
            return (element?.getAttribute?.('data-testid') || element?.getAttribute?.('data-test-id') || '').toLowerCase();
        }

        function isShareItem(item) {
            return testId(item).includes('share') || normalizeText(item) === 'Share';
        }

        // A Share entry marks a menu that acts on a whole conversation, so it is
        // what qualifies a menu for export items. Visibility is deliberately NOT
        // required: live ChatGPT ships the entry with `sm:hidden`, hiding it on wide
        // viewports where the header Share button takes over.
        function findShareItem(menu) {
            return Array.from(menu.querySelectorAll('button, [role="menuitem"], a, div'))
                .find(isShareItem) || null;
        }

        // Clone a row that actually renders — cloning the hidden Share entry would
        // inherit `sm:hidden` and produce export items nobody can see.
        function findCloneTemplate(menu, shareItem) {
            if (isVisible(shareItem)) return shareItem;
            const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).filter(isVisible);
            return items[0] || null;
        }

        // Sidebar rows open their own conversation menu, but an export always reads
        // the conversation that is currently open — so those menus are left alone
        // rather than offering to export someone else's chat.
        function isSidebarMenu(doc, menu) {
            const labelledBy = menu.getAttribute('aria-labelledby');
            const trigger = (labelledBy && doc.getElementById(labelledBy))
                || doc.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
            return Boolean(trigger?.closest('nav, aside, [role="navigation"]'));
        }

        function injectConversationMenuItems(doc, root, actions) {
            const menus = findMenus(root).filter(isVisible);
            for (const menu of menus) {
                if (menu.querySelector(`[${EXPORT_ITEM_ATTRIBUTE}]`)) continue;

                const shareItem = findShareItem(menu);
                if (!shareItem) continue;
                if (isSidebarMenu(doc, menu)) continue;

                const template = findCloneTemplate(menu, shareItem);
                if (!template) continue;

                // Anchored to Share so exports keep their place in the list even
                // when Share itself is hidden.
                shareItem.after(...exportOptions(actions).map(option => cloneNativeItem(doc, template, ...option)));
            }
        }

        // Message turns carry their own share controls — live ChatGPT renders
        // `share-prompt-link-turn-action-button` inside
        // `section[data-testid="conversation-turn-N"]`, and the 2026 transcripts
        // put a "Share" / "Share prompt" action in every `li[data-message-role]`
        // and `[data-chatgpt-search-unit-key]`. Those share the current message,
        // not the conversation, and must keep their native behaviour.
        const TURN_CONTAINER = '[data-message-author-role], [data-message-role], [data-chatgpt-search-unit-key], [data-chatgpt-search-message-ids], [data-testid^="conversation-turn"], [data-testid^="conversation_turn"], article';

        // The data-testid hook works on every ChatGPT locale; the English text
        // match is a fallback for DOM revisions that drop the testid.
        function isHeaderShareButton(element) {
            const button = element?.closest?.('button, [role="button"]');
            if (!button) return null;
            if (button.matches(':disabled, [aria-disabled="true"]')) return null;
            if (button.closest('[role="menu"], [data-radix-menu-content], nav, aside, [role="navigation"]')) return null;
            if (button.closest(`#${MENU_ID}, #${LAUNCHER_ID}`)) return null;
            if (button.closest(TURN_CONTAINER)) return null;

            if (testId(button).includes('share') || button.getAttribute('aria-label') === 'Share') return button;
            return normalizeText(button) === 'Share' ? button : null;
        }

        function findHeaderShareButton(doc) {
            const candidates = doc.querySelectorAll('button, [role="button"]');
            for (const candidate of candidates) {
                const button = isHeaderShareButton(candidate);
                if (button && isVisible(button)) return button;
            }
            return null;
        }

        // Look only in conversation controls. A temporary chat can have a disabled
        // Save chat button in a wrapper instead of the usual row of actions.
        function headerActions(doc) {
            const titlebar = '[data-app-shell-main-titlebar] [data-app-shell-header-obstacle]';
            const selectors = [
                '#conversation-header-actions, [data-testid="thread-header-right-actions"], [data-test-id="thread-header-right-actions"]',
                `${titlebar} .gap-toolbar-action`,
                `${titlebar} .pointer-events-auto`
            ];
            for (const selector of selectors) {
                for (const group of doc.querySelectorAll(selector)) {
                    if (group.closest(`${TURN_CONTAINER}, nav, aside, [role="navigation"], [role="menu"], button, a`)) continue;
                    if (isVisible(group)) return group;
                }
            }
            return null;
        }

        function createLauncher(doc, actions, inHeader) {
            const launcher = doc.createElement('button');
            launcher.id = LAUNCHER_ID;
            launcher.type = 'button';
            launcher.setAttribute('aria-haspopup', 'menu');
            launcher.setAttribute('aria-expanded', 'false');
            launcher.title = 'Export this conversation';
            launcher.style.cssText = (inHeader ? [
                'display:inline-flex', 'align-items:center', 'gap:6px', 'padding:6px 10px',
                'border:1px solid var(--border-light, rgba(127,127,127,.3))', 'border-radius:8px',
                'background:transparent', 'color:inherit', 'font:inherit', 'font-size:14px',
                'white-space:nowrap', 'cursor:pointer', 'pointer-events:auto', '-webkit-app-region:no-drag'
            ] : [
                'position:fixed', 'bottom:20px', 'right:20px', 'z-index:99999',
                'display:flex', 'align-items:center', 'gap:8px',
                'padding:10px 14px', 'border:0', 'border-radius:999px',
                'background:#10a37f', 'color:#fff', 'cursor:pointer',
                'font-family:ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
                'font-size:14px', 'font-weight:600',
                'box-shadow:0 2px 8px rgba(0,0,0,.25)'
            ]).join(';');

            const glyph = renderIcon(doc, ICONS.download);
            if (glyph) launcher.appendChild(glyph);
            const label = doc.createElement('span');
            label.textContent = 'Export';
            launcher.appendChild(label);

            launcher.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (menuAnchors.get(doc.getElementById(MENU_ID)) === launcher) {
                    closeShareMenu(doc);
                    return;
                }
                openShareMenu(doc, launcher, actions, { includeNativeShare: false });
            });
            return launcher;
        }

        // Prefer an Export action beside the chat controls. Without a usable
        // header keep a floating entry point for temporary and managed chats.
        function syncLauncher(doc, actions, state) {
            if (!doc.body) return null;
            const menuAnchor = menuAnchors.get(doc.getElementById(MENU_ID));
            if (menuAnchor && !menuAnchor.isConnected) closeShareMenu(doc);
            const launcher = doc.getElementById(LAUNCHER_ID);
            if (!state.forced && (findHeaderShareButton(doc) || !state.hasConversation())) {
                if (launcher && menuAnchor === launcher) closeShareMenu(doc);
                launcher?.remove();
                return null;
            }
            if (state.launcherDelay > 0 && doc.defaultView.Date.now() - state.startedAt < state.launcherDelay) {
                return null;
            }
            const host = state.forced ? doc.body : headerActions(doc) || doc.body;
            // Avoid triggering our own observer again when nothing has changed.
            if (launcher?.parentElement === host) return launcher;
            if (launcher && menuAnchor === launcher) closeShareMenu(doc);
            launcher?.remove();
            const mounted = createLauncher(doc, actions, host !== doc.body);
            if (host === doc.body) host.appendChild(mounted);
            else host.prepend(mounted);
            return mounted;
        }

        function install(options = {}) {
            const doc = options.document || (typeof document !== 'undefined' ? document : null);
            const engine = options.engine || globalThis.ChatExporterEngine;
            if (!doc || !engine || doc.defaultView[INSTALL_FLAG]) return false;

            doc.defaultView[INSTALL_FLAG] = true;

            // ChatGPT's Share dialog creates real share links server-side, which
            // "Copy link" cannot replace. The bypass flag lets our "Share…" item
            // re-click the native button without being intercepted again.
            let bypassNativeShare = false;
            let lastShareButton = null;

            // The launcher already says "Exporting…", but a sweep takes seconds and
            // a label alone does not show it is still working. The card is optional:
            // a build without one exports exactly as before.
            const runExport = format => {
                const card = options.progress ? options.progress.create(doc) : null;
                return Promise.resolve()
                    .then(() => (engine.exportConversationFull || engine.exportConversation).call(engine, {
                        provider: 'chatgpt',
                        format,
                        onProgress: card ? card.onProgress : undefined
                    }))
                    .catch(error => {
                        if (card) card.destroy();
                        throw error;
                    });
            };

            // A full export scrolls the whole conversation, which takes seconds.
            // Say so on the launcher, and don't let a second click start a second
            // sweep fighting the first one for the scroll position.
            let exportInFlight = false;
            // The busy *state* still guards against a second sweep fighting the
            // first for the scroll position — that is the part that matters. The
            // label only speaks when there is no progress card saying it better.
            const setBusy = busy => {
                exportInFlight = busy;
                const label = doc.getElementById(LAUNCHER_ID)?.querySelector('span');
                if (!label) return;
                const cardVisible = Boolean(options.progress && doc.getElementById('chat-exporter-progress'));
                label.textContent = busy && !cardVisible ? 'Exporting…' : 'Export';
            };
            const exportSafely = format => {
                if (exportInFlight) return Promise.resolve();
                setBusy(true);
                return Promise.resolve()
                    .then(() => runExport(format))
                    .catch(error => console.error('[Chat Exporter] Export failed.', error))
                    .then(() => setBusy(false), () => setBusy(false));
            };
            const actions = {
                copyLink: options.copyLink || (() => doc.defaultView.navigator.clipboard.writeText(doc.defaultView.location.href)),
                exportZip: options.exportZip || (() => exportSafely('zip')),
                exportMarkdown: options.exportMarkdown || (() => exportSafely('markdown')),
                exportPdf: options.exportPdf || (() => exportSafely('pdf')),
                openNativeShare: options.openNativeShare || (() => {
                    if (!lastShareButton) return;
                    bypassNativeShare = true;
                    lastShareButton.click();
                })
            };

            // Nothing to export on the landing page or a brand-new chat, so the
            // launcher stays out of the way until the conversation has messages.
            const messageSelectors = engine.providers?.chatgpt?.messageSelectors || ['div[data-message-author-role]'];
            const hasConversation = options.hasConversation || (() => messageSelectors.some(selector => {
                try {
                    return Boolean(doc.querySelector(selector));
                } catch (error) {
                    return false;
                }
            }));

            const state = {
                startedAt: doc.defaultView.Date.now(),
                launcherDelay: typeof options.launcherDelay === 'number' ? options.launcherDelay : DEFAULT_LAUNCHER_DELAY,
                hasConversation
            };

            // A streaming answer fires mutations continuously, so the share-control
            // scan is coalesced instead of running per batch.
            const syncInterval = typeof options.syncInterval === 'number' ? options.syncInterval : DEFAULT_SYNC_INTERVAL;
            let syncScheduled = false;
            const scheduleLauncherSync = () => {
                if (syncInterval <= 0) {
                    syncLauncher(doc, actions, state);
                    return;
                }
                if (syncScheduled) return;
                syncScheduled = true;
                doc.defaultView.setTimeout(() => {
                    syncScheduled = false;
                    syncLauncher(doc, actions, state);
                }, syncInterval);
            };

            doc.addEventListener('click', event => {
                if (event.target.closest?.(`#${LAUNCHER_ID}`)) return;

                const shareButton = isHeaderShareButton(event.target);
                if (shareButton) {
                    if (bypassNativeShare) {
                        bypassNativeShare = false;
                        return;
                    }
                    lastShareButton = shareButton;
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    doc.getElementById(MENU_ID)
                        ? closeShareMenu(doc)
                        : openShareMenu(doc, shareButton, actions, { includeNativeShare: true });
                    return;
                }
                if (!event.target.closest?.(`#${MENU_ID}`)) closeShareMenu(doc);
            }, true);

            doc.addEventListener('keydown', event => {
                if (event.key === 'Escape') closeShareMenu(doc);
            });

            const start = () => {
                injectConversationMenuItems(doc, doc, actions);
                syncLauncher(doc, actions, state);
                const observer = new doc.defaultView.MutationObserver(records => {
                    for (const record of records) {
                        if (record.type === 'attributes') {
                            injectConversationMenuItems(doc, record.target, actions);
                        }
                        for (const node of record.addedNodes) {
                            if (node.nodeType === doc.defaultView.Node.ELEMENT_NODE) {
                                injectConversationMenuItems(doc, node, actions);
                            }
                        }
                    }
                    scheduleLauncherSync();
                });
                observer.observe(doc.documentElement, {
                    attributes: true,
                    attributeFilter: ['class', 'hidden', 'style', 'data-state', 'disabled', 'aria-disabled', 'aria-hidden', 'inert'],
                    childList: true,
                    subtree: true
                });
                // ChatGPT can settle without further mutations; re-check once the
                // header has had time to render.
                if (state.launcherDelay > 0) {
                    doc.defaultView.setTimeout(() => syncLauncher(doc, actions, state), state.launcherDelay + 100);
                }
            };

            if (doc.readyState === 'loading') {
                doc.addEventListener('DOMContentLoaded', start, { once: true });
            } else {
                start();
            }

            // Console escape hatch, so an export is always reachable even if every
            // piece of ChatGPT UI we hook into disappears.
            try {
                doc.defaultView.ChatExporter = {
                    zip: () => actions.exportZip(),
                    markdown: () => actions.exportMarkdown(),
                    pdf: () => actions.exportPdf(),
                    showLauncher: () => {
                        state.forced = true;
                        state.launcherDelay = 0;
                        return syncLauncher(doc, actions, state);
                    }
                };
            } catch (error) {
                console.warn('[Chat Exporter] Could not expose the console helper.', error);
            }
            return true;
        }

        return {
            install,
            internals: {
                injectConversationMenuItems,
                isHeaderShareButton,
                findHeaderShareButton,
                findShareItem,
                findCloneTemplate,
                syncLauncher
            }
        };
    });

    globalThis.ChatExporterUi.install({
        engine: globalThis.ChatExporterEngine,
        progress: globalThis.ChatExporterProgress
    });
})();
