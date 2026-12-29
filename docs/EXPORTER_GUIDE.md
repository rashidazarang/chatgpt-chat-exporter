# ChatGPT Chat Exporter - Format Guide

## Available Exporters

All shipped exporters are generated from the shared engine in `src/extraction-engine.js`. The console scripts remain self-contained and pasteable; the userscripts embed the same engine plus the native ChatGPT menu integration from `src/userscript-ui.js` at build time.

### Export all (.zip)

Choose **Export all (.zip)** in either ChatGPT userscript or run [exporter-zip.js](../exporter-zip.js). The installed console shortcut is `ChatExporter.zip()`. The archive includes the following files.

| Entry | Contents |
| --- | --- |
| `<title> (YYYY-MM-DD).md` | Markdown with local links for recovered files |
| `<title> (YYYY-MM-DD).pdf` | Searchable, paginated PDF transcript with previews of supported local images |
| [`conversation.json`](conversation.schema.json) | Visible messages on the active branch, senders, available timestamps, local references and completeness |
| `images/` and `files/` | Available raster images, uploads and generated files |
| `missing-files.txt` | Appears when a requested attachment failed, expired or exceeded a limit |

Extract the entire ZIP before opening its contents. The PDF uses a transcript layout. Code and equations may retain Markdown notation. If canvas is disabled, some non-Western glyphs or previews may be unavailable in the PDF. The Markdown and JSON preserve the text.

A single extraction feeds the three transcripts. ChatGPT file IDs and generated download links use the open session. Downloads are limited by default to 256 MiB per file and 512 MiB in total for retrieved attachments. The page fallback can only save media exposed by the page and uses the existing embedded-image limits. The exporter does not crawl outside links, recover deleted files or include hidden system records. If a file is missing, check whether it still opens in ChatGPT.

Each generated link is checked in the message that created it. If a later message repeats the same path, lists other files but no new version, and ChatGPT returns 404, the link points to the last saved copy. The transcript labels it and its JSON attachment has `previousCopy: true`. Files with matching names from different messages are kept separately.

The exporter matches a rendered widget to its stored reply by message ID. It can revisit turns as they load, capture the current settings of visible controls and save supported charts as static PNGs. It keeps accessible text when available. A signed or unreadable image may have no local copy. Check `missing-files.txt` for gaps.

### Checking widgets and images

Set `DEBUG_WIDGETS` to `true` in the ChatGPT console script or pass `debugWidgets: true` to `ChatExporterEngine.exportConversationFull()`. The report shows which widgets were observed and which could be saved. Choose the HTML download in the report to compare a redacted view of the page structure with the exported result. The diagnostic file stays separate from the conversation ZIP. Review it before attaching it to a bug report. Applications that suppress the dialog with `notify: false` can read `result.widgetDebug.report` and `result.widgetDebug.fixture`.

For slow canvas images, set `imageRasterizationAttempts` (1–10, default 3) and `imageRasterizationRetryDelayMs` (0–2000, default 100) on the async engine call. To change the defaults when building the exporters, set `CHAT_EXPORTER_IMAGE_RASTERIZATION_ATTEMPTS` and `CHAT_EXPORTER_IMAGE_RASTERIZATION_RETRY_DELAY_MS` before running `npm run build`. Retries stop when the page changes the source or blocks access to the pixels.

To adjust the download limits with the engine loaded, use the async API. For example, this allows up to 150 MiB per file and 300 MiB total. Larger archives require more browser memory.

```js
await ChatExporterEngine.exportConversationFull({
    provider: 'chatgpt', format: 'zip',
    maxArchiveFileBytes: 150 * 1024 * 1024,
    maxTotalArchiveBytes: 300 * 1024 * 1024
});
```

### 1. **exporter-markdown.js** - Markdown Export
- **Output:** `.md` for text-only conversations; `.zip` when image bytes are available
- **Best for:** Text editors, GitHub, documentation
- **File naming:** `{ConversationTitle} (YYYY-MM-DD).md` or `.zip`
- **Features:**
  - Clean markdown formatting
  - Preserves code blocks with syntax highlighting
  - Converts rendered tables to Markdown tables
  - Exports MathJax/KaTeX equations as `$...$` and `$$...$$`
  - Saves available raster images as files in an `images/` folder, referenced by relative Markdown links
  - Downloads the document and images together as a ZIP; repeated images share one file
  - Keeps remote links or readable placeholders when image bytes are unavailable
  - Lightweight text format
  - Easy to edit and share

### 2. **exporter-pdf.js** - PDF Export
- **Output:** HTML file optimized for PDF conversion
- **Best for:** Archiving, printing, sharing as professional documents
- **File naming:** `{ConversationTitle} (YYYY-MM-DD) - PrintToPDF.html`
- **Features:**
  - Works without external runtime libraries; site CSP still applies
  - Professional formatting with blue/gray message boxes
  - Preserves printable code blocks, tables, and equations
  - Keeps available raster images and readable file/artifact references
  - Automatic page break handling
  - Clear on-screen instructions (hidden in PDF)
  - One-click conversion to PDF via browser print

### 3. **exporter-html.js** - HTML Export
- **Output:** `.html` files
- **Best for:** Web viewing, custom styling, print-to-PDF
- **File naming:** `{ConversationTitle} (YYYY-MM-DD).html`
- **Features:**
  - Styled HTML with CSS
  - Keeps code blocks and tables as structured HTML
  - Keeps links, media placeholders, and file/artifact placeholders
  - Can be opened in any browser
  - Print to PDF using browser (Ctrl+P / Cmd+P)
  - Includes formatting and structure

## How to Use

1. **Open ChatGPT conversation** in your browser
2. **Open Developer Console** (F12 or right-click → Inspect → Console)
3. **Copy the entire contents** of your chosen exporter file
4. **Paste in console** and press Enter
5. **File will download automatically**

## Google Gemini

Use `gemini-exporter-markdown.js` from a conversation at `gemini.google.com/app`. The Gemini adapter looks for current `user-query`, `model-response`, `message-content`, and `code-block` structures before falling back to broader selectors.

## Quick Comparison

| Format | File Size | Editability | Formatting | Best Use Case |
|--------|-----------|-------------|------------|---------------|
| All (.zip) | Varies with attachments | Yes | Markdown, PDF, JSON | Offline archive |
| Markdown (.md / .zip) | Small text; separate image bytes | Easy | Basic | Documentation, GitHub |
| Standalone PDF-ready (.html) | Medium | No | Print layout | Save as PDF in the browser |
| HTML (.html) | Small | Yes (with editor) | Rich | Web viewing, Custom styling |

## Notes

- **PDF Exporter:** Downloads an HTML file with clear instructions. Open it and press Ctrl+P to save as PDF
- **Userscripts:** Both include ZIP, Markdown and PDF-ready actions in the conversation and Share menus
- **HTML Exporter:** Basic HTML for web viewing. Can also be printed to PDF but without special formatting
- **File Names:** All exporters now use the conversation title for better organization
- **Math:** Markdown exports use common MathJax delimiters so compatible viewers can render equations
- **Markdown images:** Extract the ZIP before opening the `.md` file. Keep its `images/` folder beside it so local image links work. Image files can be opened and copied independently. HTML/PDF-ready output continues to embed images.
- **Compatibility:** synthetic regression tests cover ChatGPT and Gemini shapes. Current live browser validation is tracked in [RELEASE_AUDIT.md](RELEASE_AUDIT.md); historical live observations are not a current compatibility guarantee.
- **Development:** Run `npm run build` after editing `src/extraction-engine.js`; `npm test` verifies generated scripts are up to date and runs jsdom fixture coverage.

## Troubleshooting

### Only Markdown downloaded?

Update one installer to v1.3.0, refresh the chat and select **Export all (.zip)**. For console exports use `exporter-zip.js`. The Markdown action only bundles images.

### Standalone PDF not working?
- The PDF exporter creates an HTML file optimized for printing
- Open the downloaded HTML file in your browser
- Press Ctrl+P (Cmd+P on Mac) and choose "Save as PDF"

### No messages found?
- Make sure you're on a ChatGPT conversation page
- Try refreshing the page and running the script again
- Check console for error messages

### Duplicate messages?
- Duplicate copies of one message on the page collapse by identity: ChatGPT's message id, its numbered turn, or its position in the conversation
- Repeated identical turns — two "OK" replies, say — are separate messages and are kept

## Bookmarklets and large conversations

Drag a format link from the [installer](https://chatgpt-chat-exporter.vercel.app/bookmarklets/) to your bookmarks bar. Alternatively, copy the text of a [bookmarklet file](https://github.com/rashidazarang/chatgpt-chat-exporter/tree/master/public/bookmarklets) into a new bookmark's URL, or open `public/bookmarklets/index.html` from a downloaded repository and drag a format link to the bookmarks bar. The entire program is embedded, with no remote code loader; replace the bookmark to upgrade. Each one is over 100,000 characters: Chromium-based browsers store that, while Firefox rejects bookmark URLs longer than 65,536 characters — use the userscript or console there.

For ChatGPT Markdown, `conversationFetchTimeout` defaults to 60000 ms and `conversationMaxDuration` to 120000 ms. Optional enrichment uses a separate 5000 ms request timeout and 15000 ms budget. Existing explicit `metadataFetchTimeout` / `metadataMaxDuration` overrides still apply to the primary read unless the new conversation options are set. A supplied `metadataDeadline` remains an outer bound. HTML/PDF remain DOM-first: after scrolling, they read the stored conversation with the same primary budget, check the capture against it, and render any turn the sweep missed from it — including after the sweep ran out of `maxDuration`. Temporary chats have no stored copy, so there the page is the only source.

Completed Deep Research reports can be recovered from app metadata and task streams. An unavailable report makes the export incomplete and leaves a visible warning in the saved file. Recovered HTML/PDF text is escaped; it preserves content and sources, not the original iframe’s rendered layout.

Downloaded images get time in proportion to their number: 15 seconds plus 3 per image, up to 3 minutes, with 15 seconds per download. Set `attachmentMaxDuration` / `attachmentFetchTimeout` to change that; an explicit `metadataMaxDuration` / `metadataFetchTimeout` also bounds it. Generated images and code-execution charts are read from the stored conversation in Markdown exports, and from the page in HTML/PDF — as the page's own copy of the file where it has one (a `blob:` URL), otherwise drawn through a canvas. A turn the scroll missed, and an upload the page had not loaded, are filled from the stored conversation.

Signed-in ChatGPT scrolls its transcript in reverse and loads older history only while it is held at the top, in batches seconds apart. The export climbs from the newest message and holds the top for `historyWait` (default 8000 ms) before taking it for the start of the conversation. `maxScrollSteps` (default 2000) only stops a scroll that costs no time; `maxDuration` bounds it.

Embedded DOM images and downloaded attachments share `maxTotalEmbeddedImageBytes` (default 50 MiB) and `maxEmbeddedImageBytes` (default 20 MiB). `maxCanvasPixels` defaults to 16,777,216 and is checked before canvas allocation or serialization. Set a byte budget to zero to disable embedding; remote URLs or readable placeholders remain. These limits do not rewrite data URLs already contained in the provider’s native Markdown text.

At download time, Markdown image data URLs are moved into the ZIP as raster files; code examples remain verbatim. The engine's `exportConversation` and `exportConversationFull` return the rewritten Markdown as `content`, the download name as `filename`, and the archive entries as `files` (each has `path` and `data`). Passing `download: false` prepares the same entries without saving them. Set `bundleImages: false` to retain the previous inline-data-URL Markdown behavior. The low-level Markdown serializer remains a text serializer.
