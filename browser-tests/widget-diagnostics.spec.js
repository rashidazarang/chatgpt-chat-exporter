const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');

test('a narrow screen can copy or explicitly save redacted diagnostics under Trusted Types', async ({ page }) => {
    const downloads = [];
    const errors = [];
    page.on('download', file => downloads.push(file.suggestedFilename()));
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width: 390, height: 740 });
    await page.route('**/*', route => {
        if (route.request().url() === 'https://chatgpt.com/engine.js') {
            return route.fulfill({ contentType: 'application/javascript', path: path.join(__dirname, '../src/extraction-engine.js') });
        }
        if (!route.request().isNavigationRequest()) return route.abort();
        return route.fulfill({
            contentType: 'text/html',
            headers: { 'content-security-policy': "script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'" },
            body: `<!doctype html><title>Private title</title><main>
                <div data-message-author-role="assistant" data-message-id="private-turn">Private prose
                    <div data-d-component="card"><input type="number" value="987321">
                        <a href="https://private.example/asset?key=876543">Private label</a>
                    </div>
                </div>
            </main><script src="/engine.js"></script>`
        });
    });
    await page.goto('https://chatgpt.com/?temporary-chat=true');
    const report = await page.evaluate(async () => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: value => { window.copied = value; } } });
        const result = await ChatExporterEngine.exportConversationFull({
            debugWidgets: true, scroll: false, chatGptMetadata: false, awaitStreaming: false, download: false
        });
        return result.widgetDebug.report;
    });
    const dialog = page.getByRole('dialog', { name: 'Widget diagnostic report' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox')).toHaveValue(report);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => window.copied)).toBeUndefined();
    await dialog.getByRole('button', { name: 'Copy report' }).click();
    expect(await page.evaluate(() => window.copied)).toEqual(report);
    expect(downloads).toEqual([]);
    const pending = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download redacted HTML fixture' }).click();
    const file = await pending;
    expect(downloads).toEqual(['chat-exporter-widget-debug.html']);
    const fixture = await fs.readFile(await file.path(), 'utf8');
    expect(fixture).toContain('Widget DOM');
    expect(fixture).toContain('Widget output');
    expect(report + fixture).not.toMatch(/private|987321|876543|https?:|href=/i);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
});
