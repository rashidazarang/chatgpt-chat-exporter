const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
function configureRasterization(source, setting, min, max) {
    const name = 'CHAT_EXPORTER_IMAGE_RASTERIZATION_' + setting;
    const value = process.env[name];
    if (!value) return source;
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
        throw new Error(`${name} must be an integer from ${min} to ${max}.`);
    }
    const declaration = 'const DEFAULT_IMAGE_RASTERIZATION_' + setting + ' = ';
    if (!source.includes(declaration)) throw new Error('Missing configuration for ' + name);
    return source.replace(new RegExp(declaration + '\\d+;'), declaration + Number(value) + ';');
}
// Inline the same function used by Node so every installer works offline.
const pdfSource = require('../src/archive-pdf').toString();
const engineTemplate = fs.readFileSync(path.join(repoRoot, 'src', 'extraction-engine.js'), 'utf8').trim()
    .replace(/^    const renderArchivePdf = .*;$/m, () => indent(pdfSource, 4));
const engineSource = configureRasterization(
    configureRasterization(engineTemplate, 'ATTEMPTS', 1, 10), 'RETRY_DELAY_MS', 0, 2000);
if (!engineSource.includes(pdfSource.split('\n')[0])) throw new Error('PDF renderer was not bundled.');
const userscriptUiSource = fs.readFileSync(path.join(repoRoot, 'src', 'userscript-ui.js'), 'utf8').trim();
const progressOverlaySource = fs.readFileSync(path.join(repoRoot, 'src', 'progress-overlay.js'), 'utf8').trim();
const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const checkOnly = process.argv.includes('--check');
if (!engineSource.includes(`const ENGINE_VERSION = '${version}';`)) {
    throw new Error('ENGINE_VERSION must match package.json before building a release.');
}

const GENERATED_NOTICE = `// Generated from src/extraction-engine.js by scripts/build-exporters.js.
// Edit the source engine or this build script, then run npm run build.

`;

function runner(provider, format) {
    return `${GENERATED_NOTICE}(() => {
    'use strict';

    // Set to false to omit ChatGPT's per-answer reasoning/progress updates.
    const INCLUDE_REASONING = true;
    // Set to true for a widget report and an optional redacted HTML fixture.
    const DEBUG_WIDGETS = false;

${indent(engineSource, 4)}

${indent(progressOverlaySource, 4)}

    // The progress card is an enhancement: if it cannot be created, the export
    // runs exactly as it always has.
    const progress = globalThis.ChatExporterProgress.create(document);

    globalThis.ChatExporterEngine.exportConversationFull({
        provider: '${provider}',
        format: '${format}',
        includeReasoning: INCLUDE_REASONING,
        debugWidgets: DEBUG_WIDGETS,
        onProgress: progress.onProgress
    }).catch(error => {
        progress.destroy();
        console.error('[Chat Exporter] Export failed.', error);
    });
})();
`;
}

// Paste-into-the-console health check. Generated from the same engine as the
// exporters so it always reports on the selectors that actually ship.
function doctor() {
    return `${GENERATED_NOTICE}(() => {
    'use strict';

${indent(engineSource, 4)}

    globalThis.ChatExporterEngine.diagnose().then(report => {
        console.log('%c[Chat Exporter] Selector health — ' + report.provider + ' (engine ' + report.version + ')',
            'font-weight:bold');
        console.log('Messages found: ' + report.messagesFound +
            ' · resolved selector: ' + (report.resolvedMessageSelector || 'none') +
            ' · scroll container: ' + report.scrollContainer);
        console.log('Title: "' + report.title.value + '" (via ' + report.title.resolvedBy + ')');
        console.table(report.messageSelectors);
        console.table(report.contentSelectors);
        if (report.api) console.log('Private API:', report.api);
        report.notes.forEach(note => console.log('[Chat Exporter] ' + note));
        if (report.warnings.length) {
            report.warnings.forEach(warning => console.warn('[Chat Exporter] ' + warning));
        } else {
            console.log('%cNo drift detected.', 'color:green');
        }
        globalThis.ChatExporterReport = report;
        console.log('Full report saved to window.ChatExporterReport');
    }).catch(error => console.error('[Chat Exporter] Health check failed.', error));
})();
`;
}

function userscriptHeader(name, version, description, fileName) {
    // GitHub is the canonical distribution channel (issue #34): the GreasyFork
    // listing went stale at a higher version number, so installs from GitHub
    // must carry their own update/download URLs to keep updating from GitHub.
    const rawUrl = `https://github.com/rashidazarang/chatgpt-chat-exporter/raw/master/${fileName}`;
    return `// ==UserScript==
// @name         ${name}
// @namespace    https://github.com/rashidazarang/chatgpt-chat-exporter
// @version      ${version}
// @description  ${description}
// @author       rashidazarang
// @homepageURL  https://github.com/rashidazarang/chatgpt-chat-exporter
// @supportURL   https://github.com/rashidazarang/chatgpt-chat-exporter/issues
// @downloadURL  ${rawUrl}
// @updateURL    ${rawUrl}
// @match        https://chat.openai.com/*
// @match        https://chatgpt.com/*
// @match        https://chatgpt.com/c/*
// @match        https://chat.com/*
// @grant        none
// @license      MIT
// ==/UserScript==

`;
}

function userscript(name, description, fileName) {
    return `${userscriptHeader(name, version, description, fileName)}(() => {
    'use strict';

${indent(engineSource, 4)}

${indent(progressOverlaySource, 4)}

${indent(userscriptUiSource, 4)}

    globalThis.ChatExporterUi.install({
        engine: globalThis.ChatExporterEngine,
        progress: globalThis.ChatExporterProgress
    });
})();
`;
}

function indent(value, spaces) {
    const prefix = ' '.repeat(spaces);
    return value.split('\n').map(line => line ? `${prefix}${line}` : '').join('\n');
}

const outputs = new Map([
    ['exporter-zip.js', runner('chatgpt', 'zip')],
    ['exporter-markdown.js', runner('chatgpt', 'markdown')],
    ['exporter-html.js', runner('chatgpt', 'html')],
    ['exporter-pdf.js', runner('chatgpt', 'pdf')],
    ['gemini-exporter-markdown.js', runner('gemini', 'markdown')],
    ['selector-doctor.js', doctor()],
    ['chatgpt-markdown-exporter.user.js', userscript(
        'ChatGPT Chat Exporter - Markdown',
        'Save a ChatGPT conversation as ZIP with Markdown, PDF, JSON and attachments, or export individual formats',
        'chatgpt-markdown-exporter.user.js'
    )],
    ['chatgpt-pdf-exporter.user.js', userscript(
        'ChatGPT Chat Exporter - PDF',
        'Save a ChatGPT conversation as ZIP with Markdown, PDF, JSON and attachments, or export individual formats',
        'chatgpt-pdf-exporter.user.js'
    )]
]);

let failed = false;

for (const [relativePath, content] of outputs) {
    const absolutePath = path.join(repoRoot, relativePath);

    if (checkOnly) {
        const current = fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : null;
        if (current !== content) {
            console.error(`${relativePath} is not up to date. Run npm run build.`);
            failed = true;
        }
        continue;
    }

    fs.writeFileSync(absolutePath, content);
    console.log(`Wrote ${relativePath}`);
}

if (failed) {
    process.exitCode = 1;
}
