// A session's file that is not an image: its kind from the label's extension, then held to that kind's bytes. A text kind
// (plain text, Markdown, JSON, CSV, a log or source code) must be UTF-8 holding no control character but tab, line feed,
// carriage return and form feed; a PDF must open with the PDF signature. Any other extension, or bytes that do not fit the
// kind the extension names, is refused → a renamed binary never passes as text, nor a renamed text as a PDF.

export type FileKind = "text" | "pdf";

/** Stored bytes per kind: a text file is read whole by the page and the scanner, a PDF only downloaded. */
export const FILE_BYTES_MAX = { text: 1024 * 1024, pdf: 10 * 1024 * 1024 } as const;

// markup a browser would draw (html, svg, xml) is left out: the allowlist names only kinds read as plain text
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  ...["txt", "text", "md", "markdown", "json", "jsonl", "csv", "tsv", "log"],
  ...["c", "cc", "cpp", "cs", "css", "diff", "go", "h", "hpp", "ini", "java", "js", "jsx", "kt", "mjs", "cjs", "patch", "php", "py"],
  ...["rb", "rs", "scss", "sh", "bash", "zsh", "sql", "swift", "toml", "ts", "tsx", "yaml", "yml"],
]);
const PDF_SIGNATURE = "%PDF-";
// C0 controls but tab, LF, FF and CR, and DEL
const TEXT_REFUSED = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/;

/** The label's extension, lower-cased, or null when it has none. */
export function getLabelExtension(label: string): string | null {
  const match = /\.([A-Za-z0-9]{1,16})$/.exec(label);
  return match?.[1]?.toLowerCase() ?? null;
}

/** The kind the label's extension names, or null for any extension outside the allowlist. */
export function getFileKind(label: string): FileKind | null {
  const extension = getLabelExtension(label);
  if (extension === "pdf") return "pdf";
  return extension !== null && TEXT_EXTENSIONS.has(extension) ? "text" : null;
}

export function isTextExtension(extension: string): boolean {
  return TEXT_EXTENSIONS.has(extension);
}

/** The bytes as text when they are UTF-8 holding no refused control character; else null. A leading byte-order mark is dropped. */
export function getFileText(bytes: Buffer): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  return TEXT_REFUSED.test(text) ? null : text;
}

export function isPdf(bytes: Buffer): boolean {
  return bytes.length > PDF_SIGNATURE.length && bytes.toString("latin1", 0, PDF_SIGNATURE.length) === PDF_SIGNATURE;
}
