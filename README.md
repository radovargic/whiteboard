# Whiteboard

Infinite whiteboard for drawing and pointing during meetings, in English and Slovak: **https://radovargic.github.io/whiteboard/** ([slovensky](https://radovargic.github.io/whiteboard/?lang=sk))

Static page (HTML + CSS + JS), no libraries, no build step. The drawing stays in your browser.

- pen, line, arrow, rectangle, ellipse, stroke eraser and a laser pointer with a fading trail
- every stroke can be selected, moved, duplicated, recolored, resized in width and deleted; full undo
- line width 1–40 px, any color
- endless board with zoom from 1 % to 6400 %
- export to SVG (every stroke is a separate vector object), PNG or clipboard (the whole drawing or just the selection)

Lines pass exactly through the recorded pointer positions and are rendered on whole device pixels, so a finished stroke looks the same as while drawing it and does not blur when moved.

## Install on a phone or computer (PWA)

- **iPhone, iPad:** open the page in Safari → **Share** → **Add to Home Screen**.
- **Android:** open it in Chrome, tap **⋯** → **Install app**.
- **Computer:** in Chrome or Edge use the install button in the top bar.

It works offline after the first visit. An update is downloaded in the background and used on the next start; the version is shown in **?** (Controls).

## macOS app

The same whiteboard in a native window (Swift + WKWebView), offline, for macOS 12 or newer (Apple Silicon and Intel). Get the DMG from [Releases](../../releases/latest); first-launch steps are in its `README.txt`.

The drawing is kept separately from the browser version. Build: `macos/build_dmg.sh` (settings in `macos/app.conf`, needs the Xcode Command Line Tools).

## Files

- `app.js` – drawing, selection, history, export
- `i18n.js` – texts
- `index.html`, `style.css` – page and layout; the phone layout condition is in `PHONE` in `app.js` and in the last `@media` of `style.css`
- `manifest.webmanifest`, `sw.js`, `icons/` – installation and offline mode

For a release, raise `?v=` in `index.html`, `APP_VERSION`/`APP_DATE` in `app.js`, and `VERSION` with `?v=` in `ASSETS` in `sw.js`.
