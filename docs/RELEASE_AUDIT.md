# Release verification

## v1.3.0 · December 29, 2026

The signed-in Chrome check used a conversation with text, images, uploads and generated files. The userscript menu and the code from the hosted ZIP bookmarklet produced byte-identical downloads. The bookmarklet code ran directly in a temporary tab. Saving and clicking a bookmark, and automatic userscript updates, remain separate manual checks.

| Check | Result |
| --- | --- |
| ZIP | All 57 entries passed integrity checks |
| Transcripts | All 54 messages appeared in Markdown and JSON, and in order in the 48-page PDF after normalizing formatting |
| Images | All 45 image files decoded and the PDF contained 45 image previews |
| Other files | Four ZIPs, three PDFs, a video and a Markdown file opened successfully |
| References | All 54 local attachment paths resolved. One repeated, unavailable link used a clearly marked earlier copy. |
| Original file | A separately downloaded ZIP matched its archived copy byte for byte |

This check covers one conversation. A reused path cannot establish the contents of an expired file. See [browser coverage](COMPATIBILITY.md) for the distinction between fixture tests and provider checks.

## Repeat for a release

1. Run the Node and browser suites. Test an empty attachment list, a large conversation, duplicated filenames and an inaccessible file.
2. In a signed-in chat, try **Export all (.zip)** from the menu and a saved bookmark. Compare message order with the chat. Extract the ZIP and open a sample of every attachment type.
3. Compare the JSON paths with the extracted files. Verify missing-file warnings, PDF text and image previews. Keep all private artifacts outside the repository.
4. Verify both installers, the hosted bookmarklet links and version numbers. Compare release downloads with their SHA-256 checksums.

[September 2026 audit](https://github.com/rashidazarang/chatgpt-chat-exporter/blob/master/docs/history/2026-09-release-audit.md)
