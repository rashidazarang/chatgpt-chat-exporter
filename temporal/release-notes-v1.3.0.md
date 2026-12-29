# v1.3.0 — Download a chat and its files together

Open a conversation and choose **Export all (.zip)** in either userscript. The console script `exporter-zip.js`, the ChatGPT ZIP bookmarklet and `ChatExporter.zip()` run the same export.

- Text-only conversations also produce a ZIP. Each includes Markdown, a searchable PDF generated locally, and the visible turns in `conversation.json`.
- Images, uploads, and generated files are saved under `images/` and `files/` when accessible. Extract the archive before following local links. Repeated file IDs share one file and same-name uploads remain separate.
- When a requested file cannot be saved, the other files still download. The progress card and transcript flag the gap and `missing-files.txt` lists the affected files.
- Standalone Markdown and print-ready HTML exports keep their existing behavior. Page capture now calls the window timer with its receiver bound, addressing the Firefox userscript error reported in [#61](https://github.com/rashidazarang/chatgpt-chat-exporter/issues/61).

- Filenames and code blocks survive ChatGPT’s reference annotations. Interface replies keep file buttons and supported rendered widgets. Debugging can report widget counts without dumping chat content.
- When ChatGPT hides Share, look for Export in the header or bottom-right corner.

The ZIP covers the open conversation. Availability depends on the current session, the provider and the [download limits](../docs/EXPORTER_GUIDE.md). Keep archives private and treat attachments as untrusted.
