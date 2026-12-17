/**
 * Upload content validation for the RAG uploader (Lane 4/7 audit fix).
 *
 * The uploader used to trust the file extension alone: any binary renamed
 * to `.txt` was decoded as UTF-8 and ingested as garbage chunks, and a
 * real PDF renamed to `.txt` was stored as raw PDF structure text. These
 * pure helpers sniff the actual bytes/text so the type check is honest:
 *
 *  - PDF magic (`%PDF-`) in a non-PDF upload is refused — rename it back
 *    to `.pdf` and it will be parsed properly.
 *  - A `.pdf` without PDF magic is not a PDF, whatever its name says.
 *  - Binary content (NUL bytes, a high share of control/replacement
 *    characters after UTF-8 decoding) in a text upload is refused.
 *  - `.json` must actually parse as JSON.
 *  - A PDF whose extracted text is only page markers/whitespace is a
 *    scanned (image-only) PDF: refused plainly instead of becoming an
 *    empty "ready" document.
 */

export type UploadContentVerdict = { ok: true } | { ok: false; status: number; error: string }

const OK: UploadContentVerdict = { ok: true }

/** True when the bytes start with the PDF magic header (allowing a BOM/space prefix some writers emit). */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1')
  return head.includes('%PDF-')
}

/**
 * Fraction-based binary test on decoded text. Real text (including CSV,
 * JSON, markdown, code, and non-Latin scripts) contains essentially no
 * NUL/control characters and no U+FFFD replacement characters; decoded
 * binary is full of both. A tiny allowance keeps a stray control
 * character in an otherwise real document from refusing the upload.
 */
export function looksBinaryText(text: string): boolean {
  if (!text) return false
  if (text.includes('\u0000')) return true
  let bad = 0
  const sample = text.slice(0, 100_000)
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i)
    const isControl = code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d
    if (isControl || code === 0xfffd) bad += 1
  }
  return bad / sample.length > 0.02
}

/**
 * Validate a non-PDF file upload's bytes against its claimed extension.
 * `extension` is lower-case with the dot (`.txt`, `.md`, `.json`, `.csv`).
 */
export function validateTextUpload(extension: string, bytes: Uint8Array): UploadContentVerdict {
  // A renamed PDF starts with the magic (a text file merely *mentioning*
  // "%PDF-" in prose must not be refused).
  const headText = Buffer.from(bytes.subarray(0, 64)).toString('latin1').replace(/^\uFEFF/, '').trimStart()
  if (headText.startsWith('%PDF-')) {
    return {
      ok: false,
      status: 415,
      error: 'This file is really a PDF, whatever its name says. Rename it to end in .pdf and upload it again so it can be read properly.',
    }
  }
  const text = new TextDecoder('utf-8').decode(bytes)
  if (looksBinaryText(text)) {
    return {
      ok: false,
      status: 415,
      error: 'This file does not look like readable text — it may be a binary file with a text name. Upload a real .txt, .md, .json, .csv, or .pdf file.',
    }
  }
  if (extension === '.json') {
    try {
      JSON.parse(text)
    } catch {
      return {
        ok: false,
        status: 400,
        error: 'This .json file is not valid JSON, so it was not uploaded. Fix the JSON and try again, or rename it to .txt if it is plain text.',
      }
    }
  }
  return OK
}

/** Validate that a `.pdf` upload really is a PDF before handing it to the parser. */
export function validatePdfUpload(bytes: Uint8Array): UploadContentVerdict {
  if (!hasPdfMagic(bytes)) {
    return {
      ok: false,
      status: 422,
      error: 'This file is named .pdf but is not really a PDF, so it was not uploaded. Upload a real PDF, or rename the file to match what it is.',
    }
  }
  return OK
}

/**
 * True when PDF extraction produced no readable text — empty, whitespace,
 * or only the page separators pdf-parse emits (`-- 1 of 3 --`). That is a
 * scanned/image-only PDF (or a blank one), never a usable document.
 */
export function pdfTextIsEmpty(extractedText: string): boolean {
  const withoutMarkers = extractedText.replace(/--\s*\d+\s+of\s+\d+\s*--/g, ' ')
  return withoutMarkers.trim().length === 0
}
