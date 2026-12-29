# ChatGPT Chat Exporter

[![Release](https://img.shields.io/github/v/release/rashidazarang/chatgpt-chat-exporter)](https://github.com/rashidazarang/chatgpt-chat-exporter/releases/latest)
[![CI](https://github.com/rashidazarang/chatgpt-chat-exporter/actions/workflows/ci.yml/badge.svg)](https://github.com/rashidazarang/chatgpt-chat-exporter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

Save the open ChatGPT conversation as **one ZIP** with Markdown, a searchable PDF, JSON, images and available files. The export runs in your browser using your current session. Gemini conversations can be saved as Markdown.

[Install a bookmarklet](https://chatgpt-chat-exporter.vercel.app/bookmarklets/) · [Download v1.3.0](https://github.com/rashidazarang/chatgpt-chat-exporter/releases/download/v1.3.0/chatgpt-chat-exporter-v1.3.0.zip) · [Release notes](docs/releases/v1.3.0.md)

## How to use

### Bookmarklet

1. In Chrome or Edge, show the bookmarks bar with **Ctrl+Shift+B** or **⌘⇧B**.
2. Open the [installer](https://chatgpt-chat-exporter.vercel.app/bookmarklets/) and drag **ChatGPT → Export all (.zip)** onto the bar. In the downloaded release, you can open [the offline installer](public/bookmarklets/index.html) instead.
3. Open the ChatGPT conversation, click the bookmark and keep the tab visible until the download finishes.

Replace the bookmark to upgrade. Firefox limits bookmark length, so use a userscript or the browser console there.

### Userscript

Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/). Choose **one** installer. Both add the same ZIP, Markdown and PDF actions.

| Installer | GitHub | Greasy Fork |
| --- | --- | --- |
| Markdown | [Install](https://github.com/rashidazarang/chatgpt-chat-exporter/raw/master/chatgpt-markdown-exporter.user.js) | [Mirror](https://greasyfork.org/en/scripts/530789-chatgpt-chat-exporter-markdown) |
| PDF | [Install](https://github.com/rashidazarang/chatgpt-chat-exporter/raw/master/chatgpt-pdf-exporter.user.js) | [Mirror](https://greasyfork.org/en/scripts/530790-chatgpt-chat-exporter-pdf) |

Reload ChatGPT. Open **•••** or **Share** and choose **Export all (.zip)**. If Share is hidden, look for **Export** in the header or bottom-right corner. If you only see the older options, update your userscript to v1.3.0 or later and reload.

### Browser console

Open a conversation, review the script for your format, then run its contents in the browser’s developer console. With a userscript active, you can also run `ChatExporter.zip()`.

| Script | What downloads |
| --- | --- |
| [ChatGPT ZIP](exporter-zip.js) | One archive even for a text-only chat |
| [ChatGPT Markdown](exporter-markdown.js) | A Markdown file, bundled into a ZIP when image bytes are available |
| [ChatGPT PDF-ready](exporter-pdf.js) | Print-ready HTML. Open it and choose **Print → Save as PDF** |
| [ChatGPT HTML](exporter-html.js) | A styled web page |
| [Gemini Markdown](gemini-exporter-markdown.js) | A Markdown transcript of the open Gemini conversation |

## Inside a chat ZIP

Extract the whole archive before opening the Markdown. Keep the folders beside the transcript so links continue to work.

```text
Conversation (YYYY-MM-DD).md
Conversation (YYYY-MM-DD).pdf
conversation.json
images/              when images were saved
files/               when other attachments were saved
missing-files.txt    when a requested file could not be retrieved
```

The ZIP covers the active conversation branch. It keeps code blocks, citations, equations, timestamps and supported widget content when available. The [JSON schema](docs/conversation.schema.json) describes the transcript and attachment references.

ChatGPT may expire or remove a file. Downloads default to 256 MiB per attachment and 512 MiB total. Check the progress card, `missing-files.txt` and the JSON `complete` flag for gaps. A repeated link that reuses an earlier saved copy is marked `previousCopy`. See the [format guide](docs/EXPORTER_GUIDE.md) for limits and troubleshooting.

## Privacy

The exporter reads the provider’s page and may request files from the provider or its CDN. It sends no chat content to this project. Keep exported chats private, treat attachments as untrusted and review diagnostics before sharing them. See [SECURITY.md](SECURITY.md).

## Project

- [Browser coverage](docs/COMPATIBILITY.md) and [release checks](docs/RELEASE_AUDIT.md)
- [Changelog](https://github.com/rashidazarang/chatgpt-chat-exporter/blob/master/CHANGELOG.md) and [GitHub releases](https://github.com/rashidazarang/chatgpt-chat-exporter/releases)
- [Source layout and development](https://github.com/rashidazarang/chatgpt-chat-exporter/blob/master/CONTRIBUTING.md) and [bug reports](https://github.com/rashidazarang/chatgpt-chat-exporter/issues/new/choose)

Built by [Rashid Azarang](https://rashidazarang.com), Senior AI Engineer in Mexico. [Contact Rashid](https://rashidazarang.com/contact) for work on AI agents, LLM evaluation and MCP servers.

[MIT license](LICENSE)
