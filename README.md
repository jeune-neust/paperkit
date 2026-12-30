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
- Home screen of documents saved in this browser: open, rename, search, delete one or all
- Fill real PDF form fields; detects lines, boxes and checkboxes on flat forms
- Edit existing text line by line (old text is removed from the file), add text
- Align text, or center it in a box, circle or table cell
- Fonts: Liberation Sans, Liberation Serif, Liberation Mono, Carlito, Caladea
- Signatures, images, highlight, draw, shapes, check and cross marks
- Redaction (deletes content underneath) and whiteout (covers only)
- Pages: reorder, rotate, delete, add blank, merge PDFs and images, save one page
- Password-protected PDFs can be opened (the saved copy has no password)
- Undo/redo, light and dark themes

## Limits
- Edited lines use one of the fonts above, not the original font
- One line at a time: no paragraph reflow; a line with mixed styles becomes one style
- Scanned pages have no editable text or detected blanks (no OCR)
- Blank detection on flat forms is a best guess and can miss or over-mark areas
- Form fields in PDFs you add to an open document are flattened (no longer fillable)
- Editing breaks any existing certificate signature
- Redaction does not clear document metadata or bookmarks
- Saved documents, unredacted originals included, stay in this browser until you delete them

## Updating
After changing any file, bump VERSION in sw.js.

## Code
index.html, style.css, app.js (editor), ui.js (menus and dialogs), library.js (saved documents),
engine.js (PDF work), sw.js (offline).

## Licenses
- MuPDF.js: AGPL-3.0. If you distribute or host this for others, you must make your source
  available under the AGPL, or buy a commercial license from Artifex.
- pdf-lib and fontkit: MIT. Liberation, Carlito, Caladea and Instrument Sans fonts: open font licenses (OFL; Caladea Apache 2.0). Lucide icons: ISC.
