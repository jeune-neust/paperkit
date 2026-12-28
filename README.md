# PaperKit PDF Editor

A PDF editor that runs in the browser, installs as an app and works offline.
Files are processed on the device and are not uploaded. No build step.

## Run it
    python -m http.server 8000      # run inside this folder, then open http://localhost:8000
Opening index.html directly from disk will not work.

## Put it online (needed to install on a phone)
Upload this folder to any HTTPS static host (Netlify, Cloudflare Pages, GitHub Pages).
Then use "Install" (Chrome/Edge) or Share > Add to Home Screen (iPhone/iPad).

## Features
- Edit existing text line by line (the old text is removed from the file), add text boxes
- Signatures (draw, type or photo), images, highlight, pen, box, circle, check and cross
- Redaction that deletes the content underneath, and whiteout that only covers it
- Pages: reorder, rotate, delete, add blank, merge PDFs and images, save one page
- Password-protected PDFs can be opened (the saved copy has no password)
- Undo/redo, autosave and resume

## Limits
- Edited lines use Arial, Times or Courier look-alikes, not the original font
- One line at a time: no paragraph reflow; a line with mixed styles becomes one style
- Scanned pages have no editable text (no OCR); vertical or angled text is not editable
- Form fields are not filled in; type over them instead
- Editing breaks any existing certificate signature
- Redaction does not clear document metadata or bookmarks
- Autosave keeps the last document, unredacted original included, in this browser's storage

## Updating
After changing any file, bump VERSION in sw.js.

## Code
index.html, style.css, app.js (interface), engine.js (PDF work), sw.js (offline).

## Licenses
- MuPDF.js: AGPL-3.0. If you distribute or host this for others, you must make your source
  available under the AGPL, or buy a commercial license from Artifex.
- pdf-lib and fontkit: MIT. Liberation and Instrument Sans fonts: SIL Open Font License. Lucide icons: ISC.
