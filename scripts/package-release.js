const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { version } = require('../package.json');
const { createZip } = require('../src/extraction-engine').internals;
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const name = `chatgpt-chat-exporter-v${version}`;
const destination = path.join(dist, name);
const files = [
    'exporter-zip.js', 'exporter-markdown.js', 'exporter-html.js', 'exporter-pdf.js',
    'gemini-exporter-markdown.js', 'selector-doctor.js',
    'chatgpt-markdown-exporter.user.js', 'chatgpt-pdf-exporter.user.js',
    'README.md', 'LICENSE', 'SECURITY.md',
    'docs/EXPORTER_GUIDE.md', 'docs/RELEASE_AUDIT.md', 'docs/COMPATIBILITY.md',
    'docs/conversation.schema.json', `docs/releases/v${version}.md`,
    'public/bookmarklets/index.html', 'public/bookmarklets/chatgpt-zip.txt',
    'public/bookmarklets/chatgpt-markdown.txt', 'public/bookmarklets/chatgpt-pdf.txt',
    'public/bookmarklets/chatgpt-html.txt', 'public/bookmarklets/gemini-markdown.txt'
];
const checksum = (data, file) => `${crypto.createHash('sha256').update(data).digest('hex')}  ${file}\n`;

// Read only listed files. A stray download or an older build must never ship.
const entries = files.map(file => ({ path: file, data: fs.readFileSync(path.join(root, file)) }));
const sums = entries.map(entry => checksum(entry.data, entry.path)).join('');
entries.push({ path: 'SHA256SUMS', data: Buffer.from(sums) });

// Use the same deterministic, UTF-8 ZIP writer as the exporter. Build the full
// archive before touching the previous package in case a source is missing.
const zip = Buffer.concat(createZip(entries.map(entry => ({
    path: `${name}/${entry.path}`, data: entry.data
}))));
fs.rmSync(destination, { recursive: true, force: true });
for (const entry of entries) {
    const target = path.join(destination, entry.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data);
}
fs.writeFileSync(path.join(dist, `${name}.zip`), zip);
fs.writeFileSync(path.join(dist, 'SHA256SUMS'), checksum(zip, `${name}.zip`));
console.log(`Prepared ${name}.zip and SHA256SUMS in ${dist} (${files.length} files)`);
