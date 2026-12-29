# Contributing

Use Node.js 22.22.2+, 24.15.0+ or 26+. The shipped scripts run in the browser without Node.

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/` | Shared extraction engine, PDF writer, progress card and userscript menus |
| `scripts/` | Generate distribution files and assemble release assets |
| `test/`, `test-support/` | Node tests, synthetic fixtures and independent ZIP reader |
| `browser-tests/` | Chromium, Firefox and WebKit checks |
| `public/` | Deployed Vercel site, including generated bookmarklets |
| `docs/` | [Architecture](docs/ARCHITECTURE.md), [format guide](docs/EXPORTER_GUIDE.md), [JSON schema](docs/conversation.schema.json), release notes and historical audits |
| `demo/` | Historical screenshots and recording |
| `dist/` | Local release output, ignored by Git |

The root JavaScript files and `public/bookmarklets/` are generated. Their paths are used by existing installations. Edit sources in `src/` or `scripts/` and rebuild.

```sh
npm ci
npm run build
npm test
npx playwright install --with-deps
npm run test:browser
```

Open a pull request against `master`. Describe the problem, the behavior after the change and the checks you ran. Include a synthetic regression test for a fix. For provider changes, separate live browser observations from fixture tests. CI checks supported Node versions, generated files, dependencies, release packaging and three browser engines.

## Reporting problems

Include the exporter version, browser, installation method, provider, format and conversation type. Mention images, Deep Research and whether the tab stayed visible. Use synthetic examples. Never attach private chats, raw captures, tokens or signed URLs. Review any redacted widget report before sharing.

Follow [SECURITY.md](SECURITY.md) for vulnerabilities. Use [Discussions](https://github.com/rashidazarang/chatgpt-chat-exporter/discussions) for questions and ideas.

## Preparing a release

1. Match the versions in `package.json` and `src/extraction-engine.js`. Update the lockfile with `npm install --package-lock-only`.
2. Update the README, [changelog](CHANGELOG.md), site version and `docs/releases/vX.Y.Z.md`. Rebuild generated files.
3. Run `npm run release:prepare` and the browser suite. Complete the [release checks](docs/RELEASE_AUDIT.md) and review the CI artifacts before merging.
4. From a clean checkout of the reviewed merge, run `npm ci` and `npm run release:prepare` again. Verify the ZIP with `cd dist && shasum -a 256 -c SHA256SUMS`. The extracted folder has its own per-file checksums.
5. Create an annotated `vX.Y.Z` tag on that commit. Publish the matching notes with absolute links, the versioned ZIP and `dist/SHA256SUMS`. Verify the public downloads and installation channels.

The preparation command writes files locally. It never publishes a release.
