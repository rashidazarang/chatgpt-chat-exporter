# Browser compatibility

The browser matrix runs with pinned Playwright 1.66.1 on Linux CI. It uses synthetic conversations and intercepts network requests, so it needs no provider credentials and publishes no private chat data. See the release pull request for the current results.

| Distribution or behavior | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| ChatGPT ZIP, Markdown, HTML and PDF-ready console bundles | CI | CI | CI |
| ChatGPT's 2026 transcript layout (`li[data-message-role]`): every format, plus the userscript launcher under strict CSP | CI | CI | CI |
| Signed-in ChatGPT's `flex-direction: column-reverse` transcript, virtualized: swept from the newest turn up, in order | CI | CI | CI |
| Gemini Markdown console bundle | CI | CI | CI |
| Five full self-contained bookmarklet URLs | CI | CI | CI |
| Widget diagnostics and separate redacted HTML download under a strict content security policy | CI | CI | CI |
| Both ChatGPT userscripts: ZIP/Markdown/PDF menu downloads without Share | CI | CI | CI |
| Rich ChatGPT/Gemini extraction in all engine formats; rendered HTML images/tables | CI | CI | CI |
| Export all (.zip) with text alone or 1,243 turns, real PDF, JSON, uploads, generated files and missing-file reporting | CI | CI | CI |
| Markdown ZIP downloads: readable local image links, exact raster bytes, valid ZIP CRCs; text-only `.md` fallback | CI | CI | CI |
| 1,243-message payload: every turn, order, timestamp, no DOM sweep | CI | CI | CI |
| App-backed research recovery in Markdown/HTML/PDF-ready output | CI | CI | CI |
| Strict script CSP; UI icons without any parser/HTML sink | CI | CI | CI |
| Enforced Trusted Types assertion | CI | Not asserted | Not asserted |

## Run the checks

```sh
npm ci
npx playwright install --with-deps
npm test
npm run test:browser
# One engine:
npm run test:browser -- --project=firefox
```

CI retains HTML reports and failure traces for 14 days. Retries are disabled so a flaky failure cannot silently become a green check. Unit tests remain separate from browser tests.

## Scope and remaining live checks

- These checks execute real browser engines and verify real downloaded files, but provider pages/API responses are fixtures. A provider can change its private API or rendered markup independently of a browser update.
- Chromium is engine coverage relevant to Chrome/Edge; WebKit is engine coverage relevant to Safari. This is not a certification of every branded release, operating system, mobile browser, or userscript manager.
- The userscript source executes under a strict policy in CI. Installing/updating through Tampermonkey, Violentmonkey, or Greasemonkey remains a separate manager check. The standalone PDF action produces print-ready HTML. The ZIP contains a native PDF.
- Bookmarklet tests execute the complete JavaScript URL from a link; they do not save a bookmark. Each bookmarklet is over 100,000 characters. Chromium stores bookmark URLs up to 2 MB, but Firefox's Places validator rejects anything over 65,536 characters (`DB_URL_LENGTH_MAX` in `PlacesUtils.sys.mjs`), so Firefox users need the userscript or the console. No remote-code loader or policy bypass is introduced.
- Temporary-chat image previews, ongoing/completed Deep Research tasks, enterprise workspaces, Gemini virtualization, and the original long-chat report remain live-provider release checks. Do not infer those results from fixture success.

## Live checks, 2026-09-27 (desktop Chrome, signed in)

Run on the audited conversation with 164–181 messages, 24–30 generated images
and 48 uploads, with the local build injected into a second tab.
`test/fixtures/chatgpt-signed-in-2026.html` mirrors the page.

- **Markdown** (read from the stored conversation): complete, 164 messages at
  the time, all 72 images embedded, fences balanced. v1.2.2 had exported four
  file reads as ChatGPT replies and left 3 images as placeholders.
- **HTML** (read from the page): v1.2.2 found no messages on the signed-in
  layout. With the layout recognised but the scroll unchanged, 15 of 166
  messages were read from the page. v1.2.3 read 171 of 180 from the page,
  climbing from the newest turn through about 20 batches of older history.
  71 of 75 images were embedded as the page's own copies of the files; the
  other 4 were over the 50 MB cap. It took 129 s, 66 s of it scrolling. The
  reader's scroll position was restored.
- `document.hidden` is true whenever the window is covered, including by the
  window used to answer prompts; the export waits, then resumes.

## Live checks, 2026-09-25 (desktop Chrome)

- **ChatGPT, logged out** — which, like a temporary chat, has no stored copy to read: ChatGPT served its second transcript layout. The v1.2.0 draft exported **0 messages** from it. The fixed build, installed as the Markdown userscript, showed its **Export** launcher and downloaded all 6 turns: the one-word prompt "Hi", a formatted answer (heading, lists, `python` code, table, inline and display math, quote, link) and a web-search answer with inline source links and a References list. `test/fixtures/chatgpt-transcript-2026.html` mirrors that page.
- **Gemini temporary chat** (signed in): the draft flattened every answer — Gemini styles it `white-space: pre-wrap` — and labelled a code fence with the first line of its code. The fixed engine exported the heading, list, bold text, `python` fence and table, with a short "Hi" prompt intact.
- Not covered: a signed-in ChatGPT account (its stored conversations, #41's long chat, temporary-chat image uploads for #40, Deep Research, generated images) and native Safari. The automation browser was not signed in to ChatGPT, and no account was signed in for this check.

The September 19 live-browser attempt was interrupted by an unavailable Chrome automation connection; native Safari inspection also timed out.

## Signed-in Chrome check, 2026-12-29

In a temporary tab, the built Markdown userscript added **Export all (.zip)** to ChatGPT’s native conversation menu. The resulting archive passed ZIP integrity checks. The Markdown and JSON contained the same turns. The PDF opened with embedded images, and the attached PDFs, video and nested ZIPs were readable. An independently downloaded original matched the archived ZIP byte for byte. This exercised the script in Chrome, without installing or testing updates through a userscript manager.
