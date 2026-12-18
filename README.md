# Dark PDF Reader

A minimal Obsidian plugin that makes PDFs comfortable to read in the dark.

Obsidian's built-in PDF view already inverts text pages in dark mode, but it does not invert scanned pages. Dark PDF Reader detects pages that are essentially images and applies a dark filter to those pages only, so scanned books no longer flash white while text PDFs keep their normal rendering.

## Features

- Dark theme for text PDFs through Obsidian's built-in PDF dark mode.
- Automatic detection of scanned pages.
- Per-page classification cache, so reopening a document is instant.
- Preloads and classifies pages around the current page.
- Per-page manual override when automatic detection gets a page wrong.
- Configurable brightness threshold.
- No network access, telemetry, or external services.

## Installation

### Community plugins

1. Open **Settings → Community plugins → Browse**.
2. Search for **Dark PDF Reader**.
3. Install and enable the plugin.

### BRAT (beta)

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin.
2. Add `gurx0/dark-pdf-reader` as a beta plugin.
3. Enable **Dark PDF Reader**.

### Manual

Copy `main.js`, `manifest.json`, and `styles.css` into:

```text
<vault>/.obsidian/plugins/dark-pdf-reader/
```

Then enable the plugin in **Settings → Community plugins**.

## Usage

Open any PDF in Obsidian while the dark theme is active. Text pages use Obsidian's normal PDF darkening. Pages that look like scans get an additional dark filter.

The plugin adds these commands:

- **Toggle PDF dark mode** — turn the plugin's dark mode on or off.
- **Reset page classification** — clear the automatic page cache.
- **Toggle current page classification** — manually mark the current page as a scan or a text page.

Settings include an enable toggle, a brightness threshold, and a reset button.

## How it works

The plugin uses Obsidian's internal PDF.js viewer. For each page it checks the PDF operator list for text and image operations. Pages without text but with images are treated as scans. When classification is ambiguous, it renders a tiny off-screen sample and measures average brightness.

Only pages classified as scans receive `filter: invert(1) hue-rotate(180deg)`. Text pages are left to Obsidian's built-in dark mode, which avoids double inversion.

Results are cached per document, file modification time, file size, and page number in the plugin's `data.json`.

## Limitations

- Desktop only. The plugin relies on Obsidian's desktop PDF.js viewer.
- Mixed pages that contain both text and a large image are classified by overall brightness: dark pages stay as text, bright scan-like pages become scans. Use the manual page command if an OCR page is classified incorrectly.
- Automatic detection is heuristic. The brightness threshold and manual override exist for edge cases.
- Obsidian does not expose a public PDF.js API. The plugin accesses viewer internals defensively, but a future Obsidian update may require adjustments.

## Privacy

The plugin works entirely offline. It does not send documents, page images, filenames, or usage data anywhere.

## Development

The source of truth lives in the `pdf-reader` repository under `obsidian/dark-pdf-reader/`. This repository mirrors it in `src/plugin.js`. Run `npm run build` to regenerate the root `main.js` that Obsidian loads. The source file is deliberately not named `main.js`, so clean-build verification tools that remove generated `main.js` files do not delete the source.

For a release, update `manifest.json` and `package.json`, add the new version to `versions.json` when `minAppVersion` changes, commit, and push a tag equal to the manifest version. The release workflow rebuilds `main.js`, checks that it matches the committed file, attests the release assets, and creates the GitHub release.

```bash
npm ci --ignore-scripts
npm run build
```

## License

MIT
