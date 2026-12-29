# Changelog

[GitHub releases and downloads](https://github.com/rashidazarang/chatgpt-chat-exporter/releases) · [Compare v1.2.5 to v1.3.0](https://github.com/rashidazarang/chatgpt-chat-exporter/compare/v1.2.5...v1.3.0)

## [v1.3.0](docs/releases/v1.3.0.md) · December 29, 2026

**Export all (.zip)** saves one conversation as Markdown, a searchable PDF and JSON, together with available images, uploads and generated files. Both userscripts, the console script and the bookmarklet support it.

- [#65](https://github.com/rashidazarang/chatgpt-chat-exporter/pull/65) added the archive, missing-file reporting and the menu actions. It fixed Firefox timers, code blocks and repeated file paths.
- [#67](https://github.com/rashidazarang/chatgpt-chat-exporter/pull/67) improved late-loading widgets, charts and images. It also added a separate redacted diagnostic report and updated the browser test tools.
- The installer resolves all five text links on the web and offline. The release includes the [JSON schema](docs/conversation.schema.json) and [verification notes](docs/RELEASE_AUDIT.md).

## 1.x · Installation and compatibility

| Version | Change |
| --- | --- |
| [1.2.5](docs/releases/v1.2.5.md) | Converted interface replies to readable Markdown. |
| [1.2.4](docs/releases/v1.2.4.md) | Bundled Markdown with local image files. |
| [1.2.3](docs/releases/v1.2.3.md) | Restored capture on signed-in ChatGPT’s reversed timeline. |
| [1.2.2](docs/releases/v1.2.2.md) | Fixed interrupted replies and local dates. |
| [1.2.1](docs/releases/v1.2.1.md) | Recovered generated images and multiple uploads. |
| [1.2.0](docs/releases/v1.2.0.md) | Added self-contained bookmarklets and handled new transcript layouts and long chats. |
| [1.1.0](docs/releases/v1.1.0.md) | Made GitHub the primary install source for both userscripts. |

## 0.x · Extraction and formats

| Versions | Change |
| --- | --- |
| [0.12.0](docs/releases/v0.12.0.md) · [0.12.1](docs/releases/v0.12.1.md) | Read stored Markdown from ChatGPT and restored TeX in Gemini. |
| [0.11.0](docs/releases/v0.11.0.md) | Added math renderers and opt-in regenerated responses. |
| [0.10.0](docs/releases/v0.10.0.md) · [0.10.1](docs/releases/v0.10.1.md) · [0.10.2](docs/releases/v0.10.2.md) · [0.10.3](docs/releases/v0.10.3.md) | Added progress reporting and corrected turn order, accessibility labels and citations. |
| [0.9.5](docs/releases/v0.9.5.md) · [0.9.6](docs/releases/v0.9.6.md) · [0.9.7](docs/releases/v0.9.7.md) · [0.9.8](docs/releases/v0.9.8.md) | Fixed Gemini titles, checked completeness, sped up scrolling and paused timeouts in hidden tabs. |
| [0.9.0](docs/releases/v0.9.0.md) · [0.9.1](docs/releases/v0.9.1.md) · [0.9.2](docs/releases/v0.9.2.md) · [0.9.3](docs/releases/v0.9.3.md) · [0.9.4](docs/releases/v0.9.4.md) | Added image and message metadata, handled in-progress replies and improved provider detection. |
| [0.8.0](docs/releases/v0.8.0.md) · [0.8.1](docs/releases/v0.8.1.md) · [0.8.2](docs/releases/v0.8.2.md) · [0.8.3](docs/releases/v0.8.3.md) | Added native menus, a fallback launcher, source references and virtualized history capture. |
| [0.7.0](docs/releases/v0.7.0.md) · [0.7.1](docs/releases/v0.7.1.md) · [0.7.2](docs/releases/v0.7.2.md) | Unified extraction and improved privacy, code fences and whitespace handling. |
| [0.6.0 notes](docs/releases/v0.6.0.md) | Updated selectors, tables, code and math. This entry has release notes only. |
| [0.5.0](https://github.com/rashidazarang/chatgpt-chat-exporter/tree/v0.5.0) · [0.4.0](https://github.com/rashidazarang/chatgpt-chat-exporter/tree/v0.4.0) | Introduced Gemini support, smarter filenames and print-ready output. |
| [0.3.1](https://github.com/rashidazarang/chatgpt-chat-exporter/tree/v0.3.1) · [0.3.0](docs/releases/v0.3.0.md) | Established the current project and fixed speaker attribution. |

The [legacy tags](docs/history/legacy-tags.md) preserve the early, independent userscript history. Archived development material includes the [previous site](https://github.com/rashidazarang/chatgpt-chat-exporter/tree/v1.2.5/site), [planning notes](https://github.com/rashidazarang/chatgpt-chat-exporter/blob/v1.2.5/temporal/current-state.md) and [September 2026 audit](docs/history/2026-09-release-audit.md).
