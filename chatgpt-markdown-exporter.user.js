// ==UserScript==
// @name         ChatGPT Chat Exporter - Markdown
// @namespace    https://github.com/rashidazarang/chatgpt-chat-exporter
// @version      1.2.5
// @description  Export ChatGPT conversations to Markdown or PDF from the native conversation menus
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

        const ENGINE_VERSION = '1.2.5';

        // Pixels of slack when deciding the scroll container has reached its end.
        const BOTTOM_TOLERANCE = 4;

        // Scroll steps that neither advance nor capture anything before the sweep
        // gives up, so a virtualizer that drags scrollTop backwards gets retries.
        const MAX_SCROLL_STALLS = 5;

        // Wall-clock budget for a full sweep. Step counts alone can't bound it —
        // a provider that keeps changing height would hold the page for minutes.
        const DEFAULT_MAX_DURATION = 120000;
        const WIDGET_RECOVERY_GRACE = 15000;
        const MAX_WIDGET_RECOVERY_GRACE = 60000;

        // Scroll steps a sweep may take. The wall clock is the real bound; this
        // only stops a loop that costs no time. A 166-message conversation in a
        // short window needed 730 steps, so 400 cut it off halfway.
        const DEFAULT_MAX_SCROLL_STEPS = 2000;

        // How long a sweep holds the top of what is loaded, waiting for older
        // history, before taking it for the start of the conversation. Signed-in
        // ChatGPT loads history in batches that arrived 1-6 s apart on a real
        // conversation (verified live 2026-09-27).
        const HISTORY_WAIT = 8000;
        const SCROLL_CONTAINER_WAIT = 1200;

        // Wall-clock cap on reading the page's own image files after a sweep.
        // They are local, so this only guards against a read that never returns.
        const PAGE_MEDIA_MAX_DURATION = 60000;
        const IMAGE_SOURCE_WAIT = 250;
        const IMAGE_SOURCE_RETRY_WAIT = 500;
        const IMAGE_SOURCE_RETRY_STOPS = 24;
        const IMAGE_SOURCE_RETRY_DURATION = 8000;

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
        const IMAGE_BODY_TOO_LARGE = Symbol('image body exceeds byte limit');
        const DEFAULT_IMAGE_RASTERIZATION_ATTEMPTS = 3;
        const DEFAULT_IMAGE_RASTERIZATION_RETRY_DELAY_MS = 100;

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
            return replacements.reduce((result, replacement) => result.replaceAll(replacement.marker, () => replacement.value), value);
        }

        function splitMarkdownFencedBlocks(value) {
            const source = String(value ?? '');
            // Cards and choices can put fences inside list items. Protect their
            // indentation too, so cleanup never edits the code they contain.
            const pattern = /(?:^|\n)[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)*(`{3,})[^\n]*\n[\s\S]*?\n[ \t]*\1(?=\n|$)/g;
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
                codeElement?.className,
                block.getAttribute?.('data-language'),
                block.getAttribute?.('language'),
                block.getAttribute?.('lang'),
                codeElement?.getAttribute?.('data-language'),
                codeElement?.getAttribute?.('language'),
                codeElement?.getAttribute?.('lang'),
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
            const blocks = topLevelElements(queryAll(clone, 'pre, code-block, [data-testid*="code-block"], [data-test-id*="code-block"]'));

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
                remaining: limit(options.maxTotalEmbeddedImageBytes, MAX_TOTAL_EMBEDDED_IMAGE_BYTES),
                perImage: limit(options.maxEmbeddedImageBytes, MAX_EMBEDDED_IMAGE_BYTES),
                maxPixels: limit(options.maxCanvasPixels, 16 * 1024 * 1024),
                unreadableCdnPaths: new Set(),
                rasterizationAttempts: Math.min(10, Math.max(1,
                    Math.floor(limit(options.imageRasterizationAttempts, DEFAULT_IMAGE_RASTERIZATION_ATTEMPTS)))),
                rasterizationRetryDelayMs: Math.min(2000, Math.max(0,
                    Math.floor(limit(options.imageRasterizationRetryDelayMs, DEFAULT_IMAGE_RASTERIZATION_RETRY_DELAY_MS)))),
                imageReport: { observed: 0, embedded: 0, sourceLinks: 0, loadFailures: 0, captureFailures: 0,
                    unavailable: 0, notExported: 0, cdnReadFailures: 0, lateSources: 0, imageRevisitStops: 0,
                    imageSourcesRecoveredOnRevisit: 0, entries: [], fixtureSamples: [] }
            };
        }

        function observeImage(budget) {
            const report = budget?.imageReport;
            if (!report) return null;
            const entry = { index: ++report.observed, outcome: 'pending', reason: '' };
            report.entries.push(entry);
            return entry;
        }

        function recordImageOutcome(budget, outcome) {
            const report = budget?.imageReport;
            if (report && Object.prototype.hasOwnProperty.call(report, outcome)) report[outcome]++;
        }

        function finishImageReport(budget, entry, outcome, reason, element) {
            if (!entry || entry.outcome !== 'pending') return;
            recordImageOutcome(budget, outcome);
            entry.outcome = outcome;
            entry.reason = reason;
            const samples = budget.imageReport.fixtureSamples;
            if (element && outcome !== 'embedded' && outcome !== 'notExported' && samples.length < 4 &&
                !samples.some(sample => sample.reason === reason)) {
                const scope = element.closest(INTERFACE_ROOT_SELECTOR) || element.closest('picture') || element;
                samples.push({ index: entry.index, reason, markup: widgetReproMarkup(scope, `image-${entry.index}`, true) });
            }
        }

        function copyImageReport(budget) {
            const report = budget?.imageReport;
            if (!report) return undefined;
            return { ...report, entries: [...report.entries], fixtureSamples: [...report.fixtureSamples] };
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

        function inlineImageCdnPath(source) {
            try {
                const url = new URL(source);
                return url.origin === 'https://images.openai.com' && !url.username && !url.password
                    ? /^\/static-rsc(?:-\d+)?\//.exec(url.pathname)?.[0] : undefined;
            } catch (error) {
                return undefined;
            }
        }

        function canvasDataUrl(element, budget, status = null) {
            try {
                const CanvasRenderingContext2D = element.ownerDocument?.defaultView?.CanvasRenderingContext2D;
                if (typeof CanvasRenderingContext2D !== 'function') return '';

                const width = element.naturalWidth || element.width || 0;
                const height = element.naturalHeight || element.height || 0;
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
                // Cross-origin images can taint a canvas. Their original HTTPS URL
                // is still a useful fallback, while blob URLs are not portable.
                if (status) status.tainted = error?.name === 'SecurityError';
                return '';
            }
        }

        function directMediaSource(element) {
            const source = [element.currentSrc, element.getAttribute?.('src'), element.getAttribute?.('data-src')]
                .map(value => value?.trim()).find(Boolean);
            if (!source || /^[a-z][a-z\d+.-]*:/i.test(source)) return source || '';
            try {
                return new URL(source, element.ownerDocument.baseURI).href;
            } catch (error) {
                return '';
            }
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

        const WIDGET_SVG_PREFIX = /^data:image\/svg\+xml(?:;charset=utf-8)?,/i;
        const MAX_WIDGET_SVG_LENGTH = 256_000;

        function deferImage(budget, item) {
            const token = `${MARKER_PREFIX}MEDIA_${budget.deferred.size}__`;
            budget.deferred.set(token, item);
            return token;
        }

        function mediaSource(element, budget, imageTurn) {
            const diagnostic = observeImage(budget);
            const direct = directMediaSource(element);
            const maxBytes = Math.min(budget.perImage, budget.remaining);
            const imageNotReady = matches(element, 'img') && (!element.complete || !element.naturalWidth);
            // Re-drawing a blob image through a canvas as PNG made a 1.7 MB
            // generated image 2.3 MB, and 20 of them spent the whole image budget
            // before the uploads (verified live 2026-09-27). An export that can
            // wait reads the original bytes after the sweep instead; the blob
            // outlives the image being scrolled away.
            if (budget.deferred && isPageBlob(direct, element)) {
                return deferImage(budget, { url: direct, element, diagnostic });
            }
            let embedded = isSafeEmbeddedImageSource(direct, maxBytes) ? direct : '';
            if (!embedded && maxBytes > 0 && !imageNotReady) embedded = canvasDataUrl(element, budget);
            if (embedded) {
                budget.remaining -= embeddedImageSize(embedded);
                finishImageReport(budget, diagnostic, 'embedded', 'Image bytes embedded.');
                return embedded;
            }
            const pendingSvg = matches(element, 'img') &&
                direct.length <= MAX_WIDGET_SVG_LENGTH && WIDGET_SVG_PREFIX.test(direct);
            if (budget.deferred && maxBytes > 0 && (pendingSvg || isSafeRemoteImageSource(direct))) {
                return deferImage(budget, { url: direct, element, pendingSvg, diagnostic });
            }
            if (budget.deferred && imageNotReady && !direct) {
                const item = { url: '', element, diagnostic, ...imageTurn };
                if (item.scroller) {
                    item.position = imageScrollPosition(element, item.scroller);
                    item.slot = imageSlot(element, item.root);
                }
                budget.pendingImageSources.add(item);
                return deferImage(budget, item);
            }
            const captureFailed = maxBytes > 0 && !imageNotReady;
            if (isSafeRemoteImageSource(direct)) {
                finishImageReport(budget, diagnostic, 'sourceLinks', imageNotReady
                    ? 'Image was still loading; its source URL was retained.'
                    : captureFailed ? 'Canvas could not provide readable pixels; its source URL was retained.'
                        : 'Image bytes were not embedded; its source URL was retained.', element);
                if (imageNotReady) recordImageOutcome(budget, 'loadFailures');
                else if (captureFailed) recordImageOutcome(budget, 'captureFailures');
                return direct;
            }
            const reason = !direct && imageNotReady ? 'The image element had no selected source.' :
                imageNotReady ? 'The image did not decode and its source could not be exported.' :
                    'No portable image bytes or safe source URL were available.';
            finishImageReport(budget, diagnostic, 'unavailable', reason, element);
            if (imageNotReady) recordImageOutcome(budget, 'loadFailures');
            else if (captureFailed) recordImageOutcome(budget, 'captureFailures');
            return '';
        }

        function annotateMediaSources(original, clone) {
            // Keep exporter annotations outside page-controlled attributes.
            const sources = new WeakMap();
            const originalMedia = queryAll(original, 'img, canvas');
            const clonedMedia = queryAll(clone, 'img, canvas');
            originalMedia.forEach((element, index) => {
                const cloneElement = clonedMedia[index];
                if (cloneElement) sources.set(cloneElement, element);
            });
            return sources;
        }

        function decodeSvgText(text) {
            const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
            return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (entity, name) => {
                if (name[0] !== '#') return entities[name];
                const value = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
                return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
                    ? String.fromCodePoint(value) : entity;
            });
        }

        function svgTextLabels(source) {
            // Read text from the bounded SVG string. DOMParser is a Trusted Types
            // sink in Chromium, even when called with the SVG MIME type.
            const tokens = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gy;
            const stack = [];
            const labels = new Set();
            let captured = [];
            let labelDepth = 0;
            let hasRoot = false;
            let cursor = 0;
            for (const token of source.matchAll(tokens)) {
                cursor += token[0].length;
                const [, cdata, closing, tag, attributes, text] = token;
                if (!tag) {
                    if (labelDepth && cdata !== undefined) captured.push(cdata);
                    if (labelDepth && text) captured.push(decodeSvgText(text));
                    if (!stack.length && (cdata !== undefined || text?.trim())) return '';
                    continue;
                }
                if (closing) {
                    if (attributes.trim() || stack.pop() !== tag) return '';
                    if (labelDepth === stack.length + 1) {
                        const label = normalizeWhitespace(captured.join(''));
                        if (label) labels.add(label);
                        labelDepth = 0;
                        captured = [];
                    }
                    continue;
                }
                const name = tag.split(':').at(-1);
                if (!stack.length) {
                    if (hasRoot || name !== 'svg') return '';
                    hasRoot = true;
                }
                if (attributes.endsWith('/')) continue;
                stack.push(tag);
                if (!labelDepth && /^(?:title|desc|text)$/.test(name)) labelDepth = stack.length;
            }
            return cursor === source.length && !stack.length ? [...labels].join(' · ').slice(0, 2000) : '';
        }

        function svgImageLabel(element) {
            if (!matches(element, 'img[data-d-component="svg"]')) return '';
            const source = element.getAttribute('src') || '';
            const prefix = WIDGET_SVG_PREFIX.exec(source);
            if (!prefix || source.length > MAX_WIDGET_SVG_LENGTH) return '';
            try {
                return svgTextLabels(decodeURIComponent(source.slice(prefix[0].length)).replace(/^\uFEFF/, ''));
            } catch (error) {
                return '';
            }
        }

        function widgetGraphicContext(element) {
            // Walk out through transparent boxes, but never borrow a neighboring
            // card's title from a grid or carousel.
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                if (matches(parent, INTERFACE_ROOT_SELECTOR + ', [data-d-component="grid-item"], [data-d-component="carousel-item"]')) {
                    const labels = Array.from(parent.children).filter(child => matches(child,
                        'h1, h2, h3, h4, h5, h6, [data-d-component="caption"]'));
                    const label = labels.filter(child => child.compareDocumentPosition(element) & 4).at(-1) || labels[0];
                    if (label && normalizeWhitespace(label.textContent)) return normalizeWhitespace(label.textContent);
                    if (matches(parent, '[data-d-component="card"], [data-d-component="grid-item"], [data-d-component="carousel-item"]')) break;
                }
            }
            return '';
        }

        function processMedia(clone, format, replacements, mediaSources, budget, debugNodes, pageImages, imageTurn) {
            // A gallery can show the selected image and its thumbnail from one
            // blob. Deduplicate after removing controls and hidden slides.
            const blobs = new Set();
            queryAll(clone, 'img, canvas, video, audio').forEach(element => {
                const original = mediaSources.get(element);
                const tag = element.tagName.toLowerCase();
                const graphicText = svgImageLabel(element);
                const graphic = matches(element, 'img[data-d-component="svg"]');
                const contextLabel = graphic ? widgetGraphicContext(element) : '';
                const alt = normalizeWhitespace(element.getAttribute('alt') || element.getAttribute('aria-label') || element.getAttribute('title') || graphicText || contextLabel);
                const link = element.closest('a[href]');
                if (tag === 'img' && element.getAttribute('alt') === '' && !alt && link &&
                    !isUnsafeHref(link.href) && normalizeWhitespace(link.textContent)) {
                    element.remove();
                    return;
                }
                const direct = original && directMediaSource(original);
                if (/^blob:/i.test(direct)) {
                    if (blobs.has(direct)) {
                        element.remove();
                        return;
                    }
                    blobs.add(direct);
                }
                const label = tag === 'img' && alt ? `[Image: ${format === 'markdown' ? escapeMarkdownLinkText(sanitizeHtml(alt)) : alt}]` :
                    tag === 'img' ? '[Image]' :
                    tag === 'canvas' ? '[Canvas or chart]' :
                    tag === 'video' ? '[Video]' :
                    tag === 'audio' ? '[Audio]' :
                    '[Media]';

                const source = original ? mediaSource(original, budget, imageTurn) : '';
                const imageAlt = alt || (tag === 'canvas' ? 'Canvas or chart' : 'Image');

                let replacement = format === 'markdown' ?
                    (source ? `![${escapeMarkdownLinkText(imageAlt)}](${escapeMarkdownUrl(source)})` : label) :
                    addReplacement(replacements, source ?
                        `<img class="exported-media" src="${sanitizeHtml(source)}" alt="${sanitizeHtml(imageAlt)}">` :
                        `<span class="media-placeholder">${sanitizeHtml(label)}</span>`);
                if (source && format === 'markdown') pageImages?.add(replacement);
                // Text within a graphic should remain available when images are
                // disabled or a Markdown reader cannot render the image format.
                if (graphic && graphicText && !element.closest('a, pre, code, figure')) {
                    const description = format === 'markdown' ? addReplacement(replacements,
                        graphicText.replace(/[!-\/:-@\[-`{-~]/g, '\\$&')) : sanitizeHtml(graphicText);
                    replacement = format === 'markdown' ? `${replacement}\n\nGraphic text: ${description}\n\n` :
                        replacement + addReplacement(replacements, `<p>Graphic text: ${description}</p>`);
                }
                replaceOutputNode(element, createTextNode(element, replacement), debugNodes);
            });
        }

        function replaceOutputNode(original, replacement, debugNodes) {
            if (debugNodes?.has(original)) debugNodes.set(replacement, debugNodes.get(original));
            original.replaceWith(replacement);
        }

        // Markdown this pass generated for media sitting inside a link. Media is
        // processed first, so by the time a link is serialized its text already
        // contains `![alt](src)` or a `[Image: name]` placeholder.
        const GENERATED_IMAGE_MARKDOWN = /!\[(?:\\.|[^\]\\])*\]\([^)]*\)/g;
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

            if (label) return `[${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(href)})` +
                (images.length ? ` ${images.join(' ')}` : '');
            // Nothing but an image: nest it properly rather than escaping our own
            // syntax, so the picture survives and the link still works.
            if (images.length > 0) return images.map(image => `[${image}](${escapeMarkdownUrl(href)})`).join(' ');
            return `[${escapeMarkdownLinkText(href)}](${escapeMarkdownUrl(href)})`;
        }

        function processLinks(clone, format, replacements, debugNodes) {
            queryAll(clone, 'a[href]').forEach(link => {
                if (link.closest('pre, code, code-block')) return;

                const href = String(link.href || link.getAttribute('href') || '').trim();
                if (isUnsafeHref(href)) return;

                // HTML keeps its media as opaque placeholders, so nesting is
                // already correct there — <a><img></a> needs no special handling.
                const replacement = format === 'markdown'
                    ? markdownLink(link, href)
                    : addReplacement(replacements, `<a href="${sanitizeHtml(href)}">${sanitizeHtml(normalizeWhitespace(link.textContent) || href)}</a>`);

                replaceOutputNode(link, createTextNode(link, replacement), debugNodes);
            });
        }

        function tableCellText(cell) {
            // Escape only the structural pipe character; doubling backslashes here
            // garbled cells that legitimately contain them, such as paths or
            // escape sequences (issue #25).
            return normalizeWhitespace(getText(cell))
                .replace(/\|/g, '\\|') || ' ';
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
                    .map(cell => ({
                        tag: cell.tagName.toLowerCase(),
                        text: normalizeWhitespace(getText(cell))
                    })))
                .filter(row => row.length > 0);

            if (rows.length === 0) return sanitizeHtml(getText(table));

            return `<table>${rows.map(row => {
                const cells = row.map(cell => `<${cell.tag}>${sanitizeHtml(cell.text)}</${cell.tag}>`).join('');
                return `<tr>${cells}</tr>`;
            }).join('')}</table>`;
        }

        function processTables(clone, format, replacements, debugNodes) {
            topLevelElements(queryAll(clone, 'table')).forEach(table => {
                const replacement = format === 'markdown'
                    ? `\n\n${tableToMarkdown(table)}\n\n`
                    : addReplacement(replacements, tableToHtml(table));
                replaceOutputNode(table, createTextNode(table, replacement), debugNodes);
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

        function processCards(clone, format, replacements, debugNodes) {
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
                replaceOutputNode(card, createTextNode(card, replacement), debugNodes);
            });
        }

        function serializeMarkdownChildren(element, context = {}) {
            return Array.from(element.childNodes).map((node, index) => serializeMarkdownNode(node, {
                ...context,
                index
            })).join('');
        }

        function serializeMarkdownNode(node, context = {}) {
            const output = serializeMarkdownNodeContent(node, context);
            const widget = context.debugNodes?.get(node);
            if (widget) widget.content = output;
            return output;
        }

        function serializeMarkdownNodeContent(node, context) {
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
            if (matches(node, '[data-d-component="divider"]')) return '\n\n---\n\n';
            if (matches(node, '[data-d-component="grid-item"], [data-d-component="carousel-item"]')) {
                const content = serializeMarkdownChildren(node, context).trim();
                // A card is one unit even when it contains several paragraphs.
                return content ? `\n\n- ${content.replace(/\n/g, '\n  ')}\n\n` : '';
            }
            if (matches(node, ':is([data-d-component="caption"], [data-d-component="label"], [data-d-component="card"], [data-d-component="box"]):not([data-d-inline])')) {
                const content = serializeMarkdownChildren(node, context).trim();
                return content ? `\n\n${content}\n\n` : '';
            }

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

            if (tag === 'li') {
                const marker = context.listType === 'ol' ? `${(context.index || 0) + 1}. ` : '- ';
                const content = serializeMarkdownChildren(node, context).trim();
                // Nested structures are indented once per level here; the marker
                // width keeps continuation lines aligned for ordered lists too.
                const continuation = ' '.repeat(marker.length);
                const indented = splitMarkdownFencedBlocks(content).map(segment =>
                    segment.value.replace(segment.type === 'code' ? /\n/g : /\n+/g, `\n${continuation}`)).join('');
                return content ? `${marker}${indented}\n` : '';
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
            if (['div', 'section', 'article', 'main', 'message-content', 'model-response', 'user-query', 'response-element'].includes(tag)) {
                return content;
            }

            return content;
        }

        function serializeHtmlChildren(element, replacements, debugNodes) {
            return Array.from(element.childNodes).map(node => serializeHtmlNode(node, replacements, debugNodes)).join('');
        }

        function serializeHtmlNode(node, replacements, debugNodes) {
            const output = serializeHtmlNodeContent(node, replacements, debugNodes);
            const widget = debugNodes?.get(node);
            if (widget) widget.content = output;
            return output;
        }

        function serializeHtmlNodeContent(node, replacements, debugNodes) {
            if (node.nodeType === 3) {
                return sanitizeHtml(node.nodeValue || '');
            }

            if (node.nodeType !== 1) return '';

            const tag = node.tagName.toLowerCase();
            if (['script', 'style', 'button', 'svg'].includes(tag)) return '';
            if (tag === 'br') return '<br>';

            if (matches(node, '[data-d-component="divider"]')) return '<hr>';
            if (matches(node, ':is([data-d-component="caption"], [data-d-component="label"]):not([data-d-inline])')) {
                return `<p>${serializeHtmlChildren(node, replacements, debugNodes)}</p>`;
            }
            if (matches(node, INTERFACE_ROOT_SELECTOR + ', [data-d-component="grid-item"], [data-d-component="carousel-item"], [data-d-component="row"]')) {
                const content = serializeHtmlChildren(node, replacements, debugNodes).trim();
                if (!content) return '';
                const component = node.getAttribute('data-d-component');
                if (component === 'grid') {
                    return `<div class="widget-grid" style="--widget-columns:${widgetGridColumns(node)}">${content}</div>`;
                }
                if (component === 'grid-item' && matches(node.parentElement, '[data-d-component="grid"]')) {
                    const wide = node.style.getPropertyValue('--grid-item-column').trim() === `span ${widgetGridColumns(node.parentElement)}`;
                    return `<div class="widget-grid-item${wide ? ' widget-grid-full' : ''}">${content}</div>`;
                }
                if (component === 'carousel') {
                    return `<div class="widget-grid" style="--widget-columns:2">${content}</div>`;
                }
                if (component === 'carousel-item') return `<div class="widget-grid-item">${content}</div>`;
                return `<div>${content}</div>`;
            }

            const content = serializeHtmlChildren(node, replacements, debugNodes);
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
        function processSourceReferences(clone, format, replacements, debugNodes) {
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
                replaceOutputNode(element, createTextNode(element, replacement), debugNodes);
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

        const INTERFACE_ROOT_SELECTOR = '[data-d-component="card"], [data-d-component="box"], [data-d-component="grid"], [data-d-component="carousel"]';

        const INTERFACE_INPUT_SELECTOR = 'input[data-d-component="input"]';
        const WIDGET_HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"]';

        function widgetGridColumns(grid) {
            const columns = /^repeat\(\s*([1-6])\s*,\s*minmax\(\s*0(?:px)?\s*,\s*1fr\s*\)\s*\)$/.exec(grid.style.gridTemplateColumns);
            return columns ? Number(columns[1]) : 2;
        }

        function widgetMetricCells(row) {
            if (row.querySelector('img, canvas, video, audio, input, button, a[href], [role="slider"], [data-d-component="divider"]')) return [];
            if (Array.from(row.childNodes).some(node => node.nodeType === 3 && node.textContent.trim())) return [];
            return Array.from(row.children).filter(child => normalizeWhitespace(child.textContent))
                .map(cell => cell.matches('[data-d-component="box"]') && cell.children.length === 1 &&
                    cell.textContent.trim() === cell.firstElementChild.textContent.trim() ? cell.firstElementChild : cell);
        }

        function widgetChartBars(item) {
            return queryAll(item, 'div[data-d-component="box"][style]').filter(bar =>
                !bar.children.length && !normalizeWhitespace(bar.textContent) && !bar.closest('p') &&
                bar.style.backgroundColor && /^\d+(?:\.\d+)?(?:%|px)$/.test(bar.style.width) &&
                /^\d+(?:\.\d+)?(?:%|px)$/.test(bar.style.height));
        }

        function widgetChartGraphic(bars) {
            const segments = bars.map(({ style }) => {
                const width = parseFloat(style.width);
                const color = style.backgroundColor.trim();
                const fill = color === 'var(--color-surface-tertiary)' ? '#d1d5db' :
                    /^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/.test(color) ? color : '#329e86';
                const size = style.width.endsWith('%') ? `${Math.min(width, 100)}%` : `${width}px`;
                return `<span style="width:${size};background:${fill}"></span>`;
            });
            return `<span class="widget-chart-bars" aria-hidden="true">${segments.join('')}</span>`;
        }

        function prepareWidgetChartTables(containers, format, replacements, widgetRules) {
            for (const container of containers.reverse()) {
                const groups = [];
                let run = [];
                for (const item of container.childNodes) {
                    if (item.nodeType === 8 || (item.nodeType === 3 && !item.textContent.trim())) continue;
                    const row = matches(item, '[data-d-component="row"]') ? item :
                        matches(item, '[data-d-component="box"]') ? item.firstElementChild : null;
                    const cells = matches(row, '[data-d-component="row"]') ? widgetMetricCells(row) : [];
                    const isChartRow = cells.length === 2 && cells.every(cell => matches(cell, 'p') && !cell.querySelector('br, code, math')) &&
                        !item.querySelector('img, svg, canvas, video, audio, input, button, a[href], hr, [data-d-component="divider"]') &&
                        (item === row || Array.from(item.childNodes).every(child => child === row || !normalizeWhitespace(child.textContent)));
                    const bars = isChartRow ? widgetChartBars(item) : [];
                    if (bars.length) {
                        if (!run.length) groups.push(run);
                        run.push({ item, cells, bars });
                    } else {
                        run = [];
                    }
                }
                for (const group of groups) {
                    if (format === 'markdown' && group.length < 2) continue;
                    let headers = ['Label', 'Value'];
                    const previous = group[0].item.previousElementSibling;
                    const headerCells = matches(previous, '[data-d-component="row"]') ? widgetMetricCells(previous) : [];
                    if (headerCells.length === 2 && headerCells.every(cell => cell.matches('th, [role="columnheader"]') && normalizeWhitespace(cell.textContent))) {
                        headers = headerCells.map(cell => normalizeWhitespace(cell.textContent));
                        previous.remove();
                    } else {
                        const units = group.map(({ cells }) => {
                            const text = normalizeWhitespace(cells[1].textContent);
                            return /^([\p{Sc}])\s*[+-]?\d/u.exec(text)?.[1] || /\d\s*(%)$/.exec(text)?.[1] || '';
                        });
                        if (units[0] && units.every(unit => unit === units[0])) headers[1] = `Value (${units[0]})`;
                    }
                    if (format !== 'markdown') {
                        widgetRules?.(container, 'Chart table with bars');
                        const rows = group.map(({ cells, bars }) => {
                            const [label, value] = cells.map(cell => sanitizeHtml(normalizeWhitespace(cell.textContent)));
                            return `<tr><th scope="row">${label}</th><td>${value}${widgetChartGraphic(bars)}</td></tr>`;
                        });
                        const table = `<table class="widget-chart"><thead><tr>${headers.map(label => `<th scope="col">${sanitizeHtml(label)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
                        group[0].item.before(createTextNode(container, addReplacement(replacements, table)));
                        for (const { item } of group) item.remove();
                        continue;
                    }
                    widgetRules?.(container, 'Chart table');
                    const table = container.ownerDocument.createElement('table');
                    const header = table.createTHead().insertRow();
                    for (const label of headers) {
                        const cell = container.ownerDocument.createElement('th');
                        cell.textContent = escapeMarkdownLinkText(sanitizeHtml(label)).replace(/[\u0060*_]|~~/g, match => match.replace(/./g, '\\$&'));
                        header.append(cell);
                    }
                    const body = table.createTBody();
                    group[0].item.before(table);
                    for (const { item, cells } of group) {
                        const row = body.insertRow();
                        for (const cell of cells) {
                            row.insertCell().textContent = escapeMarkdownLinkText(sanitizeHtml(cell.textContent))
                                .replace(/[\u0060*_]|~~/g, match => match.replace(/./g, '\\$&'));
                        }
                        item.remove();
                    }
                }
            }
        }

        function widgetInlineLabel(element) {
            // Moving a block label into a paragraph must not keep block semantics.
            queryAll(element, '[data-d-component="label"], [data-d-component="caption"]').forEach(label => {
                label.setAttribute('data-d-inline', '');
            });
        }

        function widgetSection(container, text) {
            const paragraph = container.ownerDocument.createElement('p');
            const strong = container.ownerDocument.createElement('strong');
            strong.textContent = text;
            paragraph.append(strong);
            return paragraph;
        }

        function widgetPrefixContent(container, text) {
            const firstContent = node => Array.from(node.childNodes).find(child =>
                child.nodeType === 1 || (child.nodeType === 3 && child.textContent.trim()));
            let first = firstContent(container);
            while (matches(first, 'div')) first = firstContent(first);
            // Keep the prefix outside links, lists and code, even when they are
            // the first content in the button.
            const block = matches(first, 'p, h1, h2, h3, h4, h5, h6') ? first : container;
            block.prepend(text);
        }

        function widgetLiteralText(text, format, replacements) {
            if (format !== 'markdown') return text;
            const literal = text.replace(/[\\`*_{}\[\]()<>#!|~&]/g, '\\$&')
                .replace(/^([+-])(?=\s)/, '\\$1').replace(/^(\d+)\.(?=\s)/, '$1\\.');
            return addReplacement(replacements, literal);
        }

        function widgetControlLabels(clone) {
            const elements = [clone, ...queryAll(clone, '[id]')];
            const ids = new Map(elements.filter(node => node.id).map(node => [node.id, node]));
            const labels = new Map();
            queryAll(clone, 'label[for]').forEach(label => {
                if (!labels.has(label.htmlFor)) labels.set(label.htmlFor, []);
                labels.get(label.htmlFor).push(label);
            });
            const result = new Map();
            queryAll(clone, 'input, button, [role="checkbox"], [role="radio"]').forEach(control => {
                if (control.closest('pre, code, code-block')) return;
                const references = (control.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
                const referenced = [...new Set(references)].map(id => ids.get(id)).filter(Boolean);
                const nodes = referenced.length ? referenced :
                    labels.get(control.id) || (control.closest('label') ? [control.closest('label')] : []);
                // Explicit ARIA references can name a control from hidden text.
                const names = nodes.filter(node => !node.closest('pre, code, code-block') &&
                    (referenced.length || !node.closest(WIDGET_HIDDEN_SELECTOR)));
                result.set(control, { nodes: names, scopes: names.map(node => node.closest(INTERFACE_ROOT_SELECTOR)),
                    name: normalizeWhitespace(control.getAttribute('aria-label') || '') });
            });
            return result;
        }

        function widgetLabelContent(nodes, doc) {
            const fragment = doc.createDocumentFragment();
            nodes.forEach((node, index) => {
                if (index) fragment.append(' ');
                const copy = node.cloneNode(true);
                queryAll(copy, 'input, button, [role="checkbox"], [role="radio"]').forEach(control => control.remove());
                fragment.append(...copy.childNodes);
            });
            while (fragment.firstChild?.nodeType === 3 && !fragment.firstChild.textContent.trim()) fragment.firstChild.remove();
            while (fragment.lastChild?.nodeType === 3 && !fragment.lastChild.textContent.trim()) fragment.lastChild.remove();
            if (fragment.firstChild?.nodeType === 3) fragment.firstChild.nodeValue = fragment.firstChild.nodeValue.trimStart();
            if (fragment.lastChild?.nodeType === 3) fragment.lastChild.nodeValue = fragment.lastChild.nodeValue.trimEnd();
            return fragment;
        }

        function prepareWidgetMeaning(clone, widgetElements, options) {
            const { format, replacements, widgetRules, debugNodes, controlLabels, liveInputs } = options;
            // A named list can provide context that is absent from its visible
            // items. Preserve that semantic name in the static export, while
            // avoiding a duplicate when the same wording is already visible.
            widgetElements('[role="list"][aria-label]').forEach(list => {
                const label = normalizeWhitespace(list.getAttribute('aria-label'));
                if (!label || normalizeWhitespace(list.textContent).toLowerCase()
                    .includes(label.toLowerCase())) return;
                const previous = list.previousElementSibling;
                if (/^h[1-6]$/.test(previous?.localName || '') &&
                    normalizeWhitespace(previous.textContent).toLowerCase() === label.toLowerCase()) return;
                list.before(widgetSection(list, widgetLiteralText(label, format, replacements)));
                widgetRules?.(list, 'Accessible list name as text');
            });

            widgetElements('[data-d-component="card"]').forEach(card => {
                if (!card.closest('[data-d-component="grid-item"]')) return;
                const children = Array.from(card.children);
                const divider = children.find(child => child.matches('[data-d-component="divider"]'));
                if (!divider) return;
                const introduction = children.slice(0, children.indexOf(divider));
                const price = introduction.findIndex(child => /^h[1-6]$/.test(child.localName) &&
                    /^\p{Sc}\s*[+-]?\d[\d,.]*(?:\s*\/\s*\w+)?$/u.test(normalizeWhitespace(child.textContent)));
                if (price < 1 || !introduction.slice(0, price).some(child => normalizeWhitespace(child.textContent))) return;
                const features = children.slice(children.indexOf(divider) + 1);
                if (features.length < 2 || !features.every(child => child.matches('p'))) return;
                const list = clone.ownerDocument.createElement('ul');
                features[0].before(widgetSection(card, 'Features'), list);
                for (const feature of features) {
                    const item = clone.ownerDocument.createElement('li');
                    item.append(...feature.childNodes);
                    replaceOutputNode(feature, item, debugNodes);
                    list.append(item);
                }
                widgetRules?.(card, 'Plan features as a list');
            });
            // Keep semantic icon labels before the UI cleanup removes their SVGs.
            widgetElements('[data-d-component="icon"]').forEach(icon => {
                const label = normalizeWhitespace(icon.getAttribute('aria-label') || icon.getAttribute('title') ||
                    icon.querySelector('svg title')?.textContent || '');
                const name = icon.getAttribute('data-icon') || icon.getAttribute('data-icon-name') || icon.getAttribute('data-d-name');
                const symbol = /^(?:check|check-circle|checkmark)$/.test(name) ? '✓' : /^(?:x|x-circle|cross)$/.test(name) ? '✗' : '';
                if (!label && !symbol) return;
                const span = clone.ownerDocument.createElement('span');
                span.textContent = widgetLiteralText(`${label || symbol} `, format, replacements);
                replaceOutputNode(icon, span, debugNodes);
                widgetRules?.(span.parentElement, 'Accessible icon meaning as text');
            });

            // Inline source badges use a tiny favicon as decoration beside text.
            queryAll(clone, 'span[data-d-inline][role="button"]').forEach(badge => {
                if (badge.closest('pre, code, code-block') || !normalizeWhitespace(badge.textContent)) return;
                let changed = false;
                queryAll(badge, 'img').forEach(image => {
                    const frame = image.parentElement;
                    const width = image.style.width || frame?.style.width;
                    const height = image.style.height || frame?.style.height;
                    if (!/^\d+(?:\.\d+)?px$/.test(width) || !/^\d+(?:\.\d+)?px$/.test(height) ||
                        parseFloat(width) > 24 || parseFloat(height) > 24 ||
                        [image, frame].some(node => ['alt', 'aria-label', 'title'].some(key => normalizeWhitespace(node?.getAttribute(key))))) return;
                    image.remove();
                    changed = true;
                });
                const texts = queryAll(badge, '[data-d-component="text"][data-d-inline]');
                texts.forEach((text, index) => {
                    if (index && /^\+\d+$/.test(text.textContent.trim())) text.prepend(' ');
                });
                if (changed) widgetRules?.(badge, 'Source badge as text');
            });

            // A linked label supplies the content of an otherwise empty control.
            const controls = widgetElements('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"], button[id]');
            controls.forEach(control => {
                if (!clone.contains(control)) return;
                const association = controlLabels.get(control) || { nodes: [], name: '' };
                const label = association.nodes.length === 1 && matches(association.nodes[0], 'label') ? association.nodes[0] : null;
                const isCheck = control.matches('[role="checkbox"], [role="radio"], input[type="checkbox"], input[type="radio"]');
                if (!isCheck && (!label || normalizeWhitespace(control.textContent))) return;
                if (control.querySelector('img, canvas') || association.nodes.some(node => node.querySelector('img, canvas'))) return;
                // Replacing a shared enclosing label would also remove its other
                // controls. Preserve that structure rather than dropping fields.
                if (label?.contains(control) && queryAll(label, 'input, button, [role="checkbox"], [role="radio"]').length > 1) return;
                const content = widgetLabelContent(association.nodes, clone.ownerDocument);
                const labelText = normalizeWhitespace(content.textContent) || association.name;
                if (!normalizeWhitespace(content.textContent) && association.name) content.append(widgetLiteralText(association.name, format, replacements));
                const ownText = normalizeWhitespace(control.textContent);
                if (ownText && !association.nodes.some(node => node.contains(control)) && ownText !== labelText) {
                    if (normalizeWhitespace(content.textContent)) content.append(' — ');
                    content.append(...control.childNodes);
                }
                if (!normalizeWhitespace(content.textContent)) return;
                const item = clone.ownerDocument.createElement('li');
                let state = control.getAttribute('aria-checked');
                if (control.matches('input')) {
                    const live = liveInputs.get(control) || control;
                    state = live.indeterminate || state === 'mixed' ? 'mixed' : live.checked ? 'true' : 'false';
                }
                if (state === null && /^(?:checked|unchecked)$/.test(control.getAttribute('data-state'))) {
                    state = control.getAttribute('data-state') === 'checked' ? 'true' : 'false';
                }
                const radio = control.matches('[role="radio"], input[type="radio"]');
                const prefix = radio ? (state === 'true' ? '(selected) ' : state === 'false' ? '(not selected) ' : '') :
                    state === 'true' ? '[x] ' : state === 'false' ? '[ ] ' : state === 'mixed' ? '(partially checked) ' : '';
                item.append(content);
                if (prefix) widgetPrefixContent(item, prefix);
                widgetInlineLabel(item);
                const list = clone.ownerDocument.createElement('ul');
                list.append(item);
                widgetRules?.(control, 'Checklist item and known state');
                const target = label?.contains(control) ? label : control;
                replaceOutputNode(target, list, debugNodes);
                if (debugNodes?.has(control)) debugNodes.set(list, debugNodes.get(control));
                if (label && label !== target) label.remove();
            });

            // Group only sibling choices or grids wholly made of choice buttons.
            const choiceButtons = widgetElements('button[data-d-component="pressable"], button[data-d-component="button"]')
                .filter(button => normalizeWhitespace(button.textContent) && !button.querySelector('img, input'));
            const groups = new Map();
            for (const button of choiceButtons) {
                const item = button.parentElement;
                const grid = matches(item, '[data-d-component="grid-item"]') && item.children.length === 1 &&
                    normalizeWhitespace(item.textContent) === normalizeWhitespace(button.textContent) ? item.parentElement : null;
                const parent = matches(grid, '[data-d-component="grid"]') ? grid : item;
                if (!groups.has(parent)) groups.set(parent, new Map());
                const kind = button.getAttribute('data-d-component');
                if (!groups.get(parent).has(kind)) groups.get(parent).set(kind, []);
                groups.get(parent).get(kind).push(button);
            }
            for (const [parent, kinds] of groups) for (const [kind, buttons] of kinds) {
                if (buttons.length < 2) continue;
                const grid = matches(parent, '[data-d-component="grid"]');
                const units = buttons.map(button => grid ? button.parentElement : button);
                // Do not move captions or other content across a group of choices.
                if (units.some((unit, index) => {
                    if (!index) return false;
                    for (let node = units[index - 1].nextSibling; node && node !== unit; node = node.nextSibling) {
                        if (node.nodeType !== 8 && (node.nodeType !== 3 || node.textContent.trim())) return true;
                    }
                    return units[index - 1].nextElementSibling !== unit;
                })) continue;
                if (grid && units.length !== parent.children.length) continue;
                const list = clone.ownerDocument.createElement('ul');
                units[0].before(widgetSection(parent, kind === 'pressable' ? 'Options' : 'Actions'), list);
                buttons.forEach((button, index) => {
                    const item = clone.ownerDocument.createElement('li');
                    item.append(...button.childNodes);
                    while (item.firstChild?.nodeType === 3 && !item.firstChild.textContent.trim()) item.firstChild.remove();
                    const status = (button.matches('[aria-pressed="true"], [aria-checked="true"], [aria-selected="true"]') ? '✓ ' : '') +
                        (button.disabled || button.getAttribute('aria-disabled') === 'true' ? '(disabled) ' : '');
                    if (status) widgetPrefixContent(item, status);
                    // Choice identifiers are labels, not document sections.
                    queryAll(item, 'h1, h2, h3, h4, h5, h6').forEach(heading => {
                        const span = clone.ownerDocument.createElement('span');
                        span.append(...heading.childNodes, ' ');
                        heading.replaceWith(span);
                    });
                    widgetRules?.(button, 'Options as a list');
                    replaceOutputNode(button, item, debugNodes);
                    list.append(item);
                    if (grid) units[index].remove();
                });
                // The converted options form one list, not two grid columns for
                // the label and the list itself.
                if (grid) parent.setAttribute('data-d-component', 'box');
            }
        }

        function prepareRenderedInterface(clone, liveInputs, controlLabels, format, replacements, widgetRules, debugNodes) {
            const widgetElements = selector => [...(matches(clone, selector) ? [clone] : []), ...queryAll(clone, selector)]
                .filter(element => element.closest(INTERFACE_ROOT_SELECTOR) && !element.closest(WIDGET_HIDDEN_SELECTOR + ', pre, code, code-block'));
            const textInputTypes = new Set(['text', 'search', 'number', 'email', 'tel', 'url', 'date', 'time',
                'datetime-local', 'month', 'week', 'color']);
            const inputRegions = widgetElements(INTERFACE_INPUT_SELECTOR + ', [data-d-component="slider"]').filter(element =>
                matches(element, '[data-d-component="slider"]') ? element.querySelector('[role="slider"]') : textInputTypes.has(element.type));
            // Add section labels only to calculators with an input region followed
            // by a separate results grid. No values are calculated or inferred.
            widgetElements('[data-d-component="card"]').forEach(card => {
                const children = Array.from(card.children);
                const input = children.find(child => inputRegions.some(input => child === input || child.contains(input)));
                const results = children.find(child => child.matches('[data-d-component="grid"]') &&
                    !child.querySelector('input, button, [data-d-component="slider"]') &&
                    queryAll(child, 'h1, h2, h3, h4, h5, h6').some(heading => /\d/.test(heading.textContent)) && children.indexOf(child) > children.indexOf(input));
                if (!input || !results) return;
                if (normalizeWhitespace(input.previousElementSibling?.textContent).toLowerCase() !== 'inputs') input.before(widgetSection(card, 'Inputs'));
                if (normalizeWhitespace(results.previousElementSibling?.textContent).toLowerCase() !== 'results') results.before(widgetSection(card, 'Results'));
                widgetRules?.(card, 'Calculator inputs and results');
            });
            prepareWidgetMeaning(clone, widgetElements, { format, replacements, widgetRules, debugNodes, controlLabels, liveInputs });
            widgetElements(INTERFACE_INPUT_SELECTOR).forEach(input => {
                const liveInput = liveInputs.get(input);
                if (!liveInput?.value || !textInputTypes.has(liveInput.type)) return;
                widgetRules?.(input, 'Input value as text');
                const paragraph = clone.ownerDocument.createElement('p');
                if (format === 'markdown' && liveInput.type !== 'number') {
                    const literal = liveInput.value.replace(/[!-\/:-@\[-`{-~]/g, '\\$&');
                    paragraph.textContent = addReplacement(replacements, literal);
                } else {
                    paragraph.textContent = liveInput.value;
                }
                const association = controlLabels.get(input);
                const labels = association?.nodes || [];
                const label = labels.length === 1 && matches(labels[0], 'label') ? labels[0] : null;
                const box = input.closest(INTERFACE_ROOT_SELECTOR);
                const wrapping = label?.contains(input);
                const pairable = labels.length && labels.every(node =>
                    !node.closest('pre, code, code-block') && !node.querySelector('img, canvas, button, a[href]') &&
                    (!node.querySelector('input') || (node === label && wrapping && node.querySelectorAll('input').length === 1))) &&
                    labels.some(node => normalizeWhitespace(node.textContent));
                if (pairable) {
                    paragraph.prepend(widgetLabelContent(labels, clone.ownerDocument), ' — ');
                    widgetInlineLabel(paragraph);
                    if (wrapping) {
                        replaceOutputNode(label, paragraph, debugNodes);
                        if (debugNodes?.has(input)) debugNodes.set(paragraph, debugNodes.get(input));
                        return;
                    }
                    // Standalone ARIA references may also be section headings or
                    // prose. Copy their names without deleting that source content.
                    if (label && association.scopes[0] === box) label.remove();
                } else if (association?.name) {
                    paragraph.prepend(widgetLiteralText(association.name, format, replacements), ' — ');
                }
                replaceOutputNode(input, paragraph, debugNodes);
            });

            widgetElements('[data-d-component="slider"]').forEach(slider => {
                const thumbs = queryAll(slider, '[role="slider"]');
                if (!thumbs.length) return;
                widgetRules?.(slider, 'Slider value and range as text');
                const paragraph = clone.ownerDocument.createElement('p');
                const values = thumbs.map(thumb => thumb.getAttribute('aria-valuetext') || thumb.getAttribute('aria-valuenow')).filter(Boolean);
                const min = thumbs[0].getAttribute('aria-valuemin');
                const max = thumbs[0].getAttribute('aria-valuemax');
                const labelRow = slider.previousElementSibling;
                // Many sliders print their current value next to the label.
                const labelCells = matches(labelRow, '[data-d-component="row"]') ? widgetMetricCells(labelRow) : [];
                const visibleValue = labelCells.length === 2 && labelCells[0].matches('label, p') &&
                    (labelCells[0].matches('label') || labelCells[0].querySelector('label')) ? labelCells[1].textContent.trim() : '';
                const numberValue = text => {
                    const numeric = /^[^\d+-]*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)[^\d]*$/.exec(text);
                    return numeric ? Number(numeric[1].replace(/,/g, '')) : NaN;
                };
                const repeatsValue = values.length === 1 && visibleValue && (visibleValue === values[0] ||
                    numberValue(visibleValue) === Number(values[0]));
                const range = min !== null && max !== null ? `Range ${min} to ${max}` : '';
                let marks = queryAll(slider, '[data-mark]').map(mark => normalizeWhitespace(mark.textContent)).filter(Boolean);
                // Some slider implementations render tick labels without a mark
                // attribute. Keep their visible leaf text rather than discarding it.
                if (!marks.length) marks = queryAll(slider, '*').filter(mark => !mark.children.length &&
                    !mark.closest('[role="slider"], svg, script, style, button, [hidden], [aria-hidden="true"]'))
                    .map(mark => normalizeWhitespace(mark.textContent)).filter(Boolean);
                marks = [...new Set(marks)];
                paragraph.textContent = widgetLiteralText([repeatsValue ? '' : values.join(' to '), range, ...marks].filter(Boolean).join(' · '), format, replacements);
                slider.replaceWith(paragraph);
            });

            widgetElements('button[data-d-component="button"], button[data-d-component="pressable"]').forEach(button => {
                // Image overlay controls have accessible names but no visible label.
                if (!normalizeWhitespace(button.textContent)) return;
                widgetRules?.(button, 'Button label and selection as text');
                const wrapper = clone.ownerDocument.createElement('div');
                wrapper.setAttribute('data-d-component', 'box');
                const prefix = (button.matches('[data-d-component="button"]') ? 'Action: ' : '') +
                    (button.disabled || button.getAttribute('aria-disabled') === 'true' ? '(disabled) ' : '') +
                    (button.matches('[aria-pressed="true"], [aria-checked="true"], [aria-selected="true"]') ? '✓ ' : '');
                wrapper.append(...button.childNodes);
                if (prefix) widgetPrefixContent(wrapper, prefix);
                replaceOutputNode(button, wrapper, debugNodes);
            });

            widgetElements('strong + strong').reverse().forEach(strong => {
                if (strong.previousSibling !== strong.previousElementSibling) return;
                strong.previousElementSibling.append(...strong.childNodes);
                strong.remove();
            });

            widgetElements('h1, h2, h3, h4, h5, h6').forEach(heading => {
                // Large figures with short units are typography, not sections.
                if (!/^\s*[^\p{L}\d]*\d[\d,.]*(?:\s*[-–—]\s*[^\p{L}\d]*\d[\d,.]*)?(?:\s*(?:[%×x]|[kmbt]|months?|years?|days?|hours?|minutes?|seconds?|mins?|secs?|usd|eur|gbp))?\+?\s*$/iu.test(heading.textContent) ||
                    !heading.closest('[data-d-component="grid-item"]')) return;
                const hasCaption = [heading.parentElement, heading.closest('[data-d-component="grid-item"]')].some(parent =>
                    Array.from(parent.children).some(child => matches(child, '[data-d-component="caption"]')));
                if (!hasCaption && !/[\p{Sc}%×x+\p{L}]/u.test(heading.textContent)) return;
                const paragraph = clone.ownerDocument.createElement('p');
                paragraph.append(...heading.childNodes);
                replaceOutputNode(heading, paragraph, debugNodes);
                widgetRules?.(paragraph, 'Metric value as text');
            });

            const containers = widgetElements(INTERFACE_ROOT_SELECTOR);
            prepareWidgetChartTables(containers, format, replacements, widgetRules);
            widgetElements('[data-d-component="row"]').forEach(row => {
                const cells = widgetMetricCells(row);
                if (cells.length === 2 && cells.every(cell => cell.matches('p, label'))) {
                    widgetRules?.(row, 'Label and value on one line');
                    const paragraph = clone.ownerDocument.createElement('p');
                    paragraph.append(...cells[0].childNodes);
                    paragraph.append(' — ', ...cells[1].childNodes);
                    widgetInlineLabel(paragraph);
                    replaceOutputNode(row, paragraph, debugNodes);
                }
            });
        }

        function serializeMessageContent(element, format, options = {}) {
            const clone = element.cloneNode(true);
            const replacements = [];
            const debugWidgets = options.debugWidgets;
            const debugNodes = debugWidgets ? new WeakMap() : null;
            if (debugNodes) {
                const originals = [element, ...queryAll(element, WIDGET_DEBUG_SELECTOR)];
                const copies = [clone, ...queryAll(clone, WIDGET_DEBUG_SELECTOR)];
                originals.forEach((node, index) => {
                    const widget = debugWidgets.get(node);
                    if (widget) debugNodes.set(copies[index], widget);
                });
            }
            const recordRule = debugNodes ? (node, rule) => {
                for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
                    const widget = debugNodes.get(ancestor);
                    if (widget) widget.rules.add(rule);
                }
            } : undefined;
            const restoreWidgetOutput = cleanup => {
                for (const widget of debugWidgets.values()) {
                    if (widget.content !== undefined) widget.content = restoreReplacements(cleanup(widget.content), replacements).trim();
                }
            };

            annotatePreWrapElements(element, clone);
            const imageBudget = options.imageBudget || createImageBudget(options);
            const mediaSources = annotateMediaSources(element, clone);
            let liveInputs;
            let controlLabels;
            if (clone.querySelector(INTERFACE_ROOT_SELECTOR) || matches(clone, INTERFACE_ROOT_SELECTOR)) {
                const originalInputs = queryAll(element, 'input');
                liveInputs = new Map(queryAll(clone, 'input')
                    .map((input, index) => [input, originalInputs[index]]));
                controlLabels = widgetControlLabels(clone);
                queryAll(clone, WIDGET_HIDDEN_SELECTOR).forEach(element => {
                    if (element.closest(INTERFACE_ROOT_SELECTOR) || element.querySelector(INTERFACE_ROOT_SELECTOR)) element.remove();
                });
            }
            const citations = collectCitations(clone);
            if (options.details) options.details.citations = citations;
            processSourceReferences(clone, format, replacements, debugNodes);
            // Cards implemented as buttons disappear with the rest of the UI if
            // they are not converted first (issue #32).
            processCards(clone, format, replacements, debugNodes);
            if (liveInputs) prepareRenderedInterface(clone, liveInputs, controlLabels, format, replacements, recordRule, debugNodes);
            removeUiElements(clone);
            if (options.stripMessageMetadata) {
                queryAll(clone, MESSAGE_TIMESTAMP_SELECTOR).forEach(element => element.remove());
            }
            processCodeBlocks(clone, format, replacements);
            processMath(clone);
            processMedia(clone, format, replacements, mediaSources, imageBudget, debugNodes, options.pageImages, options.imageTurn);
            processLinks(clone, format, replacements, debugNodes);
            processTables(clone, format, replacements, debugNodes);

            const debugRoot = debugNodes?.get(clone);
            if (format === 'markdown') {
                if (isVerbatimTextElement(clone)) {
                    const text = preWrapText(clone).trim();
                    if (debugRoot) debugRoot.content = text;
                    return text;
                }

                const markdown = cleanMarkdown(serializeMarkdownChildren(clone, { replacements, debugNodes }));
                if (debugRoot) debugRoot.content = markdown;
                if (debugWidgets) restoreWidgetOutput(cleanMarkdown);
                return (restoreReplacements(markdown, replacements) + renderReferences(citations, format)).trim();
            }

            const html = (matches(clone, INTERFACE_ROOT_SELECTOR) ? serializeHtmlNode(clone, replacements, debugNodes) :
                serializeHtmlChildren(clone, replacements, debugNodes))
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            if (debugRoot) debugRoot.content = html;
            if (debugWidgets) restoreWidgetOutput(output => output.replace(/\n{3,}/g, '\n\n'));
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
            const structured = queryAll(element, 'pre, code-block, table, img, canvas, video, audio, annotation, script[type^="math/tex"]').length;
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

        function renderedInterfaceMessageId(element, provider, assistantIds) {
            const sender = identifySender(element, 1, provider);
            if (sender.reliable && sender.sender === 'You') return '';
            const ids = new Set(providerIds(providerMessageId(element, provider)).filter(id => assistantIds.has(id)));
            return ids.size === 1 ? ids.values().next().value : '';
        }

        function hasRenderedInterface(scope) {
            const hidden = '[hidden], [aria-hidden="true"]';
            return [scope, ...queryAll(scope, INTERFACE_ROOT_SELECTOR)].some(node =>
                matches(node, INTERFACE_ROOT_SELECTOR) && !node.closest(hidden));
        }

        function widgetDiagnosticMarkup(root) {
            let remaining = 32;
            const describe = (element, depth) => {
                if (remaining-- <= 0 || depth > 7) return '<!-- truncated -->';
                const tag = element.localName;
                if (!/^(?:a|article|button|canvas|div|figure|h[1-6]|img|input|label|li|p|section|span|strong|svg|table|tbody|td|tr|ul|ol)$/.test(tag)) {
                    return '<!-- element omitted -->';
                }
                const component = element.getAttribute('data-d-component');
                const attributes = [
                    /^(?:box|card|carousel|carousel-item|grid|grid-item|row|text|caption|title|image|svg|slider|input|label|button|pressable|divider|icon|spacer)$/.test(component)
                        ? ` data-d-component="${component}"` : '',
                    ...['data-message-id', 'data-message-uuid', 'data-chatgpt-search-message-ids', 'data-chatgpt-search-unit-key', 'data-turn-key', 'src']
                        .filter(name => element.hasAttribute(name)).map(name => ` ${name}="[redacted]"`),
                    ...['data-message-author-role', 'data-message-role']
                        .filter(name => /^(?:assistant|user)$/.test(element.getAttribute(name)))
                        .map(name => ` ${name}="${element.getAttribute(name)}"`),
                    element.hasAttribute('hidden') ? ' hidden' : '',
                    element.getAttribute('aria-hidden') === 'true' ? ' aria-hidden="true"' : ''
                ].join('');
                if (tag === 'img' || tag === 'input') return `<${tag}${attributes}>`;
                const children = [];
                for (const child of element.children) {
                    children.push(describe(child, depth + 1));
                    if (remaining <= 0) break;
                }
                return `<${tag}${attributes}>${children.join('')}</${tag}>`;
            };
            return describe(root, 0);
        }

        function redactWidgetText(value) {
            // Debug output can contain HTML entities inside Markdown text (for
            // example, `&#39;`). Redact the character represented by an entity,
            // rather than changing the entity spelling into invalid markup. A
            // short allowlist covers common punctuation and whitespace entities;
            // unknown names are masked completely so encoded text cannot bypass
            // redaction.
            const namedEntities = {
                amp: '&', apos: "'", gt: '>', lt: '<', quot: '"', nbsp: ' ',
                ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’',
                ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©',
                reg: '®', trade: '™', euro: '€', pound: '£', yen: '¥', cent: '¢',
                deg: '°', plusmn: '±', times: '×', divide: '÷'
            };
            const decodeEntity = entity => {
                const numeric = /^&#(?:x([\da-f]+)|(\d+));$/i.exec(entity);
                if (numeric) {
                    const codePoint = Number.parseInt(numeric[1] || numeric[2], numeric[1] ? 16 : 10);
                    if (codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) {
                        return String.fromCodePoint(codePoint);
                    }
                    return 'x';
                }
                return namedEntities[entity.slice(1, -1).toLowerCase()] ?? 'x';
            };
            let decoded = String(value);
            // A serialized text value may itself contain an escaped entity (for
            // example `&amp;quot;` in an attribute preview). Decode only a few
            // layers, enough to preserve its punctuation without unbounded work.
            for (let depth = 0; depth < 3; depth++) {
                const next = decoded.replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi, decodeEntity);
                if (next === decoded) break;
                decoded = next;
            }
            return decoded.replace(/[\p{L}\p{M}]/gu, 'x').replace(/\p{N}/gu, '0')
                .replace(/[^\s\x20-\x7e]/gu, '•');
        }

        const WIDGET_COMPONENT_NAMES = /^(?:card|box|grid|grid-item|row|col|text|caption|title|image|svg|carousel|carousel-item|slider|input|label|button|pressable|divider|icon|spacer|list|listitem)$/;
        const WIDGET_DEBUG_SELECTOR = '[data-d-component]';

        // Repro fixtures retain layout and text-node boundaries. Rebuild markup
        // from an allowlist so the downloaded HTML carries no active page code.
        function widgetReproMarkup(root, prefix, includeUnknown = false) {
            let remaining = 1200;
            const aliases = new Map();
            const alias = value => {
                if (!aliases.has(value)) aliases.set(value, `fixture-${prefix}-${aliases.size + 1}`);
                return aliases.get(value);
            };
            const describe = (node, depth) => {
                if (--remaining < 0 || depth > 64) return '<!-- fixture limit reached -->';
                if (node.nodeType === 3) return sanitizeHtml(redactWidgetText(node.nodeValue.slice(0, 500)));
                if (node.nodeType !== 1) return '';
                const name = node.localName;
                if (['script', 'style', 'iframe', 'object', 'template', 'link', 'meta'].includes(name)) return '';
                const tag = /^(?:a|article|b|blockquote|br|button|canvas|code|div|em|figure|figcaption|h[1-6]|hr|img|input|label|li|p|picture|pre|section|source|span|strong|table|tbody|td|th|thead|tr|ul|ol)$/.test(name) ? name : 'div';
                const attributes = [];
                for (const key of ['data-d-component', 'data-d-direction', 'data-d-align', 'data-d-variant', 'data-d-size', 'data-d-weight',
                    'data-d-text-align', 'data-message-author-role', 'data-message-role', 'role', 'type']) {
                    const value = node.getAttribute(key);
                    if (includeUnknown && key === 'data-d-component' && value !== null && !WIDGET_COMPONENT_NAMES.test(value)) {
                        attributes.push(' data-d-component="unknown"');
                        continue;
                    }
                    if (/^(?:assistant|user|card|box|grid|grid-item|row|col|text|caption|title|image|svg|carousel|carousel-item|slider|input|label|button|pressable|divider|icon|spacer|center|start|end|left|right|default|transparent|normal|medium|semibold|bold|xs|sm|md|lg|xl|2xl|list|listitem|number|range|checkbox|radio|group|radiogroup|columnheader|rowheader|password|hidden|search|email|tel|url|date|time|datetime-local|month|week|color|file|submit|reset)$/.test(value)) {
                        attributes.push(` ${key}="${value}"`);
                    }
                }
                for (const key of ['hidden', 'disabled', 'data-mark', 'data-d-inline', 'data-d-image-frame', 'data-d-auto-spacing', 'data-d-has-width', 'data-d-has-height']) {
                    if (node.hasAttribute(key)) attributes.push(` ${key}`);
                }
                if (tag === 'input' && node.checked) attributes.push(' checked');
                if (tag === 'input' && node.type === 'checkbox' && node.indeterminate) attributes.push(' aria-checked="mixed"');
                for (const key of ['aria-checked', 'aria-pressed', 'aria-selected', 'aria-disabled']) {
                    if (key === 'aria-checked' && tag === 'input' && node.type === 'checkbox' && node.indeterminate) continue;
                    const value = node.getAttribute(key);
                    if (/^(?:true|false|mixed)$/.test(value)) attributes.push(` ${key}="${value}"`);
                }
                for (const key of ['aria-label', 'aria-valuetext', 'title']) {
                    if (node.hasAttribute(key)) attributes.push(` ${key}="${sanitizeHtml(redactWidgetText(node.getAttribute(key)).slice(0, 200))}"`);
                }
                for (const key of ['data-state', 'data-icon', 'data-icon-name', 'data-d-name']) {
                    const value = node.getAttribute(key);
                    if (/^(?:checked|unchecked|indeterminate|on|off|check|check-circle|checkmark|x|x-circle|cross)$/.test(value)) attributes.push(` ${key}="${value}"`);
                }
                if (node.getAttribute('aria-hidden') === 'true') attributes.push(' aria-hidden="true"');
                for (const key of ['id', 'for', 'aria-labelledby', 'data-message-id', 'data-message-uuid',
                    'data-chatgpt-search-message-ids', 'data-turn-key']) {
                    const value = node.getAttribute(key);
                    if (value?.trim()) attributes.push(` ${key}="${value.trim().split(/\s+/).slice(0, 20).map(alias).join(' ')}"`);
                }
                const unitKey = node.getAttribute('data-chatgpt-search-unit-key');
                if (unitKey) {
                    const role = /:(assistant|user)$/.exec(unitKey)?.[0] || '';
                    attributes.push(` data-chatgpt-search-unit-key="${alias(unitKey)}${role}"`);
                }
                if (node.hasAttribute('alt')) attributes.push(` alt="${sanitizeHtml(redactWidgetText(node.getAttribute('alt')).slice(0, 200))}"`);
                if (tag === 'img' || tag === 'source') {
                    const source = node.getAttribute('src');
                    const graphicText = redactWidgetText(svgImageLabel(node));
                    const placeholder = node.getAttribute('data-d-component') === 'svg' || WIDGET_SVG_PREFIX.test(source || '')
                        ? 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32">' +
                            (graphicText ? `<desc>${sanitizeHtml(graphicText)}</desc>` : '') + '<rect width="64" height="32" fill="#aaa"/></svg>')
                        : /^https?:\/\//i.test(source || '') ? 'https://example.invalid/widget-image.png'
                            : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
                    for (const key of ['src', 'data-src', 'srcset', 'data-srcset']) {
                        if (node.hasAttribute(key)) attributes.push(` ${key}="${node.getAttribute(key).trim() ? sanitizeHtml(placeholder) : ''}"`);
                    }
                    const loading = node.getAttribute('loading');
                    if (loading === 'lazy' || loading === 'eager') attributes.push(` loading="${loading}"`);
                    if (node.hasAttribute('sizes')) attributes.push(' sizes="100vw"');
                    if (tag === 'source' && node.hasAttribute('media')) attributes.push(' media="(min-width: 1px)"');
                }
                if (tag === 'a' && node.hasAttribute('href')) attributes.push(' href="#example-link"');
                if (includeUnknown && tag === 'input' && !/^(?:password|hidden|file)$/.test(node.type) && node.value) {
                    attributes.push(` value="${sanitizeHtml(redactWidgetText(node.value).slice(0, 200))}"`);
                } else if (tag === 'input' && node.getAttribute('type') === 'number' && node.hasAttribute('value')) {
                    attributes.push(' value="42"');
                }
                for (const key of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow']) {
                    if (node.hasAttribute(key)) attributes.push(` ${key}="${key === 'aria-valuemin' ? 0 : key === 'aria-valuemax' ? 100 : 50}"`);
                }
                const styles = ['width', 'height', 'max-width', 'aspect-ratio', 'background-color', 'grid-template-columns', 'gap', '--grid-item-column']
                    .flatMap(key => {
                        const value = node.style?.getPropertyValue(key).trim() || '';
                        return /^(?:[\d.]+(?:px|%|rem)?|[\d.]+\s*\/\s*[\d.]+|#[\da-f]{3,8}|rgba?\([\d.,%\s]+\)|var\(--color-surface-tertiary\)|repeat\(\d+,\s*minmax\(0(?:px)?,\s*1fr\)\)|span \d+)$/i.test(value)
                            ? [`${key}:${value}`] : [];
                    });
                if (styles.length) attributes.push(` style="${styles.join(';')}"`);
                const opening = `<${tag}${attributes.join('')}>`;
                if (['br', 'hr', 'img', 'input', 'source'].includes(tag)) return opening;
                const children = [];
                for (const child of node.childNodes) {
                    children.push(describe(child, depth + 1));
                    if (remaining <= 0) break;
                }
                return `${opening}${children.join('')}</${tag}>`;
            };
            return describe(root, 0);
        }

        function redactWidgetOutput(output, format) {
            const content = output.replace(/(?:https?|blob|data|mailto|sandbox):[^\s<>"')]+/gi, '[redacted-url]');
            if (format === 'markdown') return redactWidgetText(content.slice(0, 12000));
            // Preserve the export's HTML structure in a text preview. All text
            // and attribute values are masked except the exporter's layout classes.
            const tag = /<\/?[a-z][\w-]*(?:\s+[^<>]*)?\s*\/?>/gi;
            let last = 0;
            let redacted = '';
            for (const match of content.slice(0, 12000).matchAll(tag)) {
                const name = /^<\/?([a-z][\w-]*)/i.exec(match[0])[1];
                const safeTag = /^(?:a|blockquote|br|caption|code|div|em|figure|figcaption|h[1-6]|hr|img|li|ol|p|pre|span|strong|table|tbody|td|th|thead|tr|ul|sup|sub)$/.test(name) ? name : 'element';
                const classes = / class="([^"]*)"/.exec(match[0])?.[1].split(' ').filter(value =>
                    /^(?:widget-(?:chart|chart-bars|grid|grid-item|grid-full)|exported-media|media-placeholder)$/.test(value));
                const styles = / style="([^"]*)"/.exec(match[0])?.[1].split(';').filter(value =>
                    /^(?:width:\d+(?:\.\d+)?(?:%|px)|background:(?:#[\da-f]{6}|rgb\(\d{1,3}, \d{1,3}, \d{1,3}\))|--widget-columns:[1-6])$/i.test(value));
                redacted += redactWidgetText(content.slice(last, match.index));
                redacted += `<${match[0].startsWith('</') ? '/' : ''}${safeTag}${classes?.length ? ` class="${classes.join(' ')}"` : ''}` +
                    `${styles?.length ? ` style="${styles.join(';')}"` : ''}>`;
                last = match.index + match[0].length;
            }
            return redacted + redactWidgetText(content.slice(last, 12000));
        }

        function unredactedWidgetMarkup(root) {
            const clone = root.cloneNode(true);
            const controls = 'input, textarea, option';
            const originals = [root, ...queryAll(root, controls)];
            const copies = [clone, ...queryAll(clone, controls)];
            originals.forEach((element, index) => {
                const copy = copies[index];
                if (matches(element, 'input[type="checkbox"], input[type="radio"]')) {
                    copy.toggleAttribute('checked', element.checked);
                } else if (matches(element, 'input:not([type="file"]):not([type="password"])')) {
                    copy.setAttribute('value', element.value);
                } else if (matches(element, 'textarea')) {
                    copy.textContent = element.value;
                } else if (matches(element, 'option')) {
                    copy.toggleAttribute('selected', element.selected);
                }
            });
            return clone.outerHTML;
        }

        function captureWidgetDebug(state, messageElement, provider, key, id, refresh = false) {
            const entries = state.widgetDebugEntries;
            if (!entries || identifySender(messageElement, 1, provider).sender === 'You') return;
            const redacted = state.redactWidgetDebug !== false;
            const previous = entries.get(key);
            if (previous && !refresh) return;
            const scope = messageScope(messageElement, provider);
            if (!matches(scope, WIDGET_DEBUG_SELECTOR) && !scope.querySelector(WIDGET_DEBUG_SELECTOR)) return;
            const elements = [scope, ...queryAll(scope, WIDGET_DEBUG_SELECTOR)].filter(node =>
                matches(node, WIDGET_DEBUG_SELECTOR) && !node.closest('[hidden], [aria-hidden="true"]'));
            const candidates = new Set(elements.filter(node =>
                matches(node, INTERFACE_ROOT_SELECTOR) || !WIDGET_COMPONENT_NAMES.test(node.getAttribute('data-d-component')) ||
                /^(?:slider|input|button|pressable|svg)$/.test(node.getAttribute('data-d-component'))));
            const widgets = new Map();
            const number = previous?.number ?? entries.size + 1;
            for (const node of candidates) {
                let parent = node.parentElement;
                while (parent && scope.contains(parent) && !candidates.has(parent)) parent = parent.parentElement;
                if (candidates.has(parent)) continue;
                const components = new Set([node, ...queryAll(node, WIDGET_DEBUG_SELECTOR)].filter(child => !child.closest('[hidden], [aria-hidden="true"]'))
                    .map(child => child.getAttribute('data-d-component'))
                    .map(name => redacted && !WIDGET_COMPONENT_NAMES.test(name) ? 'unknown' : name));
                const prefix = `debug-${number}-${widgets.size + 1}`;
                const markup = redacted ? widgetReproMarkup(node, prefix, true) : unredactedWidgetMarkup(node);
                widgets.set(node, { components: [...components], markup, rules: new Set() });
            }
            if (widgets.size) entries.set(key, { id, widgets, number });
        }

        function attachWidgetDebug(conversation, format, { widgetDebugEntries: entries, redactWidgetDebug }, storedEntries = [], exportedEntries) {
            if (!entries) return;
            conversation.widgetDebugRedacted = redactWidgetDebug !== false;
            const outputFor = output => conversation.widgetDebugRedacted ? redactWidgetOutput(output, format) : output;
            const idOf = entry => String(entry.message.id || entry.nodeId);
            const stored = new Map(storedEntries.map((entry, index) => [idOf(entry), { entry, index }]));
            const exported = new Map(Array.from(exportedEntries || [], ([message, entry]) => [idOf(entry), message]));
            const exportedMessages = new Set(conversation.messages);
            conversation.widgetDebug = [...entries.values()].map(({ id, message, widgets }) => {
                const record = stored.get(id);
                const displayed = exported.get(id) || (exportedMessages.has(message) ? message : null);
                const source = record ? payloadContentText(record.entry.message.content) : '';
                const parsed = mayHoldDilSource(source) ? parseDil(source) : null;
                return {
                    branchPosition: record ? record.index + 1 : undefined,
                    messageNumber: displayed ? displayed.index + 1 : undefined,
                    source: parsed?.evidence ? (conversation.widgetDebugRedacted ? widgetReproSource(parsed.nodes) : source) : '',
                    turnOutput: displayed ? outputFor(displayed.content) : undefined,
                    widgets: [...widgets.values()].map(({ components, markup, content, rules }) => {
                        if (components.includes('grid') && content?.includes('class="widget-grid"')) rules.add('Grid layout');
                        if (components.includes('carousel') && content?.includes('class="widget-grid-item')) rules.add('Carousel slides as cards');
                        return { components, markup, rules: [...rules],
                            output: displayed && message && content !== undefined ? outputFor(content) : undefined };
                    })
                };
            }).sort((a, b) => (a.branchPosition ?? a.messageNumber ?? Infinity) - (b.branchPosition ?? b.messageNumber ?? Infinity));
        }

        function widgetReproSource(nodes) {
            let remaining = 1200;
            const describe = node => {
                if (--remaining < 0) return '<!-- fixture limit reached -->';
                if (!node.name) return redactWidgetText(typeof node === 'string' ? node : node.raw || '').slice(0, 500);
                const attributes = [...node.attributes].filter(([key]) =>
                    /^(?:direction|align|justify|size|variant|label|title|href|src|alt|value|width|height|gap|columns)$/.test(key))
                    .map(([key, value]) => ` ${key}="${sanitizeHtml(redactWidgetText(value).slice(0, 200))}"`).join('');
                return `<${node.name}${attributes}>${sequence(node.children)}</${node.name}>`;
            };
            const sequence = children => {
                const result = [];
                for (const child of children) {
                    result.push(describe(child));
                    if (remaining <= 0) break;
                }
                return result.join('');
            };
            return sequence(nodes);
        }

        function widgetDiagnosticTrace(error) {
            const name = /^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|InvalidStateError|SecurityError)$/.test(error?.name)
                ? error.name : 'Error';
            const frames = String(error?.stack || '').split('\n').flatMap(line => {
                const frame = /(?:\bat\s+|^)([\w$.<>]+)[ (@].*?:(\d+):(\d+)\)?$/.exec(line.trim());
                return frame ? [`${frame[1]}:${frame[2]}:${frame[3]}`] : [];
            }).slice(0, 6);
            return [name, ...frames].join(' → ');
        }

        function captureMessage(state, messageElement, provider, format, interfaceId) {
            const key = messageKey(messageElement, provider, state.container);
            if (state.seen.has(key)) return true;
            const contentRoot = selectContentRoot(messageElement, provider);
            const messageId = providerMessageId(messageElement, provider);
            const index = state.messages.length;
            const sender = identifySender(messageElement, index, provider);
            const details = interfaceId ? {} : null;
            if (details && !hasRenderedInterface(contentRoot)) return false;
            if (state.widgetDebugEntries?.has(key)) captureWidgetDebug(state, messageElement, provider, key, interfaceId, true);
            const debugTurn = state.widgetDebugEntries?.get(key);
            const pageImages = state.pageImages && !interfaceId ? new Set() : null;
            const imageTurn = state.imageBudget.deferred ? {
                root: contentRoot, turn: messageElement, key, provider, scroller: state.container, sender,
                turnIds: interfaceId ? [interfaceId] : [...new Set(providerIds(messageId))]
            } : undefined;
            const content = serializeMessageContent(contentRoot, format, {
                stripMessageMetadata: true, imageBudget: state.imageBudget, details, debugWidgets: debugTurn?.widgets, pageImages, imageTurn
            });
            // Empty mounted turns stay eligible for a later capture.
            if (!normalizeWhitespace(content)) return false;
            state.seen.add(key);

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
            if (pageImages?.size && messageId) {
                const images = [...pageImages].filter(image => content.includes(image));
                if (images.length) state.pageImages.set(message, { content: images.join('\n\n') });
            }
            if (details) {
                state.renderedInterfaces.set(interfaceId, { message, ...details });
            }
            if (timestamp) Object.assign(message, timestamp);
            state.messages.push(message);
            if (debugTurn) debugTurn.message = message;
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
            return {
                version: ENGINE_VERSION,
                provider: provider.id,
                providerLabel: provider.assistantName,
                sourceLabel: provider.sourceLabel,
                title: extractConversationTitle(doc, provider),
                sourceUrl: options.includeSourceUrl === true ? doc.defaultView?.location?.href || '' : '',
                date: formatDate(options.date || new Date()),
                messages
            };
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
                    const marker = reference?.matched_text;
                    // content_references is not limited to web citations. Current
                    // ChatGPT payloads can include bookkeeping entries whose
                    // matched_text is a single space and which carry no URL. If we
                    // treat that as an unresolved citation, split(' ').join('')
                    // glues every word in the answer together — including headings
                    // and code. Whitespace is content, never a citation marker.
                    if (typeof marker !== 'string' || !marker.trim() || !result.includes(marker)) return;

                    const item = (Array.isArray(reference.items) ? reference.items : [])
                        .find(candidate => candidate?.url && !isUnsafeHref(String(candidate.url)));
                    if (!item) {
                        result = result.split(marker).join('');
                        return;
                    }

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
        const DIL_METADATA_KEY = /^model_dil(?:_v\d+)?$/;

        function dilFallbackMarkdown(message) {
            const metadata = message?.metadata;
            if (!metadata || typeof metadata !== 'object') return '';
            for (const key of Object.keys(metadata)) {
                if (!DIL_METADATA_KEY.test(key)) continue;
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
                const assets = parts.filter(part => part && typeof part === 'object' &&
                    typeof part.text !== 'string' && typeof part.content !== 'string');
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
                } else if (stopAt === '>' && char === '>' && depth === 0) return at + 1;
            }
            return -1;
        }

        // Literal attributes only (`url="…"`, `title='…'`). An expression value is
        // state or a handler; it is blanked first so that `choice="md"` inside an
        // onClick is never read as an attribute.
        function dilAttributes(region) {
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
                    depth = 1;
                    plain += ' ';
                    continue;
                }
                plain += char;
            }
            const attributes = new Map();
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
        function isDilBinding(source, at, end) {
            const previous = source[at - 1] || '';
            if (previous && '_^\\}$'.includes(previous)) return false;
            if (/\\[A-Za-z]+$/.test(source.slice(Math.max(0, at - 32), at))) return false;
            const inner = source.slice(at + 1, end - 1);
            return /^[\x20-\x7e]+$/.test(inner) && /^\s*[A-Za-z_$][\w$]*\s*(?:\??\.|\(|\[)/.test(inner);
        }

        function parseDil(source) {
            const root = { name: '', attributes: new Map(), children: [] };
            const stack = [root];
            const closers = dilCodeSpanClosers(source);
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
                    const line = source.slice(at, at + 256);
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
                    if (/[A-Za-z_$]/.test(next)) {
                        const end = dilScanEnd(source, at, DIL_BINDING_LIMIT, '}');
                        if (end > 0 && isDilBinding(source, at, end)) {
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
                    const tag = /^<([A-Za-z][\w-]*)/.exec(source.slice(at, at + 64));
                    if (tag && isDilComponent(tag[1])) {
                        const name = tag[1];
                        const end = dilScanEnd(source, at + tag[0].length, DIL_TAG_LIMIT, '>');
                        if (end > 0) {
                            const region = source.slice(at + tag[0].length, end - 1);
                            flush();
                            if (isDilEvidence(name, region)) evidence = true;
                            const element = { name, attributes: dilAttributes(region), children: [] };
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
            return { nodes: root.children, evidence };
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
            let code = raw.replace(/^[ \t]*\n/, '').replace(/\s+$/, '');
            if (code.trim()) {
                const lines = code.split('\n');
                let indent = Infinity;
                lines.forEach(line => {
                    if (line.trim()) indent = Math.min(indent, /^[ \t]*/.exec(line)[0].length);
                });
                code = lines.map(line => line.slice(Math.min(indent, /^[ \t]*/.exec(line)[0].length))).join('\n');
            } else {
                code = String(node.attributes.get('code') ?? node.attributes.get('content') ?? '').replace(/\s+$/, '');
            }
            if (!code.trim()) return '';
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

        function isPayloadInterfaceReply(message) {
            if (Object.entries(message.metadata || {}).some(([key, value]) => DIL_METADATA_KEY.test(key) && value)) return true;
            const source = payloadContentText(message.content);
            return mayHoldDilSource(source) && parseDil(source).evidence;
        }

        function mergeRenderedInterface(storedContent, snapshot) {
            const references = renderReferences(snapshot.citations, 'markdown');
            const live = references && snapshot.message.content.endsWith(references)
                ? snapshot.message.content.slice(0, -references.length) : snapshot.message.content;
            const stored = storedContent.trim();
            // The rendered DOM does not establish which parts of the stored reply
            // it covers. Keep the stored text as a whole when it adds content.
            if (!stored || live.trim() === stored) return live;
            return `${closeOpenFence(live)}\n\n**Stored reply (may include initial widget values)**\n\n${stored}`;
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
        function mainPayloadMessages(entries, media = false, renderedInterfaces = null) {
            const eligible = entries.filter(entry => isMainPayloadMessage(entry, media));
            const selected = eligible.filter((entry, index) => {
                // A completed report or an image is content, not a progress
                // update, even when the assistant follows it with more text.
                if (isAsyncPayloadResult(entry.message) || (media && isToolMediaMessage(entry.message))) return true;
                if (payloadMessageRole(entry.message, media) !== 'assistant') return true;
                return payloadMessageRole(eligible[index + 1]?.message, media) !== 'assistant';
            });
            if (!renderedInterfaces?.size) return selected;
            const main = new Set(selected);
            return entries.filter(entry => main.has(entry) || renderedInterfaces.has(String(entry.message.id || entry.nodeId)));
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
                const fileId = attachment?.id || attachment?.file_id || '';
                const mimeType = String(attachment?.mime_type || attachment?.content_type || '');
                add({
                    kind: /^image\//i.test(mimeType) ? 'image' : 'file',
                    fileId: String(fileId || ''),
                    name: String(attachment?.name || attachment?.filename || fileId || ''),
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

        async function readImageBody(response, maxBytes) {
            if (!response.ok) return null;
            const contentType = String(response.headers?.get?.('content-type') || '');
            if (/application\/json/i.test(contentType)) return readJsonBody(response);
            const declaredSize = Number(response.headers?.get?.('content-length') || 0);
            if (maxBytes <= 0 || declaredSize > maxBytes) {
                await response.body?.cancel?.();
                return IMAGE_BODY_TOO_LARGE;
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
                            return IMAGE_BODY_TOO_LARGE;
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
            return bytes.byteLength <= maxBytes ? bytes : IMAGE_BODY_TOO_LARGE;
        }

        function storedImageRequestFailure(response) {
            if (response?.ok) return '';
            return Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599
                ? `ChatGPT returned HTTP ${response.status} for the stored image.`
                : 'The stored image request timed out or failed to complete.';
        }

        async function fetchPayloadImage(doc, descriptor, options) {
            if (!descriptor.fileId) return { reason: 'The stored image record did not include a file ID.' };
            const timeout = attachmentRequestTimeout(doc, options);
            const timeLimitReason = 'The time limit for stored image downloads was reached.';
            if (timeout <= 0) return { reason: timeLimitReason };
            const budget = options.imageBudget;
            const maxBytes = Math.min(budget.perImage, budget.remaining);
            const sizeReason = budget.remaining < budget.perImage
                ? 'The image exceeded the remaining space in the export’s image byte budget.'
                : 'The image exceeded the per-image byte limit.';
            // The metadata response can supply an image link even with no room
            // left for bytes. Cancel any direct image body that exceeds the limit.
            const request = (url, requestTimeout) => fetchWithTimeout(doc, url, {
                headers: chatGptAuthHeaders(options.chatGptAuth)
            }, requestTimeout, response => readImageBody(response, maxBytes));
            const endpoint = `/backend-api/files/download/${encodeURIComponent(descriptor.fileId)}?inline=true`;
            let response = await request(endpoint, timeout);
            const failure = storedImageRequestFailure(response);
            if (failure) return { reason: failure };

            let source;
            if (/application\/json/i.test(response.headers?.get?.('content-type') || '')) {
                const metadata = response.body;
                // This endpoint reports failure as HTTP 200 with an error envelope,
                // so response.ok says nothing about whether a file came back.
                if (metadata?.status === 'error') return { reason: 'ChatGPT returned an error for the stored image.' };
                const downloadUrl = metadata?.download_url || metadata?.downloadUrl || metadata?.url;
                const url = typeof downloadUrl === 'string' && isSafeRemoteImageSource(downloadUrl) ? new URL(downloadUrl) : null;
                if (url?.protocol !== 'https:' || url.username || url.password) {
                    return { reason: 'ChatGPT did not return a usable HTTPS download URL for the stored image.' };
                }
                source = { sourceUrl: downloadUrl, external: true };
                if (maxBytes <= 0) return { ...source, reason: sizeReason };
                const downloadTimeout = attachmentRequestTimeout(doc, options);
                if (downloadTimeout <= 0) return { ...source, reason: timeLimitReason };

                // The link points at a signed CDN URL. Sending the bearer token
                // there would hand the reader's ChatGPT credentials to a
                // third-party host, so only a same-origin hop stays authenticated.
                if (!isSameOrigin(doc, downloadUrl)) {
                    const { embedded, blocked, tooLarge } = await readPortableImage(doc, downloadUrl, budget, downloadTimeout, maxBytes, descriptor.mimeType);
                    return embedded || { ...source, blocked, reason: tooLarge ? sizeReason :
                        'The cross-origin image bytes could not be read; the original CDN URL was kept.' };
                }
                response = await request(downloadUrl, downloadTimeout);
                const downloadFailure = storedImageRequestFailure(response);
                if (downloadFailure) return { reason: downloadFailure };
            }
            if (response.body === IMAGE_BODY_TOO_LARGE) return { ...source, reason: sizeReason };
            return encodeDownloadedImage(response, doc, maxBytes, descriptor.mimeType) ||
                { reason: 'The stored image response contained no usable raster image bytes.' };
        }

        async function readPayloadImage(doc, descriptor, options) {
            const budget = options.imageBudget;
            const diagnostic = observeImage(budget);
            const image = await fetchPayloadImage(doc, descriptor, options);
            if (image.dataUrl) {
                budget.remaining -= image.size;
                finishImageReport(budget, diagnostic, 'embedded', 'Image bytes retrieved from ChatGPT and embedded.');
            } else if (image.external) {
                if (image.blocked) recordImageOutcome(budget, 'cdnReadFailures');
                finishImageReport(budget, diagnostic, 'sourceLinks', image.reason);
            } else {
                recordImageOutcome(budget, 'loadFailures');
                finishImageReport(budget, diagnostic, 'unavailable', image.reason);
                return null;
            }
            return image;
        }

        async function readPortableImage(doc, url, budget, timeout, maxBytes, fallbackType) {
            if (timeout <= 0) return {};
            const cdnPath = inlineImageCdnPath(url);
            // The inline CDN serves whole families of images with the same
            // response policy. Stop repeating a failed browser read in that
            // family. The original source stays available as an image link.
            if (cdnPath && budget?.unreadableCdnPaths.has(cdnPath)) return { blocked: true };
            const response = await fetchWithTimeout(doc, url,
                { credentials: 'omit', redirect: fallbackType && !cdnPath ? 'follow' : 'error' },
                timeout, result => readImageBody(result, maxBytes));
            if (!response && cdnPath) {
                budget?.unreadableCdnPaths.add(cdnPath);
                return { blocked: true };
            }
            return { embedded: encodeDownloadedImage(response, doc, maxBytes, fallbackType),
                tooLarge: response?.body === IMAGE_BODY_TOO_LARGE };
        }

        function encodeDownloadedImage(response, doc, maxBytes, fallbackType) {
            if (!response?.ok) return null;
            const contentType = String(response.headers?.get?.('content-type') || '');
            const mimeType = contentType && !/^application\/octet-stream(?:;|$)/i.test(contentType)
                ? imageMimeType(contentType) : imageMimeType(fallbackType);
            if (!mimeType) return null;
            const declaredSize = Number(response.headers?.get?.('content-length') || 0);
            if (declaredSize > maxBytes) return null;

            const bytes = response.body;
            if (!(bytes instanceof Uint8Array)) return null;
            if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
            const dataUrl = bytesToDataUrl(bytes, mimeType, doc);
            return dataUrl ? { dataUrl, size: bytes.byteLength } : null;
        }

        async function rasterizePendingSvg(doc, url, budget, until) {
            // A lazy carousel image may still be off screen after the sweep.
            // A detached eager image decodes in image mode without mounting SVG.
            const image = doc.createElement('img');
            const win = getWindow(doc);
            image.src = url;
            const decoded = await waitForImageDecode(image, win, Math.min(METADATA_FETCH_TIMEOUT, until - now(win)));
            return decoded ? retryImageRasterization(image, budget, win, until, directMediaSource(image)) : '';
        }

        async function waitForImageDecode(image, win, timeout) {
            if (typeof image?.decode !== 'function' || timeout <= 0) {
                return Boolean(image?.complete && image?.naturalWidth > 0);
            }
            let timer;
            let decoded = false;
            try {
                await Promise.race([
                    Promise.resolve().then(() => image.decode()).then(() => { decoded = true; }).catch(() => {}),
                    new Promise(resolve => { timer = win.setTimeout(resolve, timeout); })
                ]);
            } finally {
                win.clearTimeout(timer);
            }
            return decoded || Boolean(image.complete && image.naturalWidth > 0);
        }

        async function retryImageRasterization(image, budget, win, until, url) {
            const attempts = budget.rasterizationAttempts;
            const delayMs = budget.rasterizationRetryDelayMs;
            for (let attempt = 0; attempt < attempts; attempt++) {
                if (now(win) >= until || directMediaSource(image) !== url) break;
                const status = {};
                const dataUrl = canvasDataUrl(image, budget, status);
                if (dataUrl || status.tainted || attempt === attempts - 1) return dataUrl;
                const remaining = until - now(win);
                if (remaining <= 0) break;
                if (delayMs > 0) await new Promise(resolve => win.setTimeout(resolve, Math.min(delayMs, remaining)));
            }
            return '';
        }

        function imageSlot(element, root) {
            const path = [];
            for (let node = element; node && node !== root; node = node.parentElement) {
                if (!node.parentElement) return null;
                path.push([Array.from(node.parentElement.children).indexOf(node), node.localName]);
            }
            const slot = { path: path.reverse(), alt: element.getAttribute('alt'), label: element.getAttribute('aria-label') };
            slot.uniqueLabel = Boolean(normalizeWhitespace(slot.alt) || normalizeWhitespace(slot.label)) &&
                queryAll(root, 'img').filter(image => hasImageSlotLabel(image, slot)).length === 1;
            return slot;
        }

        function hasImageSlotLabel(element, slot) {
            return element.getAttribute('alt') === slot.alt && element.getAttribute('aria-label') === slot.label;
        }

        function imageInSlot(root, slot) {
            if (!slot) return null;
            let element = root;
            for (const [index, tag] of slot.path) {
                element = element.children[index];
                if (element?.localName !== tag) {
                    element = null;
                    break;
                }
            }
            if (element?.localName === 'img' && hasImageSlotLabel(element, slot)) return element;
            if (!slot.uniqueLabel) return null;
            const candidates = queryAll(root, 'img').filter(image => hasImageSlotLabel(image, slot));
            return candidates.length === 1 ? candidates[0] : null;
        }

        function scrollerViewportTop(scroller) {
            const doc = scroller.ownerDocument;
            return scroller === doc.scrollingElement || scroller === doc.documentElement
                ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
        }

        function imageScrollPosition(element, scroller) {
            if (!scroller.contains(element)) return undefined;
            let box = element;
            while (box !== scroller && !box.getClientRects().length) box = box.parentElement;
            if (box === scroller) return undefined;
            const { top, bottom } = scrollRange(scroller);
            const offset = box.getBoundingClientRect().top - scrollerViewportTop(scroller);
            return Math.max(top, Math.min(bottom, scroller.scrollTop + offset - scroller.clientHeight / 3));
        }

        function imageStillInTurn({ element, root, turn, key, mountedKey, provider, scroller }) {
            return element.isConnected && root?.contains(element) && messageKey(turn, provider, scroller) === (mountedKey ?? key);
        }

        function rebindPendingImages(budget, candidates, provider, scroller, revisiting = false) {
            const needsBinding = [...budget.pendingImageSources].filter(item => item.slot && item.turnIds.length && !imageStillInTurn(item));
            if (!needsBinding.length || !candidates.length) return;
            const turns = candidates.map(turn => ({ turn, ids: providerIds(providerMessageId(turn, provider)) }));
            for (const item of needsBinding) {
                const matching = turns.filter(({ turn, ids }) => {
                    if (!item.turnIds.every(id => ids.includes(id))) return false;
                    const sender = identifySender(turn, 1, provider);
                    return !sender.reliable || !item.sender.reliable || sender.sender === item.sender.sender;
                });
                if (matching.length !== 1) continue;
                const { turn } = matching[0];
                if (revisiting) item.revisitTurnReached = true;
                const root = selectContentRoot(turn, provider);
                const element = imageInSlot(root, item.slot);
                if (!element) continue;
                Object.assign(item, { turn, root, element, scroller, mountedKey: messageKey(turn, provider, scroller) });
                if (scroller) item.position = imageScrollPosition(element, scroller) ?? item.position;
            }
        }

        function refreshPendingImageSources(budget) {
            for (const item of budget.pendingImageSources) {
                if (!imageStillInTurn(item)) continue;
                const source = directMediaSource(item.element);
                if (!source) continue;
                item.url = source;
                item.pendingSvg = source.length <= MAX_WIDGET_SVG_LENGTH && WIDGET_SVG_PREFIX.test(source);
                item.lateSource = true;
                budget.pendingImageSources.delete(item);
            }
        }

        async function waitForPendingImageSources(budget, scroller, wait, timeout) {
            refreshPendingImageSources(budget);
            if (timeout <= 0 || !budget.pendingImageSources.size) return;
            const viewportTop = scroller ? scrollerViewportTop(scroller) : 0;
            const visible = [...budget.pendingImageSources].filter(item => {
                if (item.waited || !imageStillInTurn(item)) return false;
                if (!scroller) return true;
                const { element } = item;
                if (!scroller.contains(element) || !element.getClientRects().length) return false;
                const bounds = element.getBoundingClientRect();
                return bounds.bottom >= viewportTop && bounds.top < viewportTop + scroller.clientHeight;
            });
            if (!visible.length) return;
            visible.forEach(item => { item.waited = true; });
            // Wait together for this viewport's images. A placeholder that never
            // gets a source must not stall every subsequent scroll step.
            await wait(Math.min(IMAGE_SOURCE_WAIT, timeout));
            refreshPendingImageSources(budget);
        }

        async function revisitPendingImageSources(budget, scroller, provider, selector, wait, deadline, remainingSteps) {
            refreshPendingImageSources(budget);
            const doc = scroller.ownerDocument;
            const win = getWindow(doc);
            const pending = [...budget.pendingImageSources].sort((a, b) => Number(Boolean(a.waited)) - Number(Boolean(b.waited)));
            const positionOf = item => (imageStillInTurn(item) ? imageScrollPosition(item.element, scroller) : undefined) ?? item.position;
            const retryDeadline = Math.min(deadline, now(win) + IMAGE_SOURCE_RETRY_DURATION);
            const stopLimit = Math.min(IMAGE_SOURCE_RETRY_STOPS, remainingSteps);
            const visitedPositions = new Map();
            let stops = 0;
            // Hydrated turns can change the height between an image and the scroll
            // edge. Try each recorded position first, then probe nearby viewports
            // for unresolved turns without sweeping the whole transcript again.
            probes: for (const offset of [0, -0.75, 0.75, -1.5, 1.5]) {
                const attempted = new Set();
                for (const item of pending) {
                    if (stops >= stopLimit || now(win) >= retryDeadline || !scroller.isConnected) break probes;
                    if (item.url || attempted.has(item) || (offset && item.revisitMatched)) continue;
                    const position = positionOf(item);
                    if (position === undefined) continue;
                    const range = scrollRange(scroller);
                    const target = Math.round(Math.max(range.top, Math.min(range.bottom, position + offset * scroller.clientHeight)));
                    const group = pending.filter(candidate => !candidate.url && !attempted.has(candidate) &&
                        candidate.key === item.key && !visitedPositions.get(candidate)?.has(target) &&
                        Math.abs(positionOf(candidate) - position) < scroller.clientHeight / 2);
                    if (!group.length) continue;
                    scroller.scrollTop = target;
                    const until = Math.min(retryDeadline, now(win) + IMAGE_SOURCE_RETRY_WAIT);
                    for (const candidate of group) {
                        if (!visitedPositions.has(candidate)) visitedPositions.set(candidate, new Set());
                        visitedPositions.get(candidate).add(target);
                        attempted.add(candidate);
                        candidate.revisitAttempted = true;
                    }
                    stops++;
                    while (now(win) < until && group.some(candidate => !candidate.url)) {
                        rebindPendingImages(budget, findMessageCandidates(doc, selector), provider, scroller, true);
                        for (const candidate of group) {
                            if (imageStillInTurn(candidate)) candidate.revisitMatched = true;
                        }
                        refreshPendingImageSources(budget);
                        if (group.some(candidate => !candidate.url)) await wait(Math.max(0, Math.min(50, until - now(win))));
                    }
                }
            }
            budget.imageReport.imageRevisitStops = stops;
            budget.imageReport.imageSourcesRecoveredOnRevisit = pending.filter(item => item.url).length;
        }

        // Prefer original image bytes. When they cannot be read, wait for the
        // browser to decode the image before retrying canvas capture.
        async function resolveDeferredMedia(messages, budget, doc, format, onImage, debugEntries) {
            const deferred = budget?.deferred;
            if (!deferred || deferred.size === 0) return;
            budget.deferred = null;
            const win = getWindow(doc);
            const fragments = debugEntries ? [...debugEntries.values()].filter(turn => turn.message)
                .flatMap(turn => [...turn.widgets.values()].filter(widget => widget.content !== undefined)) : [];
            const allMessages = [...messages, ...fragments];
            const mediaMarker = new RegExp(`${MARKER_PREFIX}MEDIA_\\d+__`, 'g');
            const usedTokens = new Set(allMessages.flatMap(message => String(message.content).match(mediaMarker) || []));
            const tokens = [...deferred.keys()].filter(token => usedTokens.has(token));
            const until = now(win) + Math.max(PAGE_MEDIA_MAX_DURATION,
                Math.min(ATTACHMENT_MAX_DURATION, tokens.length * ATTACHMENT_TIME_PER_IMAGE));
            for (const [token, item] of deferred) {
                if (!usedTokens.has(token)) {
                    finishImageReport(budget, item.diagnostic, 'notExported', 'Image was detected but did not appear in exported content.', item.element);
                }
            }
            const resolved = new Map();
            const embeddedByUrl = new Map();
            for (const [index, token] of tokens.entries()) {
                const { url, element, pendingSvg, diagnostic, lateSource, waited, revisitMatched, revisitTurnReached, revisitAttempted } = deferred.get(token);
                const maxBytes = Math.min(budget.perImage, budget.remaining);
                const remote = isSafeRemoteImageSource(url);
                const cachedData = embeddedByUrl.get(url);
                let dataUrl = cachedData || (isSafeEmbeddedImageSource(url, maxBytes) ? url : '');
                let decoded = false;
                let blocked = false;
                if (lateSource) recordImageOutcome(budget, 'lateSources');
                if (!dataUrl && maxBytes > 0 && (remote || isPageBlob(url, element))) {
                    const timeout = Math.min(METADATA_FETCH_TIMEOUT, until - now(win));
                    const result = await readPortableImage(doc, url, budget, timeout, maxBytes);
                    dataUrl = result.embedded?.dataUrl || '';
                    blocked = result.blocked;
                    if (!dataUrl && directMediaSource(element) === url) {
                        decoded = await waitForImageDecode(element, win, Math.min(METADATA_FETCH_TIMEOUT, until - now(win)));
                        if (decoded) dataUrl = await retryImageRasterization(element, budget, win, until, url);
                    }
                } else if (!dataUrl && maxBytes > 0 && pendingSvg) {
                    dataUrl = await rasterizePendingSvg(doc, url, budget, until);
                }
                let source = dataUrl;
                if (dataUrl) {
                    if (!cachedData) {
                        budget.remaining -= embeddedImageSize(dataUrl);
                        embeddedByUrl.set(url, dataUrl);
                    }
                    finishImageReport(budget, diagnostic, 'embedded', 'Image bytes embedded after deferred capture.');
                } else if (remote) {
                    // The page can display this URL without exposing its bytes to
                    // fetch. Keep it as an image link when CORS or canvas taint
                    // prevents an embedded copy.
                    source = url;
                    const reason = maxBytes <= 0 ? 'Image embedding byte budget was exhausted.' :
                        now(win) >= until ? 'Image recovery reached its time limit.' :
                        blocked ? 'The browser could not read bytes from the OpenAI inline image CDN.' :
                        'Image download and canvas capture did not yield portable image bytes.';
                    finishImageReport(budget, diagnostic, 'sourceLinks', reason, element);
                    if (blocked) recordImageOutcome(budget, 'cdnReadFailures');
                } else {
                    const reason = url ? 'Deferred image capture failed and no safe source URL could be retained.' :
                        revisitMatched ? 'The matching image still had no selected source after revisiting its turn.' :
                        revisitTurnReached ? 'The turn remounted, but its image could not be matched to the capture.' :
                        revisitAttempted ? 'The turn could not be found during the image retry.' :
                        waited ? 'The image element still had no selected source after waiting.' :
                            'The image element had no selected source when its turn was captured.';
                    finishImageReport(budget, diagnostic, 'unavailable', reason, element);
                }
                if (!dataUrl && maxBytes > 0) recordImageOutcome(budget, decoded || pendingSvg ? 'captureFailures' : 'loadFailures');
                resolved.set(token, source && (format === 'markdown' ? escapeMarkdownUrl(source) : sanitizeHtml(source)));
                onImage?.(index + 1, tokens.length);
            }
            for (const message of allMessages) {
                let content = String(message.content);
                for (const token of new Set(content.match(mediaMarker))) {
                    const source = resolved.get(token);
                    if (source) {
                        content = content.split(token).join(source);
                        continue;
                    }
                    const label = alt => alt && alt !== 'Image' ? `[Image: ${alt}]` : '[Image]';
                    content = format === 'markdown'
                        ? content.replace(new RegExp(`!\\[((?:\\\\.|[^\\]\\\\])*)\\]\\(${token}\\)`, 'g'), (match, alt) => label(alt))
                        : content.replace(new RegExp(`<img class="exported-media" src="${token}" alt="([^"]*)">`, 'g'),
                            (match, alt) => `<span class="media-placeholder">${label(alt)}</span>`);
                }
                message.content = content;
            }
        }

        // Renders a payload message the DOM never showed us. Its parts are the
        // markdown the model actually produced, which is exactly what a markdown
        // export wants; HTML exports escape it and keep the paragraph breaks.
        function payloadMessageToExport(entry, assistantName, format, doc, options = {}) {
            const message = payloadRenderableMessage(entry.message);
            const isUser = payloadMessageRole(message) === 'user';
            const source = options.preferInterfaceSource
                ? payloadContentText(entry.message.content)
                : payloadContentText(message.content);
            // An interface reply with no stored fallback is converted from its
            // source (issue #47). A prompt is the reader's own text, and a Deep
            // Research report is a document; neither is ever rewritten.
            const isInterfaceCandidate = !isUser && (options.preferInterfaceSource || !fallbackMessages.has(message)) &&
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
            const mainEntries = mainPayloadMessages(entries, true, options.renderedInterfaces);
            if (mainEntries.length === 0) return null;

            const recaps = payloadReasoningRecaps(entries, true);
            const messages = [];
            const imageBudget = options.imageBudget;
            const rendered = mainEntries.map(entry => {
                const id = String(entry.message.id || entry.nodeId);
                const snapshot = options.renderedInterfaces?.get(id);
                const interfaceMarked = options.interfaceIds?.has(id);
                const source = payloadContentText(entry.message.content);
                const parsedSource = interfaceMarked && !snapshot && mayHoldDilSource(source) ? parseDil(source) : null;
                const preferInterfaceSource = Boolean(interfaceMarked && parsedSource?.evidence);
                const fallbackAvailable = Boolean(dilFallbackMarkdown(entry.message));
                const hasWidget = Boolean(snapshot || interfaceMarked || parsedSource?.evidence);
                const recoverySource = !hasWidget ? '' : snapshot ? 'DOM snapshot' :
                    preferInterfaceSource ? 'stored interface source' : fallbackAvailable ? 'stored fallback' : 'unavailable';
                return {
                    entry, id, recoverySource,
                    message: payloadMessageToExport(entry, provider.assistantName, format, doc, {
                        allowEmpty: true, preferInterfaceSource
                    }),
                    descriptors: payloadAttachmentDescriptors(payloadRenderableMessage(entry.message))
                };
            }).filter(item => item.message);
            const widgetRecoverySummary = { domSnapshot: 0, storedInterfaceSource: 0, storedFallback: 0, unavailable: 0 };
            const recoveryKey = {
                'DOM snapshot': 'domSnapshot', 'stored interface source': 'storedInterfaceSource',
                'stored fallback': 'storedFallback', unavailable: 'unavailable'
            };
            const recoveryByMessage = new Map();
            for (const item of rendered) {
                if (!item.recoverySource) continue;
                widgetRecoverySummary[recoveryKey[item.recoverySource]]++;
                recoveryByMessage.set(item.id, item.recoverySource);
            }
            const images = rendered.reduce((count, item) =>
                count + item.descriptors.filter(descriptor => descriptor.kind === 'image').length, 0);
            const exportedEntries = new Map();
            const unsavedReplies = interruptedWithoutReply(entries, mainEntries);
            const imageOptions = { ...options, metadataDeadline: attachmentDeadline(doc, options, images, options.outerDeadline) };
            let imagesRead = 0;

            for (const { entry, id, message, descriptors } of rendered) {
                const snapshot = options.renderedInterfaces?.get(id);
                if (snapshot) {
                    message.content = mergeRenderedInterface(message.content, snapshot);
                } else if (options.pageImages?.has(id)) {
                    appendMessageEnrichment(message, options.pageImages.get(id).content, null);
                }
                for (const descriptor of descriptors) {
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

                    const image = await readPayloadImage(doc, descriptor, imageOptions);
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
                    if (image) {
                        const src = image.external ? escapeMarkdownUrl(image.sourceUrl) : image.dataUrl;
                        appendMessageEnrichment(message, `![${escapeMarkdownLinkText(name)}](${src})`, null, needle);
                    } else {
                        appendMessageEnrichment(message, `[Image: ${name}]`, null, needle);
                    }
                }

                const recap = recaps.get(String(entry.message.id || entry.nodeId));
                if (options.includeReasoning !== false) prependReasoning(message, recap, format);

                const citations = new Map((snapshot?.citations || []).map(citation => [citation.href, citation]));
                for (const citation of payloadCitations(payloadRenderableMessage(entry.message))) {
                    citations.set(citation.href, citation);
                }
                if (citations.size > 0) {
                    message.content = `${message.content}${renderReferences([...citations.values()], format)}`.trim();
                }

                if (message.senderType === 'assistant' && isInterruptedPayloadMessage(entry)) {
                    message.content = `${message.content}\n\n*${INTERRUPTED_NOTE}*`.trim();
                }

                // A turn with neither text nor media has nothing to export.
                if (!normalizeWhitespace(message.content)) continue;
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
            conversation.expectedMessages = mainEntries.filter(entry => isRenderablePayloadEntry(entry) ||
                options.renderedInterfaces?.has(String(entry.message.id || entry.nodeId))).length;
            conversation.unreachedMessages = Math.max(0, conversation.expectedMessages - exportedEntries.size);
            conversation.unresolvedReports = entries.unresolvedReports || 0;
            conversation.missedMessages = 0;
            conversation.recoveredMessages = 0;
            // A payload is authoritative only for the messages we can render;
            // missing reports or unsupported empty records still leave holes.
            conversation.unfinishedMessages = hasUnfinishedPayloadMessages(entries);
            conversation.complete = conversation.unreachedMessages === 0 && conversation.unresolvedReports === 0 && !conversation.unfinishedMessages;
            conversation.metadataStatus = 'enriched';
            conversation.imageReport = copyImageReport(imageBudget);
            if (options.missingWidgetSnapshots?.size) {
                const exportedNumbers = new Map(Array.from(exportedEntries, ([message, entry]) => [entry, message.index + 1]));
                let metadataOnly = 0;
                conversation.missingWidgetSnapshots = entries.flatMap((entry, index) => {
                    const issue = options.missingWidgetSnapshots.get(String(entry.message.id || entry.nodeId));
                    if (!issue) return [];
                    const stored = entry.message;
                    const metadataKeys = Object.keys(stored.metadata || {}).filter(key => DIL_METADATA_KEY.test(key));
                    const source = payloadContentText(stored.content);
                    const parsed = mayHoldDilSource(source) ? parseDil(source) : null;
                    const messageNumber = exportedNumbers.get(entry);
                    // Progress records can carry a widget marker and a fallback
                    // alongside the final reply. A marker alone does not establish
                    // that an otherwise unobserved, superseded record rendered.
                    if (!messageNumber && !issue.markup && !parsed?.evidence) {
                        metadataOnly++;
                        return [];
                    }
                    return [{
                        ...issue, branchPosition: index + 1, messageNumber,
                        metadataKeys, hasFallback: Boolean(dilFallbackMarkdown(stored)), sourceLength: source.length,
                        hasInterfaceSource: Boolean(parsed?.evidence),
                        recoverySource: recoveryByMessage.get(String(stored.id || entry.nodeId)) || 'unavailable',
                        reproSource: parsed?.evidence ? widgetReproSource(parsed.nodes) : '',
                        ...(options.widgetDebugEntries && options.redactWidgetDebug === false ? {
                            debugSource: parsed?.evidence ? source : '',
                            debugTurnOutput: messageNumber ? messages[messageNumber - 1]?.content : undefined
                        } : {})
                    }];
                });
                conversation.widgetScanStatus = options.widgetScanStatus;
                conversation.widgetScanEvidence = { ...options.widgetScanEvidence, metadataOnly };
                conversation.widgetRecoverySummary = widgetRecoverySummary;
                if (conversation.missingWidgetSnapshots.length) conversation.complete = false;
            }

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

            attachWidgetDebug(conversation, format, options, entries, exportedEntries);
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

                for (const descriptor of descriptors) {
                    const name = descriptor.name || (descriptor.kind === 'image' ? 'Image attachment' : 'File attachment');

                    if (descriptor.kind === 'image') {
                        if (shownOnPage > 0) {
                            shownOnPage--;
                            continue;
                        }
                        const image = await readPayloadImage(doc, descriptor, imageOptions);
                        if (image) {
                            const src = image.external ? image.sourceUrl : image.dataUrl;
                            const markdown = image.external
                                ? `![${escapeMarkdownLinkText(name)}](${escapeMarkdownUrl(src)})`
                                : `![${escapeMarkdownLinkText(name)}](${src})`;
                            const html = `<figure class="embedded-image"><img class="exported-media" src="${sanitizeHtml(src)}" alt="${sanitizeHtml(name)}"><figcaption>${sanitizeHtml(name)}</figcaption></figure>`;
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
            conversation.imageReport = copyImageReport(imageBudget);
            return conversation;
        }

        function extractConversation(options = {}) {
            const doc = resolveDocument(options.document);
            const provider = providerFor(options.provider, doc);
            const format = options.format || 'markdown';
            const state = { seen: new Set(), messages: [], container: null, imageBudget: createImageBudget(options),
                widgetDebugEntries: options.debugWidgets === true && provider.id === 'chatgpt' ? new Map() : null,
                redactWidgetDebug: options.redactWidgetDebug };

            findMessages(doc, provider).forEach(messageElement => {
                if (state.widgetDebugEntries) captureWidgetDebug(state, messageElement, provider, messageKey(messageElement, provider));
                captureMessage(state, messageElement, provider, format);
            });

            // A single pass reads the DOM in document order already; drop the
            // ordering key so the message shape stays the same.
            state.messages.forEach(message => {
                delete message.order;
                delete message.providerMessageId;
            });

            const conversation = buildConversation(doc, provider, options, state.messages);
            conversation.imageReport = copyImageReport(state.imageBudget);
            attachWidgetDebug(conversation, format, state);
            return conversation;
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

        // Widget hydration can reflow some turns after their positions were
        // recorded. Retain the longest sequence that still agrees with branch
        // order so an outlier doesn't force a full traversal.
        function orderedWidgetAnchors(assistantIds, missingIds, anchors, range, viewportHeight) {
            const ordered = [];
            const ends = [];
            for (const id of assistantIds) {
                const position = anchors.get(id);
                if (missingIds.has(id) || position === undefined || position < range.top || position > range.bottom) continue;
                const band = Math.floor(position / Math.max(1, viewportHeight / 4));
                let low = 0;
                let high = ends.length;
                while (low < high) {
                    const middle = Math.floor((low + high) / 2);
                    if (ends[middle].band <= band) low = middle + 1;
                    else high = middle;
                }
                const anchor = { id, position, band, previous: ends[low - 1] };
                ordered.push(anchor);
                ends[low] = anchor;
            }
            const stable = new Set();
            for (let anchor = ends.at(-1); anchor; anchor = anchor.previous) stable.add(anchor);
            return new Map(ordered.filter(anchor => stable.has(anchor)).map(({ id, position }) => [id, position]));
        }

        // Use one viewport of padding around the nearest retained positions.
        function widgetRecoveryRanges(assistantIds, missingIds, anchors, range, viewportHeight) {
            if (!anchors.size) return [];
            const ranges = [];
            let previous = range.top;
            let pending = [];
            const finishGap = next => {
                if (pending.length) ranges.push({
                    top: Math.max(range.top, previous - viewportHeight),
                    bottom: Math.min(range.bottom, next + viewportHeight),
                    probes: pending.map((id, index) => ({
                        id, position: previous + (next - previous) * (index + 1) / (pending.length + 1)
                    })),
                    ids: pending
                });
                pending = [];
            };
            for (const id of assistantIds) {
                if (missingIds.has(id)) pending.push(id);
                const anchor = anchors.get(id);
                if (anchor === undefined) continue;
                const position = Math.max(previous, Math.min(range.bottom, anchor));
                finishGap(position);
                previous = position;
            }
            finishGap(range.bottom);
            // Keep overlapping gaps independent. Joining them could turn several
            // useful ranges into one full-length range that the retry would skip.
            return ranges.filter(gap => gap.bottom - gap.top < range.travel)
                .sort((a, b) => (a.bottom - a.top) - (b.bottom - b.top));
        }

        function findScrollContainer(doc, provider, messages = findMessages(doc, provider)) {
            const win = getWindow(doc);
            const root = doc.scrollingElement || doc.documentElement;
            const timelines = new Set(provider.id === 'chatgpt' ? queryAll(doc, '[data-app-action-timeline-scroll]') : []);
            const coverage = new Map();
            for (const message of messages) {
                for (let node = message.parentElement; node && node !== root && node !== doc.documentElement; node = node.parentElement) {
                    coverage.set(node, (coverage.get(node) || 0) + 1);
                }
            }
            for (const timeline of timelines) {
                if (!coverage.has(timeline)) coverage.set(timeline, 0);
            }

            // A pinned or duplicated turn can sit outside the scrolling transcript.
            // Prefer the container shared by the most mounted turns.
            let container = null;
            let bestCoverage = -1;
            let hiddenContainer = null;
            let hiddenCoverage = 0;
            for (const [node, count] of coverage) {
                const timeline = timelines.has(node);
                if (node.clientHeight <= 0 || node.scrollHeight - node.clientHeight <= (timeline ? 0 : 10)) continue;
                if (count < bestCoverage || (count === bestCoverage && (!timeline || timelines.has(container)))) continue;
                let overflowY = '';
                try {
                    overflowY = win?.getComputedStyle?.(node)?.overflowY || '';
                } catch (error) {
                    // The dimensions still identify a scrollable-looking element.
                }
                // Some ChatGPT layouts hide overflow on the transcript without
                // marking it as a timeline. Consider it only if the usual
                // scrollers are absent and it contains mounted messages.
                if (provider.id === 'chatgpt' && !timeline && overflowY === 'hidden' && count > hiddenCoverage) {
                    hiddenContainer = node;
                    hiddenCoverage = count;
                }
                if (overflowY && !['auto', 'scroll', 'overlay'].includes(overflowY) && !(timeline && overflowY === 'hidden')) continue;
                container = node;
                bestCoverage = count;
            }
            if (container) return container;

            return root && root.scrollHeight > root.clientHeight + 10 ? root : hiddenContainer;
        }

        // End after a quiet interval, or the ceiling if a cold loader has not
        // mutated the DOM yet and the caller is explicitly waiting for it.
        function awaitRenderSettled(doc, container, maxWait, quiet, awaitMutation = false) {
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
                // Warm scroll stops can settle even when nothing had to mount.
                if (!awaitMutation) quietTimer = setTimer(finish, quiet);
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

        function hasPageImage(messageElement, provider, roles) {
            return providerIds(providerMessageId(messageElement, provider)).some(id => roles.has(id)) &&
                queryAll(selectContentRoot(messageElement, provider), 'img, canvas').some(image =>
                    !image.closest('[hidden], [data-assistant-sources-payload]') &&
                    (matches(image, 'canvas') || (image.getAttribute('alt') !== '' &&
                        (directMediaSource(image) || image.hasAttribute('srcset') || image.closest('picture') ||
                            normalizeWhitespace(image.getAttribute('alt'))))));
        }

        async function extractConversationFull(options = {}) {
            options = { ...options, imageBudget: { ...createImageBudget(options), deferred: new Map(), pendingImageSources: new Set() } };
            const doc = resolveDocument(options.document);
            const provider = providerFor(options.provider, doc);
            const format = options.format || 'markdown';
            if (options.debugWidgets === true && provider.id === 'chatgpt') options.widgetDebugEntries = new Map();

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
                        const entries = activePayloadMessages(payload);
                        // Keep stored ordering and attachments while reading live
                        // widget state from matching assistant messages.
                        const assistants = entries.filter(entry =>
                            entry.message.author?.role === 'assistant' && isMainPayloadMessage(entry));
                        const interfaceIds = new Set(assistants.filter(({ message }) => isPayloadInterfaceReply(message))
                            .map(({ message, nodeId }) => String(message.id || nodeId)));
                        const assistantIds = new Set(assistants.map(({ message, nodeId }) => String(message.id || nodeId)));
                        const pageImageRoles = new Map(mainPayloadMessages(entries, true).filter(entry =>
                            !payloadAttachmentDescriptors(payloadRenderableMessage(entry.message)).some(descriptor => descriptor.kind === 'image'))
                            .map(entry => [String(entry.message.id || entry.nodeId), payloadMessageRole(entry.message, true)]));
                        const mounted = interfaceIds.size || doc.querySelector(`${INTERFACE_ROOT_SELECTOR}, img, canvas`)
                            ? findMessages(doc, provider) : [];
                        const mountedWidgets = mounted.map(element =>
                            hasRenderedInterface(messageScope(element, provider))
                                ? renderedInterfaceMessageId(element, provider, assistantIds) : '').filter(Boolean);
                        const mountedImages = mounted.some(element => hasPageImage(element, provider, pageImageRoles));
                        // A stored marker can trigger a sweep even when its widget
                        // is still off screen. Anchor the sweep to the active branch.
                        const activeIds = options.scroll === false || !interfaceIds.size ? null :
                            new Set(entries.map(({ message, nodeId }) => String(message.id || nodeId)));
                        if (options.widgetDebugEntries || mountedWidgets.length || mountedImages || (activeIds && mounted.some(element =>
                            providerIds(providerMessageId(element, provider)).some(id => activeIds.has(id))))) {
                            const standaloneIds = new Set(mainPayloadMessages(entries, true)
                                .map(({ message, nodeId }) => String(message.id || nodeId)));
                            options = { ...payloadOptions, interfacePayload: payload, pageImageRoles,
                                interfaceIds: new Set([...interfaceIds, ...mountedWidgets]), assistantIds,
                                recoveryInterfaceIds: new Set([...mountedWidgets, ...[...interfaceIds].filter(id => standaloneIds.has(id))]) };
                        }
                        const conversation = options.interfacePayload ? null :
                            await renderConversationFromPayload(payload, doc, provider, payloadOptions);
                        if (conversation) {
                            conversation.imageReport = copyImageReport(payloadOptions.imageBudget);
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
                                recoveredMessages: 0,
                                lastSender: last ? last.sender : '',
                                lastPreview: last ? normalizeWhitespace(last.content).slice(0, 90) : ''
                            });
                            console.log(`[Chat Exporter] Read ${conversation.messages.length} messages from ChatGPT's own record — no scrolling needed.`);
                            return conversation;
                        }
                    }
                    // Remember what we learned so the DOM path does not re-ask.
                    options = { ...options, chatGptPayload: payload || null, chatGptAuth: payloadOptions.chatGptAuth };
                    if (!options.interfacePayload) console.info('[Chat Exporter] Falling back to reading the page, which requires scrolling the whole conversation.');
                } catch (error) {
                    // Any failure here is a reason to read the page instead, never a
                    // reason to fail the export.
                    console.warn('[Chat Exporter] Could not read the stored conversation; reading the page instead.', error);
                }
            }
            const scrollDelay = options.scrollDelay ?? 350;
            const renderQuiet = options.renderQuiet ?? RENDER_QUIET_INTERVAL;
            const maxScrollSteps = options.maxScrollSteps ?? DEFAULT_MAX_SCROLL_STEPS;
            const historyWait = options.historyWait ?? HISTORY_WAIT;
            const win = getWindow(doc);
            const wait = ms => new Promise(resolve => (win?.setTimeout || setTimeout)(resolve, ms));

            const emitProgress = event => emitSafely(options, event);

            const state = { seen: new Set(), messages: [], container: null, lines: 0, imageBudget: options.imageBudget,
                widgetDebugEntries: options.widgetDebugEntries,
                redactWidgetDebug: options.redactWidgetDebug,
                renderedInterfaces: options.interfacePayload ? new Map() : null,
                pageImages: options.interfacePayload ? new Map() : null };
            const seenKeys = new Set();
            // Turns that were on screen but had nothing to serialize yet. They are
            // the reason for the return pass below.
            const pendingKeys = new Set();
            let messageSelector = null;
            const inspectedAssistants = new Set();
            const matchedAssistantTurns = new Set();
            const assistantOrder = new Map(Array.from(options.assistantIds || [], (id, index) => [id, index]));
            const layoutBounds = (node, scroller) => {
                if (!node || !scroller.contains(node)) return null;
                const rect = node.getBoundingClientRect();
                return rect.height > 0 || rect.width > 0 ? rect : null;
            };
            const liveScrollPosition = (scope, scroller, range) => {
                const bounds = layoutBounds(scope, scroller) || layoutBounds(scope?.closest?.('[data-turn-key]'), scroller) ||
                    layoutBounds(scope?.querySelector?.('[data-d-direction]'), scroller) ||
                    layoutBounds(scope?.firstElementChild, scroller);
                if (!bounds) return undefined;
                const viewportTop = scroller === doc.scrollingElement || scroller === doc.documentElement
                    ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
                const position = scroller.scrollTop + bounds.top - viewportTop;
                return Number.isFinite(position) && position >= range.top && position <= range.bottom ? position : undefined;
            };
            let oldestObservedAssistant = Infinity;
            const widgetScrollAnchors = new Map();
            const visibleWidgetTurns = new Set();
            const waitedForWidgets = new Set();
            const reachedWidgetTurns = new Map();
            const unmatchedWidgetTurns = new Map();
            const widgetCaptureFailures = new Map();
            const fixtureSamples = new Map();
            let widgetSample = '';
            let assistantSample = '';
            // Returns how many turns on screen are not readable yet. Only those
            // are worth a second look: a turn that never fills in — an
            // interrupted reply's empty unit — once made every later step wait
            // twice, and a live sweep took 370 ms a step.
            const capture = () => {
                visibleWidgetTurns.clear();
                messageSelector = messageSelector || resolveMessageSelector(doc, provider);
                let candidates = findMessageCandidates(doc, messageSelector);
                if (messageSelector && candidates.length === 0) {
                    messageSelector = resolveMessageSelector(doc, provider);
                    candidates = findMessageCandidates(doc, messageSelector);
                }
                rebindPendingImages(state.imageBudget, candidates, provider, state.container);
                let waiting = 0;
                candidates.forEach(messageElement => {
                    let interfaceId = state.renderedInterfaces ? renderedInterfaceMessageId(messageElement, provider, options.assistantIds) : '';
                    if (state.widgetDebugEntries) captureWidgetDebug(state, messageElement, provider,
                        messageKey(messageElement, provider, state.container), interfaceId);
                    if (state.renderedInterfaces && !interfaceId && !hasPageImage(messageElement, provider, options.pageImageRoles)) return;
                    if (interfaceId) {
                        const scope = messageScope(messageElement, provider);
                        for (const id of providerIds(providerMessageId(messageElement, provider))) {
                            if (id !== interfaceId && options.interfaceIds.has(id) && !unmatchedWidgetTurns.has(id)) {
                                unmatchedWidgetTurns.set(id, { markup: widgetDiagnosticMarkup(scope), scope });
                            }
                        }
                        matchedAssistantTurns.add(interfaceId);
                        oldestObservedAssistant = Math.min(oldestObservedAssistant, assistantOrder.get(interfaceId));
                        const scroller = state.container;
                        if (scroller) {
                            const viewportTop = scroller === doc.scrollingElement || scroller === doc.documentElement
                                ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
                            // An empty widget can have a zero-height layout box
                            // under a wrapper that uses display: contents.
                            const bounds = layoutBounds(scope, scroller) || layoutBounds(scope.closest('[data-turn-key]'), scroller) ||
                                layoutBounds(scope.querySelector('[data-d-direction]'), scroller) || layoutBounds(scope.firstElementChild, scroller);
                            const pastTop = bounds?.height === 0 ? bounds.top >= viewportTop : bounds?.bottom > viewportTop;
                            if (pastTop && bounds.top < viewportTop + scroller.clientHeight) {
                                widgetScrollAnchors.set(interfaceId, scroller.scrollTop);
                                visibleWidgetTurns.add(interfaceId);
                            }
                        }
                        if (state.renderedInterfaces.has(interfaceId)) return;
                        const hasWidget = hasRenderedInterface(scope);
                        if (!assistantSample) assistantSample = widgetDiagnosticMarkup(scope);
                        if (options.interfaceIds.has(interfaceId) || hasWidget) {
                            const previous = reachedWidgetTurns.get(interfaceId);
                            if (!previous || !previous.hasWidget) {
                                reachedWidgetTurns.set(interfaceId, {
                                    hasWidget: Boolean(previous?.hasWidget || hasWidget),
                                    markup: widgetDiagnosticMarkup(scope), scope
                                });
                            }
                            if (hasWidget) {
                                const widget = [scope, ...queryAll(scope, INTERFACE_ROOT_SELECTOR)]
                                    .find(node => matches(node, INTERFACE_ROOT_SELECTOR) && !node.closest('[hidden], [aria-hidden="true"]'));
                                if (!widgetSample) widgetSample = widgetDiagnosticMarkup(widget);
                                const shape = [widget, ...queryAll(widget, '[data-d-component]').slice(0, 20)]
                                    .map(node => node.getAttribute('data-d-component')).join(' ');
                                if (fixtureSamples.size < 4 && !fixtureSamples.has(shape)) {
                                    fixtureSamples.set(shape, widgetReproMarkup(scope, `reference-${fixtureSamples.size + 1}`));
                                }
                            }
                        } else if (!hasWidget && isValidMessage(messageElement, provider)) {
                            inspectedAssistants.add(interfaceId);
                            if (!hasPageImage(messageElement, provider, options.pageImageRoles)) return;
                            interfaceId = '';
                        }
                    }
                    const key = messageKey(messageElement, provider, state.container);
                    if (seenKeys.has(key)) return;
                    // A virtualizer mounts the turn before it fills in the text, so
                    // a message seen empty must stay eligible for a later pass —
                    // marking it seen here would drop it from the export for good.
                    let captured = false;
                    try {
                        captured = isValidMessage(messageElement, provider) && captureMessage(state, messageElement, provider, format, interfaceId);
                    } catch (error) {
                        if (!interfaceId) throw error;
                        widgetCaptureFailures.set(interfaceId, widgetDiagnosticTrace(error));
                    }
                    if (captured) {
                        if (interfaceId) {
                            inspectedAssistants.add(interfaceId);
                            reachedWidgetTurns.delete(interfaceId);
                        }
                        seenKeys.add(key);
                        pendingKeys.delete(key);
                        return;
                    }
                    pendingKeys.add(key);
                    waiting++;
                });
                return waiting;
            };
            // Stored markers identify some widgets. Inspect the other eligible
            // assistant turns as well before ending a sweep early.
            const allAssistantsInspected = () => state.renderedInterfaces !== null &&
                inspectedAssistants.size === options.assistantIds.size;
            const needsWidgetRecovery = () => state.renderedInterfaces !== null &&
                [...options.recoveryInterfaceIds].some(id => !state.renderedInterfaces.has(id));
            const missingWidgetPrefix = () => {
                const missing = [];
                if (!state.renderedInterfaces) return missing;
                // Before the first snapshot, a matched newer assistant turn can
                // show that the missing widgets are in history we have yet to see.
                const hasSnapshots = state.renderedInterfaces.size > 0;
                if (!hasSnapshots && !Number.isFinite(oldestObservedAssistant)) return missing;
                for (const [id, index] of assistantOrder) {
                    if (!options.recoveryInterfaceIds.has(id)) continue;
                    if (state.renderedInterfaces.has(id) || (!hasSnapshots && index >= oldestObservedAssistant)) break;
                    missing.push(id);
                }
                return missing;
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
            let container = options.scroll === false ? null : findScrollContainer(doc, provider);
            state.container = container;

            // Replaces a container that client-side navigation swapped out from
            // under the sweep; writes to a detached node go nowhere.
            const reattach = scroller => {
                if (scroller.isConnected !== false) return scroller;
                const replacement = findScrollContainer(doc, provider);
                if (replacement) {
                    state.container = replacement;
                    widgetScrollAnchors.clear();
                }
                return replacement;
            };

            let scrollSteps = 0;
            let widgetRetrySteps = 0;
            let widgetRetryRecovered = 0;
            let targetedWidgetRanges = 0;
            let directlyRevisitedWidgets = 0;
            let usableWidgetAnchors = 0;
            let broadWidgetRetry = false;
            let olderHistoryRetry = false;
            let olderHistoryLoads = 0;
            let firstScanReachedOlderEdge = false;
            let retriedWidgetScan = false;
            let widgetRecoveryGrace = 0;
            let capturedAtLastGrace = 0;
            const widgetRetryExpired = () => {
                if (!outOfTime()) return false;
                // A productive default retry can finish loading the remaining
                // widgets. Leave an explicit maxDuration as a hard cap.
                if (options.maxDuration !== undefined || widgetRecoveryGrace >= MAX_WIDGET_RECOVERY_GRACE ||
                    state.renderedInterfaces.size <= capturedAtLastGrace || !needsWidgetRecovery()) return true;
                capturedAtLastGrace = state.renderedInterfaces.size;
                widgetRecoveryGrace += WIDGET_RECOVERY_GRACE;
                deadline += WIDGET_RECOVERY_GRACE;
                return outOfTime();
            };
            // A fixed minimum step can skip an entire mounted range in a small window.
            const scrollStep = scroller => Math.max(1, Math.floor(scroller.clientHeight * 0.75));
            const captureScrollStop = async (scroller, retry = false) => {
                const settle = waitForChange => awaitRenderSettled(doc, scroller,
                    Math.min(scrollDelay, Math.max(0, deadline - now(win))), renderQuiet, waitForChange);
                await settle(retry);
                if (capture() > 0 && !outOfTime()) {
                    await settle(state.renderedInterfaces !== null);
                    capture();
                }
                await waitForPendingImageSources(state.imageBudget, scroller, wait, deadline - now(win));
            };
            const sweepDownward = async (scroller, retry = false, keepRecovering = needsWidgetRecovery) => {
                // Pin to the top until the container stops growing so providers
                // that lazily prepend older history finish loading it. Two stable
                // rounds, because a virtualizer can pause between batches.
                let previousHeight = -1;
                let stableHeights = 0;
                let guard = 0;
                if (retry) {
                    scroller.scrollTop = scrollRange(scroller).top;
                    await captureScrollStop(scroller, true);
                }
                while (!retry && stableHeights < 2 && guard++ < maxScrollSteps && !outOfTime()) {
                    scroller.scrollTop = scrollRange(scroller).top;
                    firstScanReachedOlderEdge ||= scroller.scrollTop <= scrollRange(scroller).top + BOTTOM_TOLERANCE;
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
                if (allAssistantsInspected()) return scroller;

                // Sweep down in overlapping steps, capturing whatever the
                // virtualizer renders at each stop. Progress is judged by messages
                // captured and by reaching the bottom — never by scrollTop alone,
                // because swapping rendered turns for shorter placeholders can drag
                // scrollTop backwards mid-sweep and would end the sweep early,
                // exporting only the fragment captured so far.
                let stalls = 0;
                while (scrollSteps < maxScrollSteps && (!retry || keepRecovering()) &&
                    !(retry ? widgetRetryExpired() : outOfTime())) {
                    scrollSteps++;
                    await awaitVisible();
                    const current = reattach(scroller);
                    if (!current) break;
                    scroller = current;

                    const beforeTop = scroller.scrollTop;
                    const beforeCount = state.messages.length;
                    scroller.scrollTop = beforeTop + scrollStep(scroller);
                    await captureScrollStop(scroller, retry);

                    reportProgress(scroller);
                    emitProgress({ ...describe('sweep'), percent: sweepPercent(scroller) });
                    if (allAssistantsInspected()) return scroller;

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
                if ((!retry || keepRecovering()) && !(retry ? widgetRetryExpired() : outOfTime())) {
                    scroller.scrollTop = scrollRange(scroller).bottom;
                    await captureScrollStop(scroller, retry);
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
            const awaitOlderHistory = async (scroller, retry, oldestTarget, until = Infinity) => {
                const height = scroller.scrollHeight;
                const oldest = oldestObservedAssistant;
                emitProgress(describe('history'));
                let quietSince = now(win);
                while (now(win) < until && now(win) - quietSince < historyWait &&
                    !(retry ? widgetRetryExpired() : outOfTime())) {
                    scroller.scrollTop = scrollRange(scroller).top;
                    await wait(Math.min(scrollDelay, 250, Math.max(0, until - now(win))));
                    if (state.renderedInterfaces) capture();
                    // A virtualizer can replace reserved space with actual turns
                    // without changing scrollHeight.
                    if (scroller.scrollHeight !== height || oldestObservedAssistant < oldest ||
                        (oldestTarget && state.renderedInterfaces.has(oldestTarget))) {
                        olderHistoryLoads++;
                        return true;
                    }
                    if (doc.hidden) {
                        if (!(await awaitVisible())) return false;
                        quietSince = now(win);
                    }
                }
                return false;
            };

            const sweepUpward = async (scroller, retry = false, keepRecovering = needsWidgetRecovery) => {
                scroller.scrollTop = scrollRange(scroller).bottom;
                await captureScrollStop(scroller, retry);

                let stalls = 0;
                while (scrollSteps < maxScrollSteps && !allAssistantsInspected() && (!retry || keepRecovering()) &&
                    !(retry ? widgetRetryExpired() : outOfTime())) {
                    scrollSteps++;
                    await awaitVisible();
                    const current = reattach(scroller);
                    if (!current) break;
                    scroller = current;

                    const beforeTop = scroller.scrollTop;
                    const beforeCount = state.messages.length;
                    scroller.scrollTop = beforeTop - scrollStep(scroller);
                    await captureScrollStop(scroller, retry);
                    const atOlderEdge = scroller.scrollTop <= scrollRange(scroller).top + BOTTOM_TOLERANCE;
                    if (!retry && atOlderEdge) firstScanReachedOlderEdge = true;

                    reportProgress(scroller, true);
                    // Coverage of what has loaded so far: it reads lower after a
                    // batch of older history lands, rather than sitting at 99%
                    // while half the conversation is still to come.
                    emitProgress({ ...describe('sweep'), percent: sweepPercent(scroller, true) });
                    if (allAssistantsInspected()) return scroller;

                    if (scroller.scrollTop < beforeTop || state.messages.length > beforeCount) {
                        stalls = 0;
                        continue;
                    }
                    if (atOlderEdge) {
                        if (!retry && await awaitOlderHistory(scroller, false)) {
                            stalls = 0;
                            continue;
                        }
                        break;
                    }
                    if (++stalls >= MAX_SCROLL_STALLS) break;
                }
                return scroller;
            };

            const retryWidgetRanges = async (scroller, forward, retryKnownTurns = true) => {
                const range = scrollRange(scroller);
                const height = scroller.scrollHeight;
                const revisit = async (position, ids) => {
                    if (widgetRetryExpired() || scrollSteps >= maxScrollSteps || !(await awaitVisible())) return false;
                    if (!scroller.isConnected || Math.abs(scroller.scrollHeight - height) > scroller.clientHeight) return false;
                    scroller.scrollTop = position;
                    scrollSteps++;
                    await captureScrollStop(scroller, true);
                    const stillVisible = id => visibleWidgetTurns.has(id) && !state.renderedInterfaces.has(id);
                    const loading = ids.filter(id => !waitedForWidgets.has(id) && stillVisible(id));
                    const waitUntil = Math.min(deadline, now(win) + Math.min(scrollDelay * 4, 1500));
                    // Other mutations can settle a scroll stop while the widget
                    // is still loading. Keep this viewport until the target is
                    // captured, disappears, or reaches its one-time wait limit.
                    while (loading.some(stillVisible) && !doc.hidden && scroller.isConnected) {
                        const remaining = waitUntil - now(win);
                        if (remaining <= 0) break;
                        loading.forEach(id => waitedForWidgets.add(id));
                        await awaitRenderSettled(doc, scroller, Math.min(remaining, 250), renderQuiet, true);
                        capture();
                    }
                    reportProgress(scroller, !forward);
                    emitProgress({ ...describe('sweep'), percent: sweepPercent(scroller, !forward) });
                    return true;
                };
                for (const id of retryKnownTurns ? options.recoveryInterfaceIds : []) {
                    if (state.renderedInterfaces.has(id) || !reachedWidgetTurns.has(id)) continue;
                    // A cached scrollTop can drift when nearby widgets hydrate.
                    // Recompute from the still-mounted message when possible, and
                    // retain the saved anchor for virtualized or detached turns.
                    const position = liveScrollPosition(reachedWidgetTurns.get(id)?.scope, scroller, range) ??
                        widgetScrollAnchors.get(id);
                    if (position === undefined || position < range.top || position > range.bottom) continue;
                    if (!(await revisit(position, [id]))) return reattach(scroller) || scroller;
                    directlyRevisitedWidgets++;
                }
                const missing = new Set([...options.recoveryInterfaceIds].filter(id => !state.renderedInterfaces.has(id)));
                const anchors = orderedWidgetAnchors(options.assistantIds, missing, widgetScrollAnchors, range, scroller.clientHeight);
                usableWidgetAnchors = anchors.size;
                const gaps = widgetRecoveryRanges(options.assistantIds, missing, anchors, range, scroller.clientHeight);
                // Give each missing turn an estimated stop before walking any
                // long gap. A midpoint can land in a tall neighboring turn.
                for (const gap of gaps) {
                    if (widgetRetryExpired() || scrollSteps >= maxScrollSteps) break;
                    if (!gap.ids.some(id => !state.renderedInterfaces.has(id))) continue;
                    targetedWidgetRanges++;
                    for (const { id, position } of forward ? gap.probes : gap.probes.slice().reverse()) {
                        if (state.renderedInterfaces.has(id)) continue;
                        if (!(await revisit(position, [id]))) return reattach(scroller) || scroller;
                    }
                }
                for (const gap of gaps) {
                    if (widgetRetryExpired() || scrollSteps >= maxScrollSteps) break;
                    const stillMissing = () => gap.ids.some(id => !state.renderedInterfaces.has(id));
                    const end = forward ? gap.bottom : gap.top;
                    const direction = forward ? 1 : -1;
                    let position = forward ? gap.top : gap.bottom;
                    while (stillMissing() && scrollSteps < maxScrollSteps && !widgetRetryExpired()) {
                        if (!(await revisit(position, gap.ids))) return reattach(scroller) || scroller;
                        if (position === end) break;
                        const next = position + direction * scrollStep(scroller);
                        position = forward ? Math.min(end, next) : Math.max(end, next);
                    }
                }
                return scroller;
            };

            const retryOlderWidgetPrefix = async scroller => {
                const prefix = missingWidgetPrefix();
                if (olderHistoryRetry || !prefix.length || scrollSteps >= maxScrollSteps || widgetRetryExpired()) return scroller;
                olderHistoryRetry = true;
                // Hold the loading edge for older batches. Reserve half the
                // remaining time for targeted retries and any final sweep.
                const started = now(win);
                const until = started + (deadline - started) / 2;
                scroller.scrollTop = scrollRange(scroller).top;
                await captureScrollStop(scroller, true);
                while (!state.renderedInterfaces.has(prefix[0]) && now(win) < until &&
                    await awaitOlderHistory(scroller, true, prefix[0], until)) {
                    capture();
                }
                return scroller;
            };

            if (state.renderedInterfaces) capture();
            if (!container && options.scroll !== false && needsWidgetRecovery()) {
                // The timeline can finish mounting after the payload and visible
                // turns are ready. Recheck it before falling back to stored widgets.
                const until = Math.min(deadline, now(win) + SCROLL_CONTAINER_WAIT);
                while (!container && now(win) < until) {
                    await wait(Math.min(100, Math.max(0, until - now(win))));
                    const mounted = messageSelector ? findMessageCandidates(doc, messageSelector) : undefined;
                    container = findScrollContainer(doc, provider, mounted);
                }
                state.container = container;
            }
            if (container && (!allAssistantsInspected() || state.imageBudget.pendingImageSources.size)) {
                const originalTop = container.scrollTop;
                let scroller = container;

                try {
                    await awaitVisible();

                    const reversed = scrollRange(scroller).reversed;
                    if (!allAssistantsInspected()) {
                        scroller = await (reversed ? sweepUpward(scroller) : sweepDownward(scroller));
                        capture();
                    } else {
                        await waitForPendingImageSources(state.imageBudget, scroller, wait, deadline - now(win));
                    }
                    if (needsWidgetRecovery() && scrollSteps < maxScrollSteps && !outOfTime()) {
                        // A second pass starts where the first ended and gives cold
                        // loaders time to mutate before treating a viewport as ready.
                        retriedWidgetScan = true;
                        const firstPassSteps = scrollSteps;
                        const firstPassWidgets = state.renderedInterfaces.size;
                        capturedAtLastGrace = firstPassWidgets;
                        console.info('[Chat Exporter] Revisiting the transcript to wait for missing widget turns.');
                        scroller = await retryOlderWidgetPrefix(scroller);
                        if (needsWidgetRecovery() && scrollSteps < maxScrollSteps && !widgetRetryExpired()) {
                            scroller = await retryWidgetRanges(scroller, reversed);
                        }
                        scroller = await retryOlderWidgetPrefix(scroller);
                        if (targetedWidgetRanges && needsWidgetRecovery() && scrollSteps < maxScrollSteps && !widgetRetryExpired()) {
                            // Use the newly observed positions to revisit the gap
                            // from the other direction before restarting at an edge.
                            scroller = await retryWidgetRanges(scroller, !reversed, false);
                        }
                        scroller = await retryOlderWidgetPrefix(scroller);
                        if (needsWidgetRecovery() && scrollSteps < maxScrollSteps && !widgetRetryExpired()) {
                            broadWidgetRetry = true;
                            const keepRecovering = () => needsWidgetRecovery() && (olderHistoryRetry || !missingWidgetPrefix().length);
                            scroller = await (reversed ? sweepDownward(scroller, true, keepRecovering) :
                                sweepUpward(scroller, true, keepRecovering));
                        }
                        scroller = await retryOlderWidgetPrefix(scroller);
                        widgetRetrySteps = scrollSteps - firstPassSteps;
                        widgetRetryRecovered = state.renderedInterfaces.size - firstPassWidgets;
                    }
                    if (retriedWidgetScan) capture();
                    await revisitPendingImageSources(state.imageBudget, scroller, provider, messageSelector, wait, deadline,
                        maxScrollSteps - scrollSteps);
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
                await waitForPendingImageSources(state.imageBudget, container, wait, deadline - now(win));
            }

            // The sweep's deadline bounds the sweep. Reading the stored conversation
            // afterwards has budgets of its own: it is what can still complete an
            // export whose sweep ran out of time (issue #41).
            const sweptInTime = !outOfTime();
            const pageImages = new Map();
            let mediaMessages = state.messages;
            if (options.interfacePayload) {
                for (const [message, images] of state.pageImages) {
                    const id = providerIds(message.providerMessageId).find(id => options.pageImageRoles.get(id) === message.senderType);
                    if (id && !pageImages.has(id)) pageImages.set(id, images);
                }
                mediaMessages = [...state.renderedInterfaces.values()].map(snapshot => snapshot.message).concat([...pageImages.values()]);
            }
            await resolveDeferredMedia(mediaMessages, state.imageBudget, doc, format, (done, total) => emitProgress({
                ...describe('attachments'), percent: Math.round(100 * done / total), lastPreview: `Image ${done} of ${total}`
            }), state.widgetDebugEntries);
            if (options.interfacePayload) {
                try {
                    const missingWidgetSnapshots = new Map();
                    for (const id of new Set([...options.interfaceIds, ...reachedWidgetTurns.keys()])) {
                        if (state.renderedInterfaces.has(id)) continue;
                        const turn = reachedWidgetTurns.get(id);
                        const unmatched = unmatchedWidgetTurns.get(id);
                        const trace = widgetCaptureFailures.get(id);
                        const reason = trace ? 'Widget capture threw an error' :
                            turn?.hasWidget ? 'Widget was visible but no snapshot was captured' :
                                turn ? 'Matching turn was reached but no widget was visible' :
                                    unmatchedWidgetTurns.has(id) ? 'Message ID was seen but the turn could not be matched' : 'Matching turn was not reached';
                        const scope = turn?.scope || unmatched?.scope;
                        missingWidgetSnapshots.set(id, {
                            reason, markup: turn?.markup || unmatched?.markup, trace,
                            waitedForWidget: waitedForWidgets.has(id),
                            reproMarkup: scope ? widgetReproMarkup(scope, `turn-${missingWidgetSnapshots.size + 1}`) : '',
                            ...(scope && state.widgetDebugEntries && state.redactWidgetDebug === false ?
                                { debugMarkup: unredactedWidgetMarkup(scope) } : {})
                        });
                    }
                    const conversation = await renderConversationFromPayload(options.interfacePayload, doc, provider, {
                        ...options,
                        metadataDeadline: Math.min(options.outerDeadline, now(win) + (options.metadataMaxDuration ?? METADATA_MAX_DURATION)),
                        renderedInterfaces: state.renderedInterfaces,
                        pageImages,
                        missingWidgetSnapshots,
                        widgetScanStatus: options.scroll === false ? 'disabled' :
                            !container ? 'no scroll container found' : !sweptInTime ? 'time limit reached' : 'enabled',
                        widgetScanEvidence: {
                            selector: messageSelector,
                            matchedAssistants: inspectedAssistants.size, eligibleAssistants: options.assistantIds.size,
                            matchedAssistantTurns: matchedAssistantTurns.size,
                            capturedWidgets: state.renderedInterfaces.size, widgetSample, assistantSample,
                            fixtureSamples: [...fixtureSamples.values()], scrollSteps, retriedWidgetScan,
                            viewportHeight: container?.clientHeight, widgetRetrySteps, targetedWidgetRanges,
                            directlyRevisitedWidgets, widgetLoadingWaits: waitedForWidgets.size,
                            usableWidgetAnchors, widgetAnchorCount: widgetScrollAnchors.size, broadWidgetRetry,
                            widgetRecoveryGrace, widgetRetryRecovered,
                            olderHistoryRetry, olderHistoryLoads, firstScanReachedOlderEdge
                        }
                    });
                    if (conversation) {
                        conversation.imageReport = copyImageReport(state.imageBudget);
                        if (!settled || !sweptInTime) conversation.complete = false;
                        const last = conversation.messages.at(-1);
                        emitProgress({
                            ...describe('done'), percent: 100, messages: conversation.messages.length, complete: conversation.complete,
                            widgetRetrySteps, targetedWidgetRanges, directlyRevisitedWidgets, widgetRecoveryGrace,
                            widgetLoadingWaits: waitedForWidgets.size,
                            olderHistoryRetry, olderHistoryLoads, firstScanReachedOlderEdge,
                            lastSender: last?.sender || '', lastPreview: normalizeWhitespace(last?.content).slice(0, 90)
                        });
                        return conversation;
                    }
                } catch (error) {
                    console.warn('[Chat Exporter] Could not merge rendered interfaces with the stored conversation:', error);
                }
                return extractConversationFull({ ...options, sourceFromPayload: false,
                    metadataDeadline: options.outerDeadline, interfacePayload: null, interfaceIds: null });
            }
            const conversation = buildConversation(doc, provider, options, sortByConversationOrder(state.messages, provider));
            emitProgress({ ...describe('metadata'), percent: 100 });
            try {
                await enrichChatGptConversation(conversation, doc, format, { ...options, fromSweep: true });
            } catch (error) {
                // Metadata is an enhancement over the DOM capture. A changed
                // private endpoint must never prevent the conversation export.
                console.warn('[Chat Exporter] Per-message metadata could not be added:', error);
            }
            conversation.imageReport = copyImageReport(state.imageBudget);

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
            attachWidgetDebug(conversation, format, state);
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
            const imageSummary = imageReportSummary(conversation.imageReport);
            const lines = [
                `# ${conversation.title}\n`,
                `**Date:** ${conversation.date}`,
                source,
                ...(imageSummary ? [`**Image export:** ${imageSummary}\n`] : []),
                '---\n'
            ];
            if (conversation.complete === false) {
                lines.push(`> ${incompleteNotice(conversation)}\n`);
            }
            const report = widgetDiagnosticReport(conversation);
            if (report) lines.push('**Widget diagnostic report**\n', '```text', report, '```\n');

            conversation.messages.forEach(message => {
                const timestamp = message.timestamp ? ` · ${message.timestamp}` : '';
                lines.push(`### **${message.sender}**${timestamp}\n`, message.content, '\n---\n');
            });

            return `${lines.join('\n').trim()}\n`;
        }

        function imageReportSummary(report) {
            if (!report || report.observed === 0) return '';
            return `${report.observed} inspected; ${report.embedded} raster images embedded; ` +
                `${report.sourceLinks} source links (not attached); ` +
                `${report.unavailable} unavailable; ${report.notExported || 0} not present in exported content; ` +
                `${report.loadFailures} load failure(s); ${report.captureFailures} capture failure(s)`;
        }

        function imageDiagnosticReport(conversation, format, bundledImages) {
            const report = conversation.imageReport || {};
            const entries = (report.entries || []).filter(entry => entry.outcome !== 'embedded' && entry.outcome !== 'notExported');
            const grouped = new Map();
            entries.forEach(entry => {
                const key = `${entry.outcome || 'unknown'}\n${entry.reason || 'No further detail available.'}`;
                const group = grouped.get(key) || { outcome: entry.outcome || 'unknown', reason: entry.reason || 'No further detail available.', indexes: [] };
                group.indexes.push(entry.index);
                grouped.set(key, group);
            });
            return [
                `Chat Exporter ${conversation.version} · ${conversation.providerLabel} · ${format} · image report`,
                `Images selected for export: ${(report.observed || 0) - (report.notExported || 0)}`,
                `Raster images embedded: ${report.embedded || 0}`,
                ...(bundledImages === null ? [] : [`Packaged raster image files: ${bundledImages}`]),
                `Source URLs retained (not attached): ${report.sourceLinks || 0}`,
                `Unavailable: ${report.unavailable || 0}`,
                `Image candidates discarded during message selection: ${report.notExported || 0}`,
                `Load failures: ${report.loadFailures || 0}`,
                `Capture failures: ${report.captureFailures || 0}`,
                ...(report.lateSources ? [`Image sources recovered after initial capture: ${report.lateSources}`] : []),
                ...(report.imageRevisitStops ? [`Image retry stops: ${report.imageRevisitStops}. Sources recovered on revisit: ${report.imageSourcesRecoveredOnRevisit}`] : []),
                ...(report.cdnReadFailures ? [`OpenAI inline CDN images kept as links after the browser could not read their bytes: ${report.cdnReadFailures}`] : []),
                ...(bundledImages === 0 ? ['No image files were packaged in a Markdown ZIP.'] : []),
                'Source URLs, image descriptions, and conversation content are omitted from this report.',
                ...(grouped.size ? ['', 'Non-embedded image outcomes (matching reasons grouped):'] : []),
                ...[...grouped.values()].map(group => {
                    const indexes = group.indexes.slice(0, 8).join(', ');
                    const more = group.indexes.length > 8 ? `, and ${group.indexes.length - 8} more` : '';
                    return `- ${group.indexes.length} image(s) [${indexes}${more}]: ${group.outcome}; ${group.reason}`;
                })
            ].join('\n');
        }

        function imageFixtureSamples(conversation) {
            return (conversation.imageReport?.fixtureSamples || []).map(({ index, markup }) =>
                `<section><h2>Image ${index} DOM (redacted)</h2>${markup}</section>`);
        }

        function imageDiagnosticFixture(conversation, report) {
            const samples = imageFixtureSamples(conversation);
            return [
                '<!doctype html><html lang="en"><meta charset="utf-8"><title>Redacted image export fixture</title>',
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">',
                '<h1>Redacted image export fixture</h1>',
                '<p>Image sources and text are synthetic. Images recovered from the stored conversation can have no corresponding DOM.</p>',
                `<pre>${sanitizeHtml(report)}</pre>`, ...samples, '</html>'
            ].join('\n');
        }

        function incompleteNotice(conversation) {
            return 'Chat Exporter: this export may be incomplete.' +
                (conversation.missingWidgetSnapshots?.length ?
                    ` ${conversation.missingWidgetSnapshots.length} widget snapshot(s) could not be captured. See the widget diagnostic report.` : '') +
                (conversation.unresolvedReports ? ` ${conversation.unresolvedReports} Deep Research report(s) could not be recovered.` : '') +
                (conversation.invalidPayload ? ' The stored conversation branch could not be validated; only the page was captured.' : '') +
                (conversation.unfinishedMessages ? ' A response was unfinished in the stored conversation.' : '') +
                ' Compare it with the original conversation before relying on it.';
        }

        function widgetDiagnosticReport(conversation, format = 'markdown') {
            const missing = conversation.missingWidgetSnapshots;
            if (!missing?.length) return '';
            const scan = conversation.widgetScanEvidence;
            const recovery = conversation.widgetRecoverySummary || {};
            const snapshots = scan.capturedWidgets;
            return [
                `Chat Exporter ${conversation.version} · ${conversation.providerLabel} · ${format}`,
                `Messages exported: ${conversation.messages.length} of ${conversation.expectedMessages}`,
                `Payload message coverage: ${conversation.unreachedMessages === 0 && !conversation.unfinishedMessages && !conversation.unresolvedReports ? 'complete' : 'incomplete'}; ${conversation.unreachedMessages} messages unreached; unfinished response: ${conversation.unfinishedMessages ? 'yes' : 'no'}; unresolved reports: ${conversation.unresolvedReports}`,
                ...(conversation.imageReport?.observed ? [`Image export: ${imageReportSummary(conversation.imageReport)}`] : []),
                `Scroll scan: ${conversation.widgetScanStatus}`,
                `Scroll steps: ${scan.scrollSteps}; viewport height: ${scan.viewportHeight === undefined ? 'unknown' : `${scan.viewportHeight} px`}; widget retry pass: ${scan.retriedWidgetScan ? 'yes' : 'no'}`,
                ...(scan.retriedWidgetScan ? [
                    `Widget retry steps: ${scan.widgetRetrySteps}; targeted ranges visited: ${scan.targetedWidgetRanges}; widget snapshots recovered on retry: ${scan.widgetRetryRecovered}; widget loading waits: ${scan.widgetLoadingWaits}`
                ] : []),
                ...(scan.retriedWidgetScan ? [
                    `Widget anchors: ${scan.usableWidgetAnchors} usable of ${scan.widgetAnchorCount}; known turns revisited directly: ${scan.directlyRevisitedWidgets}; broad retry: ${scan.broadWidgetRetry ? 'yes' : 'no'}`
                ] : []),
                ...(scan.retriedWidgetScan ? [
                    `Older history: first scan reached the older edge ${scan.firstScanReachedOlderEdge ? 'yes' : 'no'}; resumed towards older turns ${scan.olderHistoryRetry ? 'yes' : 'no'}; progress signals observed: ${scan.olderHistoryLoads}`
                ] : []),
                ...(scan.widgetRecoveryGrace ? [`Extra time for productive widget recovery: ${scan.widgetRecoveryGrace / 1000}s`] : []),
                `DOM selector: ${scan.selector || '(none matched)'}`,
                `Assistant turns matched by widget DOM scan: ${scan.matchedAssistantTurns ?? scan.matchedAssistants} of ${scan.eligibleAssistants}`,
                `Widget snapshot coverage: ${missing.length ? 'incomplete' : 'complete'}; ${snapshots} ${snapshots === 1 ? 'snapshot' : 'snapshots'} captured; ${missing.length} known ${missing.length === 1 ? 'snapshot' : 'snapshots'} missing`,
                `Widget content sources: DOM snapshots ${recovery.domSnapshot || 0}; stored interface source ${recovery.storedInterfaceSource || 0}; stored fallback ${recovery.storedFallback || 0}; unavailable ${recovery.unavailable || 0}`,
                ...(scan.metadataOnly ? [`Metadata-only records excluded from widget coverage: ${scan.metadataOnly} (no final reply or recoverable widget source)`] : []),
                `Missing widget snapshots: ${missing.length}`,
                ...missing.flatMap(({ branchPosition, messageNumber, reason, metadataKeys, hasFallback, sourceLength, hasInterfaceSource, recoverySource, markup, trace, waitedForWidget }) => [
                    `- Stored branch position ${branchPosition}${messageNumber ? ` (exported message ${messageNumber})` : ''}: ${reason}.`,
                    `  Payload: ${metadataKeys.join(', ') || 'no widget metadata key'}; fallback ${hasFallback ? 'present' : 'absent'}; ${sourceLength} source characters; interface markup ${hasInterfaceSource ? 'detected' : 'not detected'}.`,
                    `  Widget content source used: ${recoverySource}.`,
                    ...(messageNumber ? [] : ['  This stored record had no standalone message in the export.']),
                    ...(waitedForWidget ? ['  Targeted retry waited for this widget in the viewport.'] : []),
                    ...(trace ? [`  Capture trace (file paths and error text omitted): ${trace}`] : []),
                    markup ? `  Redacted DOM: ${markup}` : '  DOM: no matching element available to capture.'
                ]),
                ...(scan.widgetSample ? ['', `Reference widget DOM from the same scan (redacted): ${scan.widgetSample}`] :
                    scan.assistantSample ? ['', `Reference assistant turn from the same scan (redacted): ${scan.assistantSample}`] : []),
                '', 'For reproduction, attach the redacted HTML fixture from the export dialog.'
            ].join('\n');
        }

        function missingWidgetExamples(conversation, unredacted = false) {
            return (conversation.missingWidgetSnapshots || []).flatMap(issue => {
                if (unredacted) {
                    const blocks = [
                        ['Captured DOM', issue.debugMarkup], ['Stored widget source', issue.debugSource],
                        ['Full exported turn', issue.debugTurnOutput]
                    ].filter(([, content]) => content).map(([label, content]) => `<h3>${label}</h3><pre>${sanitizeHtml(content)}</pre>`);
                    return blocks.length ? [`<section><h2>Stored branch position ${issue.branchPosition}</h2>${blocks.join('')}</section>`] : [];
                }
                const dom = issue.reproMarkup ? `<h3>Captured DOM</h3>${issue.reproMarkup}` : '';
                const source = issue.reproSource ? `<h3>Stored widget source</h3><pre>${sanitizeHtml(issue.reproSource)}</pre>` : '';
                return dom || source ? [`<section><h2>Stored branch position ${issue.branchPosition}</h2>${dom}${source}</section>`] : [];
            });
        }

        function widgetDiagnosticFixture(conversation) {
            const examples = missingWidgetExamples(conversation);
            const samples = conversation.widgetScanEvidence.fixtureSamples.map((sample, index) =>
                `<section><h2>Reference widget ${index + 1}</h2>${sample}</section>`);
            return [
                '<!doctype html><html lang="en"><meta charset="utf-8"><title>Redacted widget export fixture</title>',
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">',
                '<h1>Redacted widget export fixture</h1>',
                '<p>Text, control values, and media are synthetic. Recognized layout styles and component attributes are preserved. Large trees may be truncated.</p>',
                `<pre>${sanitizeHtml(widgetDiagnosticReport(conversation))}</pre>`,
                ...examples, ...samples, ...imageFixtureSamples(conversation), '</html>'
            ].join('\n');
        }

        function widgetDebugArtifacts(conversation, format) {
            const unredacted = conversation.widgetDebugRedacted === false;
            const missing = widgetDiagnosticReport(conversation, format);
            const turns = conversation.widgetDebug.map(({ branchPosition, messageNumber, widgets, source, turnOutput }, index) => {
                const label = branchPosition ? `Stored branch position ${branchPosition}` :
                    messageNumber ? `Exported message ${messageNumber}` : `Observed turn ${index + 1}`;
                return { label: branchPosition && messageNumber ? `${label} (exported message ${messageNumber})` : label, widgets, source, turnOutput };
            });
            const count = turns.reduce((total, { widgets }) => total + widgets.length, 0);
            const describeWidget = ({ components, rules, output }, index) => {
                const display = output === undefined ? 'No separate widget output recorded' : !output ? 'No visible output' :
                    rules.length ? rules.join(', ') : 'Content exported';
                return `Widget ${index + 1} (${components.join(', ')}) · ${display}`;
            };
            const report = [
                `Chat Exporter ${conversation.version} · ChatGPT · ${format} · widget debug`,
                `Fixture redaction: ${unredacted ? 'disabled · contains private content' : 'enabled'}`,
                `Export status: ${conversation.complete === false ? 'incomplete' : 'complete'}`,
                `Widgets observed: ${count} in ${turns.length} turn(s)`,
                ...(conversation.imageReport?.observed ? [`Image export: ${imageReportSummary(conversation.imageReport)}`] : []),
                ...turns.flatMap(({ label, widgets }) => [label, ...widgets.map((widget, index) => `- ${describeWidget(widget, index)}`)]),
                ...(missing ? ['', missing] : []),
                '', 'The HTML fixture shows each observed widget alongside its export output.'
            ].join('\n');
            const preview = (label, content) => `<div><h4>${label}</h4><pre>${sanitizeHtml(content || '(empty)')}</pre></div>`;
            const sections = turns.map(({ label, widgets, source, turnOutput }) => `<section><h2>${label}</h2>` +
                (source ? preview('Stored widget source for this turn', source) : '') + widgets.map((widget, index) =>
                `<article><h3>${sanitizeHtml(describeWidget(widget, index))}</h3><div class="comparison">${preview('ChatGPT widget DOM', widget.markup)}` +
                `${preview('Widget output', widget.output ?? '(No separate widget output recorded. See the exported turn below when available.)')}</div></article>`
            ).join('\n') + (turnOutput === undefined ? '' :
                `<details><summary>Full exported turn</summary><pre>${sanitizeHtml(turnOutput)}</pre></details>`) + '</section>');
            return { report, fixture: [
                '<!doctype html><html lang="en"><meta charset="utf-8"><title>Chat Exporter widget debug</title>',
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
                '<style>body{margin:2rem auto;padding:0 1rem;max-width:90rem;font:16px/1.5 system-ui}.comparison{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #9996;padding:.75rem}section{margin-block:2rem}@media(max-width:700px){.comparison{grid-template-columns:1fr}}</style>',
                '<h1>Chat Exporter widget debug</h1>',
                '<p>Widget output comes from the same serialization pass as the export. ' + (unredacted
                    ? '<strong>This private fixture contains original conversation content, identifiers, and media URLs.</strong>'
                    : 'Text and media are redacted. Large sections may be truncated.') + '</p>',
                `<pre>${sanitizeHtml(report)}</pre>`, ...sections, ...missingWidgetExamples(conversation, unredacted),
                ...imageFixtureSamples(conversation), '</html>'
            ].join('\n') };
        }

        function renderHtmlDocument(conversation, options = {}) {
            const isPdf = options.format === 'pdf';
            const report = widgetDiagnosticReport(conversation, options.format);
            const source = sanitizeHtml(conversation.sourceUrl);
            const sourceMarkup = source
                ? `<a href="${source}">${sanitizeHtml(conversation.sourceLabel)}</a>`
                : sanitizeHtml(conversation.sourceLabel);
            const imageSummary = imageReportSummary(conversation.imageReport);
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
            .widget-grid {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(min(100%, max(10rem, (100% + .75rem) / var(--widget-columns) - .75rem)), 1fr));
                gap: .75rem;
                margin-block: .75rem;
            }
            .widget-grid-item {
                min-width: 0;
                overflow-wrap: anywhere;
                border: 1px solid #e4e7ec;
                border-radius: .5rem;
                padding: .5rem;
                break-inside: avoid;
            }
            .widget-grid-full {
                grid-column: 1 / -1;
            }
            .widget-chart td {
                width: 50%;
            }
            .widget-chart-bars {
                display: flex;
                gap: 2px;
                height: .6rem;
                margin-top: .25rem;
                background: #e5e7eb;
                border-radius: .2rem;
                overflow: hidden;
                print-color-adjust: exact;
                -webkit-print-color-adjust: exact;
            }
            .widget-chart-bars > span {
                border-radius: .2rem;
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
        ${report ? `<details><summary>Widget diagnostic report</summary><pre>${sanitizeHtml(report)}</pre></details>` : ''}
        <div class="header">
            <h1>${title}</h1>
            <div class="metadata">
                <div><strong>Date:</strong> ${sanitizeHtml(conversation.date)}</div>
                <div><strong>Source:</strong> ${sourceMarkup}</div>
                <div><strong>Messages:</strong> ${conversation.messages.length}</div>
                ${imageSummary ? `<div><strong>Image export:</strong> ${sanitizeHtml(imageSummary)}</div>` : ''}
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
        function bundleMarkdownImages(content, doc) {
            const images = [];
            const bySource = new Map();
            const win = doc ? getWindow(doc) : null;
            const decode = win?.atob?.bind(win) || (typeof atob === 'function' ? atob : null);
            if (!decode) return { content, images };

            const tokens = /^([ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})([^\n]*)(?:\n|$)|(`+)|(!\[)|<(\/?)(small|pre|code)\b[^<>\n]*>|(<img\b[^<>\n]*>)/gmi;
            const html = [];
            const parts = [];
            let fence = null;
            let inlineEnd = -1;
            let written = 0;
            const escaped = offset => {
                let slashes = 0;
                while (offset > 0 && content[--offset] === '\\') slashes++;
                return slashes % 2 === 1;
            };
            const bundleSource = normalized => {
                if (!isSafeEmbeddedImageSource(normalized, Infinity)) return null;
                let image = bySource.get(normalized);
                if (image) return image;
                try {
                    const binary = decode(normalized.slice(normalized.indexOf(',') + 1));
                    const data = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
                    const subtype = /^data:image\/([^;]+)/i.exec(normalized)[1].toLowerCase();
                    const extension = /^jpe?g$/.test(subtype) ? 'jpg' : subtype;
                    image = { path: 'images/image-' + String(images.length + 1).padStart(3, '0') + '.' + extension, data };
                    images.push(image);
                    bySource.set(normalized, image);
                    return image;
                } catch (error) {
                    return null;
                }
            };
            let token;
            while ((token = tokens.exec(content))) {
                const [, indentation, fenceRun, info, ticks, imageStart, closingTag, tag, imageTag] = token;
                const offset = token.index;
                if (offset < inlineEnd) continue;
                if (tag) {
                    if (!fence) {
                        if (!closingTag) html.push(tag.toLowerCase());
                        else if (html.at(-1) === tag.toLowerCase()) html.pop();
                    }
                    continue;
                }
                if (imageTag) {
                    if (fence || html.length || escaped(offset)) continue;
                    const sourceAttribute = /\bsrc\s*=\s*(["'])(.*?)\1/i.exec(imageTag);
                    if (!sourceAttribute) continue;
                    const source = sourceAttribute[2];
                    const normalizedSource = source.replace(/\s/g, '').replace(/&amp;/g, '&');
                    const image = bundleSource(normalizedSource);
                    if (!image) continue;
                    const sourceStart = offset + sourceAttribute.index + sourceAttribute[0].indexOf(source);
                    parts.push(content.slice(written, sourceStart), image.path);
                    written = sourceStart + source.length;
                    continue;
                }
                // Reasoning recaps are raw HTML with <br> line breaks. Their literal
                // backticks must not open a Markdown fence over subsequent turns.
                if (html.length) continue;
                if (fenceRun) {
                    const indent = indentation.replace(/> ?/g, '').replace(/\t/g, '    ');
                    const listMarker = Boolean(indent.trim());
                    if (fence) {
                        if (!listMarker && indent.length >= fence.indent && indent.length <= fence.indent + 3 && fenceRun[0] === fence.run[0] &&
                            fenceRun.length >= fence.run.length && !info.trim()) fence = null;
                    } else if (fenceRun[0] !== '`' || !info.includes('`')) {
                        // A widget can start its fence on the list marker or on a
                        // later, deeply indented line. Require a matching close for
                        // deeply indented openers so prose cannot consume the rest.
                        const nested = listMarker || indent.length > 3;
                        if (!listMarker && nested) {
                            const closing = new RegExp('\n' + indent + fenceRun + '[ \\t]*(?=\\r?\\n|$)', 'g');
                            closing.lastIndex = tokens.lastIndex - 1;
                            if (!closing.test(content)) continue;
                        }
                        fence = { run: fenceRun, indent: nested ? indent.length : 0 };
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
                if (!imageStart) continue;
                const destination = markdownImageDestination(content, offset);
                tokens.lastIndex = destination.next;
                if (destination.start === undefined) continue;
                const normalized = content.slice(destination.start, destination.end).replace(/\s/g, '');
                if (!isSafeEmbeddedImageSource(normalized, Infinity)) continue;
                let image = bySource.get(normalized);
                if (!image) {
                    try {
                        const binary = decode(normalized.slice(normalized.indexOf(',') + 1));
                        const data = new Uint8Array(binary.length);
                        for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
                        const subtype = /^data:image\/([^;]+)/i.exec(normalized)[1].toLowerCase();
                        const extension = /^jpe?g$/.test(subtype) ? 'jpg' : subtype;
                        image = { path: `images/image-${String(images.length + 1).padStart(3, '0')}.${extension}`, data };
                        images.push(image);
                        bySource.set(normalized, image);
                    } catch (error) {
                        // Malformed provider text remains verbatim.
                        continue;
                    }
                }
                parts.push(content.slice(written, destination.start), image.path);
                written = destination.end;
            }
            parts.push(content.slice(written));
            return { content: parts.join(''), images };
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

        function showWidgetDiagnostic(doc, report, notice, fixture, { debug = false, unredacted = false } = {}) {
            const dialog = doc.createElement('dialog');
            if (typeof dialog.showModal !== 'function') return false;
            dialog.setAttribute('data-chat-exporter-ui', '');
            dialog.setAttribute('aria-label', 'Widget diagnostic report');
            dialog.style.cssText = 'box-sizing:border-box;width:min(760px,94vw);max-height:90vh;padding:24px;' +
                'border:1px solid #d97706;border-top:6px solid #d97706;border-radius:12px;' +
                'background:#fff;color:#161616;box-shadow:0 12px 48px #0006;font:15px/1.5 system-ui,sans-serif';

            const heading = doc.createElement('h2');
            heading.textContent = debug ? 'Widget debug report' : 'Export incomplete';
            heading.style.cssText = 'font:700 24px/1.2 system-ui,sans-serif;margin:0 0 12px;color:#92400e';
            const explanation = doc.createElement('p');
            explanation.textContent = debug ? notice : notice + ' Copy the diagnostic report into your bug report.';
            explanation.style.margin = '0 0 16px';
            const field = doc.createElement('textarea');
            field.setAttribute('aria-label', 'Widget diagnostic report text');
            field.readOnly = true;
            field.rows = 10;
            field.cols = 64;
            field.style.cssText = 'box-sizing:border-box;display:block;width:100%;padding:12px;border:1px solid #a3a3a3;' +
                'border-radius:8px;background:#f5f5f5;color:#161616;font:13px/1.45 monospace;resize:vertical';
            field.value = report;

            const actions = doc.createElement('div');
            actions.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:16px';
            const copy = doc.createElement('button');
            copy.textContent = 'Copy report';
            copy.style.cssText = 'padding:8px 14px;border:1px solid #78350f;border-radius:7px;background:#92400e;color:#fff;font-weight:600;cursor:pointer';
            const close = doc.createElement('button');
            close.textContent = 'Close';
            close.style.cssText = 'padding:8px 14px;border:1px solid #a3a3a3;border-radius:7px;background:#fff;color:#161616;cursor:pointer';
            const status = doc.createElement('span');
            status.setAttribute('role', 'status');
            const download = doc.createElement('button');
            download.textContent = unredacted ? 'Download unredacted HTML fixture' : 'Download redacted HTML fixture';
            download.style.cssText = close.style.cssText;
            const filename = unredacted ? 'chat-exporter-widget-debug-private.html' :
                debug ? 'chat-exporter-widget-debug.html' : 'chat-exporter-widget-fixture.html';
            download.addEventListener('click', () => downloadFile(doc, fixture, filename, 'text/html;charset=utf-8'));
            copy.addEventListener('click', async () => {
                try {
                    await doc.defaultView.navigator.clipboard.writeText(report);
                    status.textContent = ' Report copied.';
                } catch (error) {
                    field.focus();
                    field.select();
                    status.textContent = ' Report selected. Use your keyboard shortcut to copy it.';
                }
            });
            close.addEventListener('click', () => dialog.close());
            dialog.addEventListener('close', () => dialog.remove(), { once: true });

            actions.append(copy, download, close, status);
            dialog.append(heading, explanation, field, actions);
            doc.body.append(dialog);
            dialog.showModal();
            return true;
        }

        function showImageDiagnostic(doc, imageReport, bundledImageCount, report, sanitizedFixture) {
            const dialog = doc.createElement('dialog');
            if (typeof dialog.showModal !== 'function') return false;
            const missing = imageReport.unavailable > 0;
            const title = missing ? 'Some images are missing' : 'Export ready';
            const accent = missing ? '#b45309' : '#1d4ed8';
            dialog.setAttribute('data-chat-exporter-ui', '');
            dialog.setAttribute('aria-label', title);
            dialog.style.cssText = 'box-sizing:border-box;width:min(620px,94vw);max-height:90vh;padding:24px;' +
                `border:1px solid #d4d4d4;border-top:5px solid ${accent};border-radius:12px;` +
                'background:#fff;color:#161616;box-shadow:0 12px 48px #0006;font:15px/1.5 system-ui,sans-serif';

            const heading = doc.createElement('h2');
            heading.textContent = title;
            heading.style.cssText = 'font:700 24px/1.2 system-ui,sans-serif;margin:0 0 16px';

            const counts = doc.createElement('dl');
            counts.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,90px),1fr));gap:8px;margin:0 0 12px';
            const included = bundledImageCount === null ? ['Embedded images', imageReport.embedded] :
                ['Packaged image files', bundledImageCount];
            for (const [label, count] of [included, ['Linked images', imageReport.sourceLinks], ['Missing images', imageReport.unavailable]]) {
                const stat = doc.createElement('div');
                stat.style.cssText = 'display:flex;flex-direction:column;justify-content:space-between;' +
                    'padding:10px 12px;border:1px solid #e5e5e5;border-radius:8px;background:#fafafa';
                const term = doc.createElement('dt');
                term.textContent = label;
                term.style.cssText = 'font-size:13px;color:#474747';
                const value = doc.createElement('dd');
                value.textContent = String(count);
                value.style.cssText = 'margin:2px 0 0;font-size:23px;font-weight:650;line-height:1.2';
                stat.append(term, value);
                counts.append(stat);
            }
            dialog.append(heading, counts);
            if (imageReport.sourceLinks > 0) {
                const explanation = doc.createElement('p');
                explanation.textContent = 'Linked images stay in the export and load when you’re online and their source links are still valid.';
                explanation.style.cssText = 'margin:0 0 12px';
                dialog.append(explanation);
            }

            const details = doc.createElement('details');
            const summary = doc.createElement('summary');
            summary.textContent = 'Technical details';
            summary.style.cssText = 'cursor:pointer;font-weight:600';
            const field = doc.createElement('textarea');
            field.setAttribute('aria-label', 'Image export diagnostic details');
            field.readOnly = true;
            field.rows = 10;
            field.style.cssText = 'box-sizing:border-box;display:block;width:100%;margin-top:8px;padding:12px;border:1px solid #a3a3a3;' +
                'border-radius:8px;background:#f5f5f5;color:#161616;font:13px/1.45 monospace;resize:vertical';
            field.value = report;

            const actions = doc.createElement('div');
            actions.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px';
            const secondaryButton = 'padding:8px 12px;border:1px solid #a3a3a3;border-radius:7px;background:#fff;color:#161616;cursor:pointer';
            const copy = doc.createElement('button');
            copy.textContent = 'Copy report';
            copy.style.cssText = secondaryButton;
            const close = doc.createElement('button');
            close.textContent = 'Done';
            close.autofocus = true;
            close.style.cssText = 'display:block;margin:16px 0 0 auto;padding:8px 16px;border:0;border-radius:7px;' +
                `background:${accent};color:#fff;font-weight:600;cursor:pointer`;
            const status = doc.createElement('span');
            status.setAttribute('role', 'status');
            const download = doc.createElement('button');
            download.textContent = 'Download redacted HTML fixture';
            download.style.cssText = secondaryButton;
            download.addEventListener('click', () => downloadFile(doc, sanitizedFixture,
                'chat-exporter-image-diagnostic-fixture.html', 'text/html;charset=utf-8'));
            copy.addEventListener('click', async () => {
                try {
                    await doc.defaultView.navigator.clipboard.writeText(report);
                    status.textContent = ' Report copied.';
                } catch (error) {
                    field.focus();
                    field.select();
                    status.textContent = ' Report selected. Use your keyboard shortcut to copy it.';
                }
            });
            close.addEventListener('click', () => dialog.close());
            dialog.addEventListener('close', () => dialog.remove(), { once: true });
            actions.append(copy, download, status);
            details.append(summary, field, actions);
            dialog.append(details, close);
            doc.body.append(dialog);
            dialog.showModal();
            return true;
        }

        function finishExport(doc, conversation, format, options) {
            if (conversation.messages.length === 0) {
                const message = 'No messages found. The page structure may have changed.';
                const win = getWindow(doc);
                if (typeof win?.alert === 'function') win.alert(message);
                console.warn(`[Chat Exporter] ${message}`);
                return { conversation, content: '' };
            }

            let content = render(conversation, format);
            let filename = options.filename || filenameFor(conversation, format);
            let downloadContent = content;
            let mimeType = mimeFor(format);
            let files = [];
            let bundledImageCount = null;
            if (format === 'markdown' && options.bundleImages !== false) {
                const bundle = bundleMarkdownImages(content, doc);
                bundledImageCount = bundle.images.length;
                if (bundle.images.length) {
                    content = bundle.content;
                    // Custom names must not introduce paths into the archive.
                    const requestedName = String(filename);
                    const nameStart = Math.max(requestedName.lastIndexOf('/'), requestedName.lastIndexOf('\\')) + 1;
                    let basename = requestedName.slice(nameStart, nameStart + 160).replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '');
                    let nameEnd = basename.length;
                    while (nameEnd > 0 && (basename[nameEnd - 1] === '.' || basename[nameEnd - 1] === ' ')) nameEnd--;
                    basename = basename.slice(0, nameEnd) || 'Conversation.md';
                    const markdownName = basename.replace(/\.(?:md|zip)$/i, '') + '.md';
                    filename = markdownName.replace(/\.md$/i, '.zip');
                    files = [{ path: markdownName, data: content }, ...bundle.images];
                    downloadContent = createZip(files, doc);
                    mimeType = 'application/zip';
                }
            }

            if (options.download !== false) {
                downloadFile(doc, downloadContent, filename, mimeType);
                console.log(`[Chat Exporter] Exported ${conversation.messages.length} messages to ${filename}`);
            }

            // A short file that looks whole is worse than a warning: say so, once,
            // where the reader will see it.
            const widgetDebug = conversation.widgetDebug ? widgetDebugArtifacts(conversation, format) : null;
            const imageReport = conversation.imageReport;
            const hasImageIssues = Boolean(imageReport && (imageReport.sourceLinks || imageReport.unavailable));
            if (hasImageIssues) {
                const report = imageDiagnosticReport(conversation, format, bundledImageCount);
                console.warn(`[Chat Exporter] Image export report:\n${report}`);
                if (options.notify !== false && !widgetDebug && conversation.complete !== false) {
                    showImageDiagnostic(doc, imageReport, bundledImageCount, report, imageDiagnosticFixture(conversation, report));
                }
            }
            if (widgetDebug && options.notify !== false) {
                const unredacted = conversation.widgetDebugRedacted === false;
                const notice = (conversation.complete === false ? `${incompleteNotice(conversation)} ` : '') +
                    (unredacted ? 'The unredacted fixture contains private conversation content, identifiers, and media URLs.' :
                        'Download the redacted fixture to compare widget source and export output.');
                if (!showWidgetDiagnostic(doc, widgetDebug.report, notice, widgetDebug.fixture, { debug: true, unredacted })) {
                    console.info(widgetDebug.report);
                }
            } else if (conversation.complete === false && options.notify !== false) {
                const win = getWindow(doc);
                const report = widgetDiagnosticReport(conversation, format);
                if (report) {
                    const notice = incompleteNotice(conversation);
                    if (!showWidgetDiagnostic(doc, report, notice, widgetDiagnosticFixture(conversation)) && typeof win?.alert === 'function') win.alert(notice);
                } else {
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
            }

            return { conversation, content, filename, files, ...(widgetDebug ? { widgetDebug } : {}) };
        }

        function exportConversation(options = {}) {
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
            const conversation = await extractConversationFull({
                ...options,
                document: doc,
                format
            });

            return finishExport(doc, conversation, format, options);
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
                orderedWidgetAnchors,
                widgetRecoveryRanges,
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
                    if (event.complete === false) {
                        parts.status.textContent = event.unreachedMessages
                            ? `Incomplete — ${formatCount(event.unreachedMessages)} message(s) never loaded`
                            : event.unresolvedReports ? `Incomplete — ${formatCount(event.unresolvedReports)} research report(s) unavailable`
                            : 'Finished, but this export may be incomplete';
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
        const NATIVE_ITEM_ATTRIBUTE = 'data-chat-exporter-item';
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
            return Boolean(element && element.getClientRects().length);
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

        function closeShareMenu(doc) {
            doc.getElementById(MENU_ID)?.remove();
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
            menu.setAttribute('role', 'menu');
            menu.setAttribute('aria-label', 'Conversation export options');
            menu.style.cssText = [
                'position:fixed', 'z-index:100000', 'min-width:210px', 'padding:6px',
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
            }

            menu.append(
                createMenuItem(doc, 'Copy link', ICONS.link, async item => {
                    try {
                        await actions.copyLink();
                        item.querySelector('span').textContent = 'Copied!';
                        doc.defaultView.setTimeout(() => closeShareMenu(doc), 650);
                    } catch (error) {
                        console.error('[Chat Exporter] Could not copy the conversation link.', error);
                        item.querySelector('span').textContent = 'Copy failed';
                    }
                }),
                createMenuItem(doc, 'Export to Markdown', ICONS.markdown, () => {
                    closeShareMenu(doc);
                    actions.exportMarkdown();
                }),
                createMenuItem(doc, 'Export to PDF', ICONS.pdf, () => {
                    closeShareMenu(doc);
                    actions.exportPdf();
                })
            );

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
            for (const attribute of ['data-state', 'id', 'aria-controls', 'aria-expanded', 'aria-haspopup', 'data-testid', 'data-test-id']) {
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

        function cloneNativeItem(doc, template, label, format, action) {
            const item = template.cloneNode(true);
            item.setAttribute(NATIVE_ITEM_ATTRIBUTE, format);
            stripIdentity(item);
            replaceItemLabel(doc, item, label);
            replaceItemIcon(doc, item, format === 'pdf' ? ICONS.pdf : ICONS.markdown);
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
                if (menu.querySelector(`[${NATIVE_ITEM_ATTRIBUTE}]`)) continue;

                const shareItem = findShareItem(menu);
                if (!shareItem) continue;
                if (isSidebarMenu(doc, menu)) continue;

                const template = findCloneTemplate(menu, shareItem);
                if (!template) continue;

                const markdownItem = cloneNativeItem(
                    doc,
                    template,
                    'Export to Markdown',
                    'markdown',
                    actions.exportMarkdown
                );
                const pdfItem = cloneNativeItem(
                    doc,
                    template,
                    'Export to PDF',
                    'pdf',
                    actions.exportPdf
                );
                // Anchored to Share so exports keep their place in the list even
                // when Share itself is hidden.
                shareItem.insertAdjacentElement('afterend', pdfItem);
                shareItem.insertAdjacentElement('afterend', markdownItem);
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
            if (button.closest('[role="menu"], [data-radix-menu-content]')) return null;
            if (button.closest(`#${MENU_ID}, #${LAUNCHER_ID}`)) return null;
            if (button.closest(TURN_CONTAINER)) return null;

            if (testId(button).includes('share')) return button;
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

        function createLauncher(doc, actions) {
            const launcher = doc.createElement('button');
            launcher.id = LAUNCHER_ID;
            launcher.type = 'button';
            launcher.setAttribute('aria-haspopup', 'menu');
            launcher.title = 'Export this conversation';
            launcher.style.cssText = [
                'position:fixed', 'bottom:20px', 'right:20px', 'z-index:99999',
                'display:flex', 'align-items:center', 'gap:8px',
                'padding:10px 14px', 'border:0', 'border-radius:999px',
                'background:#10a37f', 'color:#fff', 'cursor:pointer',
                'font-family:ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
                'font-size:14px', 'font-weight:600',
                'box-shadow:0 2px 8px rgba(0,0,0,.25)'
            ].join(';');

            const glyph = renderIcon(doc, ICONS.download);
            if (glyph) launcher.appendChild(glyph);
            const label = doc.createElement('span');
            label.textContent = 'Export';
            launcher.appendChild(label);

            launcher.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                if (doc.getElementById(MENU_ID)) {
                    closeShareMenu(doc);
                    return;
                }
                openShareMenu(doc, launcher, actions, { includeNativeShare: false });
            });
            return launcher;
        }

        // Writing an unchanged style value still queues a mutation record, which
        // would feed our own observer back into this function forever.
        function setLauncherVisible(launcher, visible) {
            const display = visible ? 'flex' : 'none';
            if (launcher.style.display !== display) launcher.style.display = display;
        }

        // Native menu integration depends on a ChatGPT affordance that enterprise
        // policies can remove entirely. The launcher is the guaranteed entry point:
        // it appears whenever no share control is on the page (issue #31).
        function syncLauncher(doc, actions, state) {
            const launcher = doc.getElementById(LAUNCHER_ID);
            if (!state.forced && (findHeaderShareButton(doc) || !state.hasConversation())) {
                if (launcher) setLauncherVisible(launcher, false);
                return launcher;
            }
            if (!doc.body) return null;
            if (launcher) {
                setLauncherVisible(launcher, true);
                return launcher;
            }
            if (state.launcherDelay > 0 && doc.defaultView.Date.now() - state.startedAt < state.launcherDelay) {
                return null;
            }
            const mounted = createLauncher(doc, actions);
            doc.body.appendChild(mounted);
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
                    attributeFilter: ['class', 'hidden', 'style', 'data-state'],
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
