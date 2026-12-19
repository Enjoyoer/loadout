---
name: liteparse
description: "OCR scanned or image-only PDFs; get PDF page screenshots, bounding boxes or coordinates. Text PDFs: pdftotext -layout. Office files and PDF authoring use separate skills."
---

# LiteParse

## Rule

Use `pdftotext -layout` first for text PDFs. Use `lit` only when a PDF is scanned or image-only and needs OCR, and then use `lit parse --format text`, not markdown: markdown splits labels from values and table rows.

`lit screenshot` and `lit parse --format json` (bounding boxes, page coordinates) stay fine for any PDF when you need rendered pages or positions.

Route DOCX to `documents:documents`, XLSX/CSV to `spreadsheets:Spreadsheets`, PPTX to `presentations:Presentations`, and PDF authoring/editing or fillable forms to `pdf:pdf`. Use Browser or a structured HTML parser for web and HTML content.

## Commands

Use `pdftotext -layout` for text PDFs; for scans use `lit parse --format text`, or `lit screenshot` / `lit parse --format json` for pages and coordinates. See `lit --help` for page ranges, OCR language and output options.

## Fallbacks

- If `lit` is missing, install with `uv tool install liteparse`.
- Do not use LiteParse as a generic Office converter; invoke the matching bundled artifact skill.
- If visual layout matters, generate screenshots and inspect rendered pages before trusting text order.
