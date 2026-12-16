# Save to Stockroom (browser extension)

Companion MV3 extension for the Stockroom desktop app. Right-click any image
→ **Save image to Stockroom**, or click the toolbar button to save the
largest image on the current page. The image is imported into your library
with the page URL as its source URL and the page title in its notes.

There are no external servers. The extension talks only to the Stockroom app
on your own computer at `http://127.0.0.1:47821`, protected by a per-install
token, and only while the bridge is enabled in Stockroom Settings (off by
default).

## Install (load unpacked)

1. In Stockroom: **Settings → Browser extension** → tick
   *Enable extension bridge*, then *Save settings*. Copy the bridge token
   shown there, and click **Open extension folder** to reveal this folder
   (it ships inside Stockroom.app, in `Contents/Resources/extension`).
2. Chrome: open `chrome://extensions`, turn on **Developer mode**
   (top right), click **Load unpacked**, and choose this folder.
   Edge: same via `edge://extensions` (Developer mode in the left sidebar).
   Firefox: open `about:debugging#/runtime/this-firefox`, click
   **Load Temporary Add-on…**, and choose `manifest.json` in this folder
   (temporary — removed when Firefox closes; a signed AMO version is
   coming).
3. Right-click the extension's toolbar icon → **Options**, paste the token,
   click **Save token**, then **Test connection**. Optionally click
   **Allow access to websites** so the extension can fetch image bytes
   directly (logged-in/CDN images); without it, the image address is sent
   to Stockroom and the app downloads it instead.
4. Right-click an image on any page → **Save image to Stockroom**, or use
   the toolbar button. A notification confirms the save.

Notes:

- The extension fetches the image itself first (so logged-in/session images
  work) and sends the bytes to the app; if that fails it sends the image URL
  and the app downloads it with SSRF guards (private/local addresses are
  refused).
- Only JPEG, PNG, WebP and GIF images up to 25 MB are accepted; the app
  verifies the actual file contents, not the extension. Saving an image
  that's already in the library reports that instead of duplicating it.
- If you regenerate the token in Stockroom Settings, paste the new one into
  the extension options.
- Website access is an optional permission requested in Options, not at
  install time; the only install-time host permission is the loopback bridge
  address. Revoke website access anytime in `chrome://extensions`.
