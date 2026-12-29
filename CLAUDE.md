# Working on ChatGPT Chat Exporter

Start with [the architecture guide](docs/ARCHITECTURE.md) for extraction,
archive construction and dated ChatGPT and Gemini layout observations.
[Contributing](CONTRIBUTING.md) describes the release workflow.

- Edit `src/` and `scripts/`. Preserve the public URLs for the root scripts,
  both userscripts and `public/bookmarklets/`. Regenerate them with
  `npm run build`. The build checks `ENGINE_VERSION` against `package.json`.
- Keep the ZIP, standalone Markdown and print-ready PDF actions distinct.
  Both userscripts expose all three. Keep credentials on the provider origin
  and mark unavailable content in the output.
- Add synthetic regressions for bug fixes. Never commit private conversations,
  authenticated captures, tokens or signed URLs. Follow [SECURITY.md](SECURITY.md).
- Run `npm ci`, `npm run build` and `npm test`. For browser work, follow the
  [browser checks](docs/COMPATIBILITY.md). Distinguish live checks from fixtures.
- Record changes in [the changelog](CHANGELOG.md) and the version's notes
  under `docs/releases/`. `npm run release:prepare` stages files locally.
  Publishing is a separate step.
