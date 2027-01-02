# Whiteboard

Infinite whiteboard for drawing and pointing during meetings, in English and Slovak: **https://radovargic.github.io/whiteboard/** ([slovensky](https://radovargic.github.io/whiteboard/?lang=sk))

Static page (HTML + CSS + JS), no libraries, no build step. Drawings stay in your browser, unless you turn on the optional Google Drive sync.

- pen, line, arrow, rectangle, ellipse, stroke eraser and a laser pointer with a fading trail
- every stroke can be selected, moved, duplicated, recolored, resized in width and deleted; full undo
- line width 1–40 px, any color
- endless board with zoom from 1 % to 6400 %
- several drawings, each can be saved to a `.whiteboard` file and opened again
- optional sync and sharing through your own Google Drive
- export to SVG (every stroke is a separate vector object), PNG or clipboard (the whole drawing or just the selection)

Lines pass exactly through the recorded pointer positions and are rendered on whole device pixels, so a finished stroke looks the same as while drawing it and does not blur when moved.

## Google Drive sync (optional)

Off by default; until you connect an account, the app neither loads anything from Google nor sends anything there. When on, drawings are stored as files in the `Whiteboard` folder of your own Google Drive and shared with Drive's own permissions. The app asks only for the `drive.file` scope, so it sees just the files it created or that you picked. If a drawing was changed on two devices, the second version is kept as a copy.

The OAuth client IDs are in `config.js` (web) and `macos/app.conf` (macOS, client type iOS). They are public; a client secret must never be added. While they are empty, sync is not offered.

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
- `store.js` – drawings in IndexedDB and the `.whiteboard` file format; `docs.js` – list of drawings; `drive.js` – Google sign-in, sync and sharing; `start.js` – startup
- `tests/mock_google.js` – local server with a stand-in for Google Drive: `node tests/mock_google.js`, then http://localhost:8123/
- `i18n.js` – texts
- `index.html`, `style.css` – page and layout; the phone layout condition is in `PHONE` in `app.js` and in the last `@media` of `style.css`
- `manifest.webmanifest`, `sw.js`, `icons/` – installation and offline mode

For a release, raise `?v=` in `index.html`, `APP_VERSION`/`APP_DATE` in `app.js`, and `VERSION` with `?v=` in `ASSETS` in `sw.js`.
