# Exporter architecture

The exporter runs in the browser. Each entry point reads the conversation the
user has open, builds the requested documents locally and starts a download.
The [format guide](EXPORTER_GUIDE.md) covers installation, output files and
options. This guide explains the implementation and the provider behavior
behind it. Paths in code spans start at the repository root.

## Source and distribution

| Source | Responsibility |
| --- | --- |
| `src/extraction-engine.js` | Provider adapters, message selection, stored records, serialization, attachment retrieval, ZIP writing and downloads |
| `src/archive-pdf.js` | Searchable PDF bytes for the complete ZIP, including local image previews |
| `src/userscript-ui.js` | ChatGPT menus, launcher and `window.ChatExporter` |
| `src/progress-overlay.js` | Progress and completeness feedback for console scripts and userscripts |
| `scripts/build-exporters.js` | Inlines the PDF renderer, checks the engine version and generates the root browser scripts |
| `scripts/build-bookmarklets.js` | Minifies the console runners with Terser and generates the installer and URL files under `public/bookmarklets/` |
| `scripts/package-release.js` | Stages the release files and their checksums in `dist/` |

The root `exporter-*.js` files, `gemini-exporter-markdown.js`, both
`*.user.js` files and `selector-doctor.js` are generated. Their paths are
public install and update URLs. Edit the sources, then run `npm run build`.
The two userscripts share all three menu actions and take their version from
`package.json`. A bookmarklet contains the entire runner, so an installed
bookmark needs replacing to pick up a new build.

## From the open chat to a download

All console runners and both userscripts call `exportConversationFull`.
It selects the source, extracts messages and passes the result to the download
path. A single read supplies all three transcripts in a complete ZIP.

| Action | First source | Output |
| --- | --- | --- |
| ChatGPT Export all | Stored record via the Markdown path, with page fallback | ZIP containing Markdown, PDF, JSON and available attachments |
| ChatGPT Markdown | Stored record, with page fallback | Markdown, bundled in a ZIP when local image bytes are available |
| ChatGPT HTML or standalone PDF | Rendered page, enriched from the stored record when available | HTML or print-ready HTML |
| Gemini Markdown | Rendered page | Markdown with the same standalone image bundling rules |

`canUsePayloadSource` requires the ChatGPT provider, a conversation ID,
Markdown extraction and permission to read metadata. The ZIP branch sets
`format: 'markdown'` for extraction and supplies a per-export `WeakMap`
for file descriptors. A stored record usually avoids scrolling. Missing
widgets or images can still require a targeted pass through the page.
Temporary and shared chats can lack a stored record. A failed primary read
falls back to page capture.

### Complete ZIP

1. **Select messages.** `activePayloadMessages` follows the active branch.
   `renderConversationFromPayload` resolves reports, selects visible replies,
   attaches visible recaps and matches rendered widgets by message ID.
   `archiveRecord` keeps file identifiers with their source message.
2. **Collect references.** `buildArchive` scans actual Markdown destinations,
   preserving code examples and inline code. `preserveInterfaceDownloads`
   recovers download buttons omitted by a widget's Markdown fallback. Uploads
   share a download by file ID. A generated file uses the pair of message ID
   and sandbox path so two revisions can keep the same filename.
3. **Retrieve files.** `downloadArchiveFile` restricts generated downloads to
   validated paths under `/mnt/data/` in the open conversation. It can also
   try file and library IDs. A repeated path can use its last saved copy only
   after a confirmed 404 when the later reply lists other files and omits
   that path. The transcript flags the substitution and JSON records
   `previousCopy: true`. Keep distinct revisions separate.
4. **Resolve local paths.** Raster files go under `images/`. Other files get
   numbered, sanitized names under `files/` to avoid collisions even on
   case-insensitive filesystems. Preserve readable labels when a download
   fails. A failed attachment adds a line to `missing-files.txt` and makes
   `conversation.json` report `complete: false`. The remaining content still
   downloads.
5. **Render once.** The same messages feed JSON and Markdown. The
   [conversation schema](conversation.schema.json) defines the JSON fields.
   Inline images can appear only in the Markdown content of a message, so
   check both content and attachment references when auditing files. The PDF
   renderer paginates the Markdown and embeds supported local previews.
   It uses standard PDF fonts for Western text and canvas-backed glyphs with
   Unicode mappings for other scripts. Group joined characters before
   painting. A missing canvas can limit glyphs and previews. The original text
   remains in Markdown and JSON.
6. **Write the archive.** `createZip` writes each entry and its CRC. The
   standalone Markdown path also uses this writer when `bundleMarkdownImages`
   finds local image bytes. Setting `bundleImages: false` keeps images inline
   for that standalone action.

### Request boundaries and defaults

Use the existing session only on the provider origin. Authenticated requests
refuse redirects. Signed HTTPS file requests to a CDN omit credentials and
referrer. Check the response body as well as the status. A file endpoint can
return an error envelope with HTTP 200. A provider-specific authorization
code can accompany HTTP 404. Retry account selection only on recognized
authorization failures. Keep all credentials and signed URLs out of diagnostics.

| Operation | Per request | Overall budget |
| --- | --- | --- |
| Primary conversation, including recovery after a page capture | 60 seconds | 120 seconds |
| Optional metadata and reports | 5 seconds | 15 seconds |
| Standalone image enrichment | 15 seconds | 15 seconds plus 3 per image, up to 3 minutes |
| ZIP file retrieval | 90 seconds | 120 seconds plus 12 per pending item, up to 15 minutes |

`fetchWithTimeout` includes reading the body in the deadline. Explicit timeouts
and upstream deadlines can shorten these budgets. Keep the primary read
independent of the scroll deadline so a long HTML export can still recover
missing turns.

Separate the byte limits too. Downloaded archive files default to 256 MiB
each and 512 MiB total. Inline page media defaults to 20 MiB per image and
50 MiB total. Check limits during reads and before allocating canvases.
Only safe raster formats can be embedded. A supported chart can be captured
as a static PNG. Avoid embedding arbitrary SVG markup.

## Message fidelity

### Stored conversation

- **Branches and order.** An edit or regeneration leaves siblings in the
  mapping. Export the active branch by default. `includeVariants: true`
  appends labeled alternatives next to the turn they replaced.
- **Visible answers.** Count renderable entries. Ignore internal tool calls
  and empty assistant shells. `isToolMediaMessage` accepts a visible generated
  image or chart carried by a tool record without text. A tool returning page
  images alongside instructions can otherwise leak its internal work into
  the transcript. An image-only message can have empty `payloadContentText`.
- **Interruption.** Only the final turn can still be streaming. Older stopped
  replies remain part of the conversation. Mark a partial answer, close any
  open code fence and add a stand-in for a reply that saved no text.
  Keep a completed Deep Research report alongside its later summary.
  Unresolved reports make the export incomplete.
- **File identifiers.** Parse the ID after the scheme in
  `sediment://file_…` and `file-service://file-…`. A scan of the whole
  pointer can mistake the scheme for the ID. Match by identifier because
  names repeat.
- **Citations.** Resolve private-use citation markers through
  `metadata.content_references`. Keep the range escaped as
  `[\uE200-\uE20F]` in source and test ordinary hyphenated prose. The page
  path also collects links before UI removal. Source buttons can contain
  JSON in `data-assistant-sources-payload`. Only HTTP(S) targets qualify.
- **Dates.** Use the local calendar when constructing filenames. UTC dates
  can move evening exports to the following day.

### Interface replies and rendered widgets

`payloadInterfaceMessage` looks for a Markdown fallback in the provider's
interface metadata. Treat specific `model_dil*` names as subject to change.
Without a fallback, `renderDilSource` requires evidence of interface syntax
outside code. Keep ordinary prose, HTML examples, generic types, TeX,
framework examples and user prompts intact. In particular, `Option<Card>`,
`<mat-card>`, `{@link}` and `<button onClick={…}>` can all be examples.

A page may expose a control's current value or a chart omitted by the stored
reply. `captureStoredWidgets` matches unambiguous IDs, checks placeholders and
can revisit a partially rendered turn. `captureStoredImages` checks for
additional page images. Limit retries, stop on a changed image source and
restore the reader's position. The opt-in widget report and redacted HTML
comparison are separate from the conversation ZIP. Review output before
sharing it and use synthetic inputs for regression tests.

## Page capture

### Scope and serialization

Each adapter in `PROVIDERS` declares message, title and content selectors.
Prefer stable data attributes, then ARIA roles or custom elements, semantic
elements and finally class heuristics. `messageScope` must own one message
and its associated cards or attachments. A ChatGPT turn wrapper or a Gemini
conversation container can enclose a prompt and its answer. Selecting the
pair duplicates text and can collapse two messages into a single key.

`serializeMessageContent` clones content, marks verbatim regions, removes UI
and processes structured content before serialization. Preserve these cases.

- A prompt or image can live inside a button. Unwrap content-bearing buttons,
  retain media and remove unrelated controls and attribution. Identify
  screen-reader labels by attributes or classes. A heading ending in
  “said” can be legitimate text.
- Only the outermost unstructured pre-wrapped region signals typed text.
  Gemini applies `white-space: pre-wrap` to entire rich answers. Preserve
  headings, lists and emphasis there.
- Keep line breaks and backslashes inside code. Use longer delimiters for
  inline backtick collisions, preserve blank lines between definitions and
  handle literal pipes in table cells. Gemini's code label can sit beside the
  code node. Read the language from the label.
- Look for TeX in annotations, source attributes and MathJax v2
  `script[type^="math/tex"]` nodes before stripping UI. Gemini stores TeX in
  `data-math` on the parent of its KaTeX render. Check both ancestors and
  descendants for display mode. Remove visual duplicates only when another
  representation survives.
- Media precedes link serialization. Drop decorative favicons when a link has
  a readable label and preserve a nested image when it is the entire label.
  Prefer original blob bytes over canvas re-encoding. A gallery can display a
  selected image and its thumbnail from the same blob. Keep one copy while
  accounting for every represented image ID.

### Virtualized history

`extractConversationFull` captures messages while mounted. A single pass can
miss history above the viewport. Keep the tab visible. The sweep waits on a
separate `maxHiddenWait` budget and restores the original scroll position in
a `finally` block.

1. Find the scroll container and establish direction. With a normal scroller,
   load old history at the top before traversing down. With a reversed one,
   start at the newest message and work upward. Hold the top for
   `historyWait` (8 seconds by default) to allow another network batch.
2. Let `awaitRenderSettled` observe DOM quiet between steps. Network loads
   can start on a quiet page, so the wait for older history has its own
   timing. Watch whether the latest message grows to detect streaming.
3. Recheck visible empty shells after a delay. A key is complete only after
   `captureMessage` succeeds. Preserve repeated text by keying on message or
   turn IDs, then measured position and role, then DOM identity.
4. Sort by conversation position. Mount order can jump between the newest
   and oldest turns. `alignWithPayload` uses the stored order when it accounts
   for every captured message and fills gaps for unrepresented records.
   Recover a turn that mounted but never became readable. Mark each ID in a
   multi-image gallery as represented.
5. Surface incomplete captures in the saved output and the progress card.
   Reaching a scroll limit or encountering a selector is insufficient proof
   that every expected message was read.

## Browser UI

Both userscripts expose **Export all (.zip)**, **Markdown** and **PDF**.
`injectConversationMenuItems` requires an existing Share row, even if hidden
at desktop width. `findCloneTemplate` chooses a visible row and cloned items
lose identifying attributes. Skip sidebar menus and individual message Share
controls. Export always applies to the open chat.

When no header Share button is usable, `syncLauncher` waits for a conversation
and adds **Export** beside the header actions. It falls back to the bottom
right of the page. Reuse a launcher already mounted in the right host to
avoid mutation loops. Close a menu if its anchor disappears. The installed
console helper exposes `ChatExporter.zip()`, `ChatExporter.markdown()`,
`ChatExporter.pdf()` and `ChatExporter.showLauncher()`. The last forces a
floating launcher.
Guard against overlapping exports competing for the scroll position.

Build the UI with DOM methods, `textContent`, individual style properties and
`createElementNS` for icons. Keep it compatible with Trusted Types and strict
content policies. The fixed progress card lives directly under `body`, carries
`data-chat-exporter-ui` and ignores pointer events. The optional
`onProgress` callback must be safe to omit or fail. A missing file,
unresolved report or incomplete conversation should end with a warning.
Keep the progress card outside captured content.

## Verification

Run the commands in [Contributing](../CONTRIBUTING.md) and the
[browser matrix](COMPATIBILITY.md). Add a synthetic regression in `test/`
or `browser-tests/` for each bug. The archive tests cover attachment identity,
inline limits, PDF structure and glyph grouping. Browser tests check actual
downloads against provider fixtures. The [release audit](RELEASE_AUDIT.md)
distinguishes live checks from fixture coverage.

Use `selector-doctor.js` on a page you can inspect to check which fallback
matched, the number of mounted messages, the title source, the scroll
container and provider access. Review `window.ChatExporterReport` locally.
Keep personal conversation text, titles, URLs, tokens and live captures out of
the repository. Redact diagnostics before sharing them.

## Provider observations

These dated samples explain the synthetic fixtures in `test/fixtures/`.
Recheck the active provider before changing a selector. A single sample can
miss a late-mounted element such as Gemini's model picker.

### Live ChatGPT DOM notes (observed 2026-08-05, desktop Chrome)

The built userscript ran against a real conversation.

- The header contained `button[data-testid="share-chat-button"]` and
  `button[data-testid="conversation-options-button"]` inside
  `div[data-testid="thread-header-right-actions"]`
- The ••• menu used `div[role="menu"][data-radix-menu-content]`, with items rendered as
  `div[role="menuitem"].__menu-item` with an `svg.icon` (no `viewBox`).
  Its Share row (`data-testid="share-chat-menu-item"`) carries **`sm:hidden`** —
  `display:none` on desktop, so never require it to be *visible*
- Every user turn carries `button[data-testid="share-prompt-link-turn-action-button"]`
  ("Share prompt"), which shares only that message
- Turns are `section[data-testid="conversation-turn-N"]`. N is the ground truth
  for conversation order and can skip numbers in the virtualized DOM
- Messages have `data-message-id`. The scroll container is the first scrollable
  ancestor and keeps a constant `scrollHeight` while turns are swapped
- The observed policy excluded `'unsafe-eval'` from `script-src` and blocked
  both local requests and local frames. Test the built files with the page's
  normal security policy in place.

### Live ChatGPT DOM notes, signed in (observed 2026-09-27, desktop Chrome)

Verified on a real 180-message conversation with 24 generated images and 48
uploads. `test/fixtures/chatgpt-signed-in-2026.html` reproduces this layout.

- The scroller used `div[data-app-action-timeline-scroll][role="presentation"]`,
  `flex-direction: column-reverse`, `overflow-y: auto`. `scrollTop` is 0 at
  the newest message and negative above it. It opens with about 20,000 px of
  the newest turns. Older history loads while the view sits at the top, about
  10,000–20,000 px per batch, batches 1–6 s apart. No DOM element marks "more
  history" (`[role=status]` and the block above the first turn were checked)
- The turn hierarchy was `div[data-turn-key]` > `div[data-content-search-turn-key]` > atomic
  wrappers > units. Units are keyed `<turn uuid>:<n>:user|assistant`, or
  `fallback-turn-<n>:<n>:…` for recent turns
- The prompt used `div[data-user-message-bubble="true"]` > … > `div[dir=auto]` with
  `white-space: pre-wrap` (class `whitespace-pre-wrap`). Actions are buttons
  labelled Copy message, Share prompt, Edit message
- Uploads appeared as `div[role="button"][aria-label="User attachment"] > img` inside the
  user unit, a same-origin `blob:` URL of the stored file. The preview mounts
  after the prompt text
- The answer used a unit > `h4[data-conversation-role="assistant"]` "ChatGPT said:" +
  `div[data-chatgpt-selection-message-id]` > `div[data-markdown-text-style]`
- For a generated image, `h4[data-conversation-role]` and a bare
  `div[data-chatgpt-search-message-ids]` are siblings. The div lists the
  visible tool record(s) and holds `[data-testid="generated-image-gallery"]` >
  `button[data-testid="generated-image-preview"] > img[alt="Generated image 1"]`
  (a `blob:` URL, 1536×1024), plus a thumbnail strip — the selected image's
  thumbnail shares its blob. The empty assistant reply stored after it renders
  nothing
- The tab title matched the conversation title

### Live ChatGPT DOM notes, second generation (observed 2026-09-25, logged out, desktop Chrome)

A logged-out chat had no stored copy. Coverage on signed-in accounts was
unverified. `test/fixtures/chatgpt-transcript-2026.html` reproduces this layout.

- `ol[aria-label="Conversation"][data-conversation-transcript]` >
  `li[data-message-role="user"|"assistant"][id="<message uuid>"]`. Assistant
  items also carry `data-message-complete` once finished
- Every `li` opens with `h4[data-message-attribution]` ("You said:"),
  visually hidden by atomic CSS, without an `sr-only` class
- The prompts used `button[data-user-message-bubble] > p[data-user-message-copy]`, the
  `p` computing `white-space: pre-wrap`. The answer body
  (`div[data-assistant-markdown]`) is `white-space: normal`
- Code appeared as `pre > code.language-<lang>[data-assistant-syntax-highlighted]` with a
  span per line and `\n` text nodes between them, plus
  `span[data-message-content-controls]` holding the copy button
- Math appeared as `span[data-assistant-math-rendered="inline"|"display"] > span.katex >
  math` with an `application/x-tex` annotation. Display math has
  `display="block"` on the `math`
- Sources used `button[data-assistant-sources-payload]` with a JSON array of
  `{attribution, title, url}`. `data-content-reference-type` is
  `grouped_webpages` on the enclosing span, `url` for inline links, and
  `sources_footnote` for the trailing "Sources" control
- The only `data-testid`s are app shells. The scroll container is
  `div[data-swipable-detail-body]` (`overflow-y: auto`)
- The logged-out tab title is the site tagline "ChatGPT: Chat, Work, Create &
  Code with AI"
- `document.hidden` is true whenever the window is not visible (for example a
  background automation window), so the sweep waits for it by design

### Live Gemini DOM notes (observed 2026-08-17, desktop Chrome)

The following observations came from a signed-in conversation.

- Messages are `user-query` / `model-response` custom elements, the first
  entry of the cascade. Every other entry
  (`[data-test-id="conversation-turn"]`, `[data-message-author-role]`,
  `[role="listitem"]`, …) had zero matches in this sample.
- Content roots `message-content`, `.query-text`, `.response-container` all
  match, one per turn
- `div.conversation-container` wraps **a question and its answer together** and
  cannot be used as the turn scope
- The scroll container is `infinite-scroller.chat-history`
  (`overflow-y: scroll`), found at depth 2 from a message
- There were no per-message timestamps in the DOM. Gemini has no stored-record
  adapter here. ChatGPT can obtain timestamps from its conversation record.
- All `img` elements sit outside the message elements (avatars, product
  chrome), so media serialization does not pick them up
- The tab title is `"<conversation name> - Google Gemini"` and is the only
  reliable source for it
- The model picker (e.g. "Flash-Lite") carries a class matching
  `[class*="conversation-title"]` and **mounts after first paint** — the title comes from the tab
- The only `h1` is `h1.cdk-visually-hidden` reading "Conversation with Gemini"
- In a temporary chat on 2026-09-25 (tab title "Google Gemini"), the answer's `div.markdown.markdown-main-panel` computes `white-space:
  pre-wrap`, inherited by every descendant. Paragraphs are `p > span` with
  `<b>` as a sibling of the spans. Code is `code-block` >
  `.code-block-decoration` ("Python") + `pre > code[data-test-id="code-content"]`
  with no `language` attribute. Prompts are `.query-text > p.query-text-line`
