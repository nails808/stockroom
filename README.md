# Stockroom

Stockroom is an Electron, React and TypeScript catalogue for visual assets.
Original images, videos and the SQLite catalogue live in the library folder selected by
the user. The app works without an account or network service; optional AI image
descriptions require an explicitly configured provider and per-image consent.

## Run, build and test

Requirements: Node.js 20 or later and npm.

```sh
npm install
npm run dev
npx tsc --noEmit
npm test
npm run build
npm start
```

## Library and safety

Choose a library folder from the opening screen. The catalogue and generated
thumbnails are stored in its hidden `.stocky` subfolder. The SQLite schema is
versioned and older catalogues are migrated before use; unsupported newer
schemas are refused. Imports copy JPEG, PNG, WebP and GIF images and MP4, MOV, M4V, WebM, MKV
and AVI videos into the catalogue and preserve directory structure. Import traversal is streamed,
limited to 20,000 visited entries per job, cancellable, and reports progress.
Name collisions are given a numbered suffix.

Folder collections are virtual and can contain the same asset in multiple
folders. Physical organisation is opt-in: select assets, choose a destination,
review the source/destination and collisions, then confirm the move.

Moving assets to trash is reversible by default. Permanent delete-on-trash is
an optional setting with a separate confirmation each time. Purge from the
trash also requires confirmation. Back up the library folder.

Optional AI settings accept HTTPS endpoints; plain HTTP is allowed only for
loopback development endpoints. The API secret is selected via a file dialog
and encrypted by Electron `safeStorage`; AI remains disabled unless enabled.
No image is sent without an explicit confirmation for that individual image
(descriptions and tag suggestions alike).

## Features

- Native macOS-styled asset browser (SF system font, vibrancy sidebar, system accent colour) with stable cursor pagination and
  windowed rendering, search, tags, usage, file type (images/videos), date,
  size and palette filters.
- Favourites: heart toggle on cards and in the detail panel, a Favourites
  sidebar view, the `F` keyboard shortcut on the selected asset, and a
  favourite rule for smart folders.
- Video support: import MP4/MOV/M4V/WebM/MKV/AVI, poster frames and
  duration/resolution captured in-app, playback with controls and seeking in
  the detail panel. Videos work with tags, ratings, favourites, folders,
  smart folders, usage history and duplicate detection like images.
- Nested virtual folders, multi-folder membership and nested AND/OR smart
  folders with editable rules.
- Image dimensions, file size, extracted colour palettes, ratings, notes,
  source URLs and editable usage history.
- Exact duplicates by SHA-256 file hash.
- Reversible trash, confirmed permanent deletion, and reviewed physical moves.
- Optional OpenAI-compatible image descriptions with explicit disclosure and
  per-image consent.
- Main-process-owned SQLite and filesystem operations, a context-isolated
  preload bridge, and a restricted `stocky://` image protocol.
- Stock-licence tracking (schema v5, current schema v6): per-asset provider/source, licence type
  (free/premium/editorial/extended/other), expiry date, proof/reference note
  and proof file path, edited in the detail panel. Filter by licence type or
  expiry (expired, or expiring within N days), use licence rules in smart
  folders, and see expired/expiring counts in the sidebar and a warning
  banner. Cards badge expired, expiring-within-30-days and editorial assets.
- Usage warnings: usage entries carry a commercial-use flag. Recording
  commercial use of an editorial-only (or licence-expired) asset warns —
  it never blocks recording. "Most used" sorts by usage count; cards show
  how many times an asset has been used.
- Bulk operations: Cmd/Ctrl-click toggles assets, Shift-click selects a
  range, "Select loaded" selects everything currently loaded, and the bulk
  bar adds/removes tags, rates, favourites/unfavourites, adds to a
  collection, or moves the selection to trash.
- Settings (Stockroom menu > Settings…, Cmd+,, or the in-app Settings
  button) is split into Directory, Theme, AI, Browser, Watch, Backup and
  Licence tabs. Directory (first tab) sets where assets and the catalogue
  live; on first load, if no directory has been chosen yet, Stockroom asks
  you to choose one (dismissible, and nothing is created until you pick).
  Changing directory never moves or deletes files from the old one.
- Watch folders (Settings > Watch): folders are watched and new supported
  image/video files are auto-imported through the normal import pipeline.
  Files whose SHA-256 hash is already catalogued are skipped, as are files
  inside the library itself. Adding/enabling a folder also scans what is
  already in it. Missing folders are shown as missing and retried
  automatically; they never crash the app.
- Colour search tolerance: the palette-colour filter has a tolerance slider
  using CIE76 distance in CIELAB space (0 = exact palette colour only,
  ~25 = same colour family, 40+ = very loose).
- Library backup (Settings): one-click export of catalogue metadata to
  JSON or CSV (tags, ratings, favourites, licences, usage, folders, AI
  descriptions — not the image/video files). JSON import merges an export
  back in by SHA-256 hash, then relative path; it is additive only and
  never deletes anything. "Preview import" is a dry run that reports
  matches without writing.
- Browser extension ("Save to Stockroom", `extension/`, shipped inside the
  app bundle at `Stockroom.app/Contents/Resources/extension`): right-click
  an image in Chrome, Edge or Firefox → "Save image to Stockroom", or click
  the toolbar button to save the largest image on the page. The image is
  imported with the page URL as source URL and the page title in notes.
  The app listens on 127.0.0.1:47821 only, only while enabled in
  Settings > Browser (default off), and every request needs the
  per-install token shown there (paste it into the extension's options
  page). No external servers. Install: Settings > Browser has an
  "Open extension folder" button and step-by-step instructions — load
  unpacked in Chrome (`chrome://extensions`) or Edge
  (`edge://extensions`) with Developer mode on; in Firefox use
  `about:debugging#/runtime/this-firefox` → Load Temporary Add-on →
  `manifest.json` in that folder (temporary until Firefox closes; a signed
  AMO version is coming). See also `extension/README.md`; store publishing
  is a later step.
- AI auto-tagging: "Suggest tags with AI" in the detail panel asks your
  configured provider for tags for that one image (same explicit per-image
  consent as descriptions; AI is off by default). Suggestions are shown as
  chips you tap to add, or Apply all; a Settings option auto-applies them
  instead (default is confirm-first). AI descriptions are now saved on the
  asset (schema v6) instead of being shown once and discarded.
- Description search ("Describe it" toggle next to search): type what the
  image shows — "red car at sunset" — and results are ranked locally by
  TF-IDF over AI descriptions, notes, tags, names and source URLs. Honest
  limits: this is not embeddings/neural search, so it matches words that
  appear in that text (with light stemming); it cannot match synonyms that
  were never written down, and assets with no description/notes/tags only
  match on filename. Plain search also covers AI descriptions and tags now.
- Optimised exports: select assets (or use Export in the detail panel) and
  export to a folder as JPEG/PNG/WebP with a max dimension and quality
  (sharp; never enlarges, EXIF orientation applied). Alt text (AI
  description, else notes) can go in a .txt sidecar and/or become the
  filename. Videos are copied as the original file (no ffmpeg bundled, so
  no transcoding or poster export). Progress is shown per file, failures
  are reported per file, and existing files are never overwritten —
  collisions get a numbered suffix.
- Keyboard-first: arrow keys move through the grid (row-aware), Home/End
  jump to first/last loaded, Enter opens detail, Space toggles detail,
  F favourites, T jumps to the tag box, 0–5 rates, Cmd/Ctrl+A selects all
  loaded, Esc closes detail/clears selection, ? shows the shortcut list.
  Shortcuts are ignored while typing in inputs.

### Limitations (honest list)

- Palette colours are extracted lazily when an asset's detail panel is
  opened, so colour search only matches assets whose palette has been
  extracted at least once.
- "Most/least used" sorting shows the first page (100 assets) without
  cursor pagination; the licence-expiry banner counts use the local date.
- Watch-folder scans hash every supported file in the folder to dedupe, so
  re-enabling a huge folder takes a while. Files arriving while the app is
  unlicensed or closed are picked up by the scan on next launch/activation.
- Catalogue import cannot recreate assets whose files are not in the
  library — those are reported as unmatched. Smart folders are exported for
  reference but not recreated on import; folder memberships are.
- Bulk "Select loaded" covers loaded assets only, not every asset matching
  the current filter beyond the loaded pages.
- Description search ranks at most the 5,000 newest assets matching the
  other filters, returns the top page without cursor pagination, and is
  only as good as the text on each asset (see the feature note above).
- AI tag suggestions/descriptions are per-image with explicit consent by
  design, so there is no silent auto-tagging on import; the auto-apply
  setting only skips the confirm step after you consent to a suggestion
  request. Videos get neither (poster-frame AI is not offered).
- Export: animated GIFs export as their first frame in the chosen format;
  PNG ignores the quality setting (lossless); videos export as originals.
- The extension bridge needs the app running with a library open and a
  valid licence; saves are refused otherwise. Images over 25 MB and
  non-JPEG/PNG/WebP/GIF content are rejected. When the extension cannot
  fetch an image itself, the app downloads the URL with SSRF guards, so
  images hosted on private/local addresses are refused by design.

Supported files are images (JPEG, PNG, WebP, GIF) and videos (MP4, MOV, M4V,
WebM, MKV, AVI). Video playback uses Chromium's built-in codecs: H.264
MP4/MOV and VP8/VP9 WebM play natively; MKV/AVI containers import and
catalogue fine, but playback/poster capture depends on the codecs inside
(e.g. HEVC or DivX files may not play). Poster frames and video metadata are
captured with an HTML5 video element — no ffmpeg is bundled, which keeps the
download smaller at the cost of the codec limits above. The macOS package is
a universal build (Apple Silicon + Intel); other package targets are not
configured in this project.

## Paid licensing ($15, one serial per computer)

Stockroom is a paid app. On launch, if no valid serial is linked to this
computer, the app shows an activation screen: enter a serial, or buy one
via the "Buy Stockroom — $15" button, which opens the Gumroad product page
(https://nails808.gumroad.com/l/qlvxo).

How it works:

- Gumroad generates a unique license key (serial) per sale and emails it to
  the buyer automatically. Serials are never minted by the app, so they
  cannot be guessed or keygenned, and the same serial is never sent to two
  buyers.
- The app asks the Cloudflare Worker in `worker/` to activate/validate the
  serial. The worker verifies it against Gumroad
  (`POST https://api.gumroad.com/v2/licenses/verify`, product ID
  `eDzV7I4DbeO5UotbUoi8_Q==`) and binds it to one machine ID in Workers KV
  (only the serial's SHA-256 hash is stored). The same serial on a second
  computer is rejected; using Stockroom on multiple computers requires
  multiple serials. Settings > Licence shows the active licence (masked serial, activation
  and last-validated dates, offline grace) and "Deactivate from this
  computer" releases a serial so it can move machines.
- The stored serial is encrypted with Electron `safeStorage`. The app
  revalidates on launch and every 6 hours, and keeps working offline for
  7 days after the last successful validation.
- A debug/test serial works on any machine, unlimited times. It exists only
  as the worker's `TEST_SERIAL` secret (and, in unpackaged dev builds only,
  the `STOCKROOM_DEV_SERIAL` environment variable). It is never shipped in
  the app.

### Live configuration

The Gumroad product is published (https://nails808.gumroad.com/l/Stockroom,
$15, license-key generation enabled) and the worker is deployed at
https://stockroom-licence.bittermusic.workers.dev (KV namespace and
`TEST_SERIAL` secret configured). `LICENCE_WORKER_URL` and
`GUMROAD_PRODUCT_URL` in `src/main/licence.ts` point at these.

## Release build (macOS, universal)

`npm run dist:mac` builds a universal (Apple Silicon + Intel) app and DMG
into `release/`. Native deps ship for both architectures: better-sqlite3 via
its bundled darwin prebuilds, sharp via `@img/sharp-darwin-arm64` plus the
`@img/sharp-darwin-x64` / `@img/sharp-libvips-darwin-x64` optional
dependencies (install them with `npm install --cpu=x64 --os=darwin` if npm
skips them on an Apple Silicon machine).

The build is not Developer-ID signed or notarised (`identity: null`).
`build/afterSign.cjs` ad-hoc signs the app during packaging — without that,
Apple Silicon Macs report the app as damaged. Verify a build with:

```sh
codesign --verify --deep --strict release/mac-universal/Stockroom.app
lipo -info release/mac-universal/Stockroom.app/Contents/MacOS/Stockroom
hdiutil verify release/Stockroom-1.1.0-universal.dmg
```

Ad-hoc signing lets it run, but Gatekeeper will still warn buyers on first
open (right-click > Open, or System Settings > Privacy & Security > Open
Anyway) until the app is Developer-ID signed and notarised.
