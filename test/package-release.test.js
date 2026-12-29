const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readZip } = require('../test-support/read-zip');
const { version } = require('../package.json');

test('release packaging removes stale files and checksums every distributed file', () => {
    const root = path.resolve(__dirname, '..');
    const destination = path.join(root, 'dist', `chatgpt-chat-exporter-v${version}`);
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'stale-fixture.txt'), 'must not ship');
    execFileSync(process.execPath, ['scripts/package-release.js'], { cwd: root });
    assert.equal(fs.existsSync(path.join(destination, 'stale-fixture.txt')), false);
    const sums = fs.readFileSync(path.join(destination, 'SHA256SUMS'), 'utf8');
    const manifest = sums.trim().split('\n').map(line => {
        const [expected, file] = line.split('  ');
        const bytes = fs.readFileSync(path.join(destination, file));
        assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), expected, file);
        return file;
    });
    const actual = fs.readdirSync(destination, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => path.relative(destination, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .filter(file => file !== 'SHA256SUMS');
    assert.deepEqual(actual.sort(), manifest.sort());
    assert.ok(manifest.includes('exporter-zip.js'));
    assert.ok(manifest.includes('public/bookmarklets/chatgpt-zip.txt'));
    assert.ok(manifest.includes('docs/conversation.schema.json'));
    assert.ok(manifest.includes(`docs/releases/v${version}.md`));
    const zip = fs.readFileSync(destination + '.zip');
    const zipSum = fs.readFileSync(path.join(root, 'dist', 'SHA256SUMS'), 'utf8');
    const name = path.basename(destination);
    assert.equal(zipSum, `${crypto.createHash('sha256').update(zip).digest('hex')}  ${name}.zip\n`);
    const files = readZip(zip);
    assert.equal(files.size, manifest.length + 1);
    for (const file of [...manifest, 'SHA256SUMS']) {
        const data = files.get(`${name}/${file}`);
        assert.deepEqual(data, fs.readFileSync(path.join(destination, file)), file);
        if (!file.endsWith('.md')) continue;
        for (const [, link] of data.toString().matchAll(/\]\(([^)\s]+)\)/g)) {
            if (/^(?:https?:|mailto:|#)/.test(link)) continue;
            const target = path.posix.join(name, path.posix.dirname(file), link.split('#')[0]);
            assert.ok(files.has(target), `Broken link in ${file}: ${link}`);
        }
    }
    execFileSync(process.execPath, ['scripts/package-release.js'], { cwd: root });
    assert.deepEqual(fs.readFileSync(destination + '.zip'), zip);
    assert.equal(fs.readFileSync(path.join(destination, 'SHA256SUMS'), 'utf8'), sums);
});
