### Your stock library, finally under control.

Every designer, developer and marketer has the same folder: thousands of downloaded stock photos, half of them duplicates, none of them findable when a deadline hits. Stockroom turns that mess into a fast, visual catalogue you actually enjoy using.


Import your images and videos, tag, rate and favourite them, drop them into nested collections (the same asset can live in as many collections as you like), and find anything in seconds — by keyword, colour palette, file type, date, size, rating or usage. Smart folders with editable AND/OR rules fill themselves, so "hero images, blue, unused, 5-star" is always one click away.


Built for people who ship client work: track where each asset was used, keep its source URL and notes attached, spot exact duplicates by file hash before you license the same photo twice, and organise physically only when you choose to — with a reviewed move preview, never a surprise.


Your library stays on your computer. No account, no cloud lock-in, no subscription. Optional AI image descriptions are off by default and only ever run with your explicit per-image consent.




### FEATURES

• Search + filters: tags, usage, file type, date, size and colour palette

• Nested virtual collections with multi-folder membership

• Smart folders with nested AND/OR rules you can edit anytime

• Favourites with one click or the F key, plus tags, star ratings, notes, source URLs and editable usage history per asset

• Automatic colour palette extraction from every image

• Exact duplicate detection by SHA-256 file hash

• Import JPEG, PNG, WebP and GIF images plus MP4, MOV, M4V, WebM, MKV and AVI videos — poster thumbnails, duration badges and in-app playback (H.264/WebM play natively; MKV/AVI playback depends on the codec inside)

• Folder structure preserved on import (up to 20,000 files per job, cancellable, with progress)

• Reversible trash by default; permanent deletion only with confirmation

• Optional, consent-based AI image descriptions (bring your own provider)

• Private by design: catalogue and thumbnails live in your library folder, works offline




### LICENCE

US$15, one-time. Your unique serial is emailed after checkout and activates Stockroom on one computer. Need it on a second machine? Grab a second licence. Moving computers? Deactivate in Settings and reactivate on the new one.




### REQUIREMENTS

macOS, Apple Silicon or Intel (universal app). First launch: right-click Stockroom and choose Open (or Privacy & Security → Open Anyway) — the app is not yet notarised with Apple. Then enter your serial and get your stock library sorted today.




### LIMITATIONS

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
(e.g. HEVC or DivX files may not play). 

