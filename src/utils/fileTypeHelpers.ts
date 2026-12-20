export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImage(mimeType: string | null): boolean {
  return mimeType?.startsWith("image/") ?? false;
}

export function isPdf(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType === "application/pdf") return true;
  // Gmail sometimes returns application/octet-stream for PDFs
  return filename?.toLowerCase().endsWith(".pdf") ?? false;
}

export function isText(mimeType: string | null): boolean {
  if (!mimeType) return false;
  return mimeType.startsWith("text/") || mimeType === "application/json" || mimeType === "application/xml";
}

export function isOfficeDoc(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType) {
    if (mimeType.includes("wordprocessingml") || mimeType.includes("msword")) return true;
  }
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".docx") || ext?.endsWith(".doc") || false;
}

export function isOfficeSpreadsheet(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType) {
    if (mimeType.includes("spreadsheetml") || mimeType.includes("excel") || mimeType.includes("opendocument.spreadsheet")) return true;
    if (mimeType === "text/csv") return true;
  }
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".xlsx") || ext?.endsWith(".xls") || ext?.endsWith(".ods") || ext?.endsWith(".csv") || false;
}

/** A whole email attached as a file (forward-as-attachment, saved .eml). */
export function isEml(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType === "message/rfc822") return true;
  return filename?.toLowerCase().endsWith(".eml") ?? false;
}

export function canPreview(mimeType: string | null, filename: string | null): boolean {
  return isImage(mimeType) || isPdf(mimeType, filename) || isText(mimeType) || isOfficeDoc(mimeType, filename) || isOfficeSpreadsheet(mimeType, filename) || isEml(mimeType, filename);
}

export function isDocument(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType) {
    if (mimeType.includes("msword") || mimeType.includes("wordprocessingml") || mimeType.includes("opendocument.text") || mimeType === "application/rtf") return true;
  }
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".doc") || ext?.endsWith(".docx") || ext?.endsWith(".odt") || ext?.endsWith(".rtf") || false;
}

export function isSpreadsheet(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType) {
    if (mimeType.includes("spreadsheet") || mimeType.includes("excel") || mimeType === "text/csv") return true;
  }
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".xls") || ext?.endsWith(".xlsx") || ext?.endsWith(".ods") || ext?.endsWith(".csv") || false;
}

export function isArchive(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType && (mimeType.includes("zip") || mimeType.includes("compressed") || mimeType.includes("archive") || mimeType.includes("tar") || mimeType === "application/gzip" || mimeType === "application/x-gzip")) return true;
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".zip") || ext?.endsWith(".rar") || ext?.endsWith(".7z") || ext?.endsWith(".tar") || ext?.endsWith(".gz") || ext?.endsWith(".bz2") || false;
}

export function isPresentation(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType) {
    if (mimeType.includes("presentationml") || mimeType.includes("ms-powerpoint") || mimeType.includes("opendocument.presentation")) return true;
  }
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".ppt") || ext?.endsWith(".pptx") || ext?.endsWith(".odp") || false;
}

export function isCalendarInvite(mimeType: string | null, filename?: string | null): boolean {
  if (mimeType && (mimeType.includes("text/calendar") || mimeType.includes("application/ics") || mimeType.includes("text/x-vcalendar"))) return true;
  const ext = filename?.toLowerCase();
  return ext?.endsWith(".ics") || ext?.endsWith(".ical") || false;
}

export type FileKind =
  | "doc" | "sheet" | "slides" | "project" | "pdf" | "image" | "video" | "audio"
  | "archive" | "code" | "email" | "calendar" | "generic";

const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "svg", "avif"]);
const VIDEO_EXT = new Set(["mp4", "mov", "m4v", "avi", "mkv", "webm", "wmv"]);
const AUDIO_EXT = new Set(["mp3", "m4a", "wav", "aac", "flac", "ogg", "opus", "aiff"]);
const CODE_EXT = new Set([
  "js", "jsx", "ts", "tsx", "json", "xml", "html", "htm", "css", "py", "java", "c", "cpp", "h",
  "cs", "go", "rs", "rb", "php", "sh", "sql", "yml", "yaml", "toml", "swift", "kt",
]);

/** Last extension of a file name, lower case, or null. */
function extOf(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return null;
  const ext = filename.slice(dot + 1);
  return /^[a-z0-9]{1,10}$/i.test(ext) ? ext.toLowerCase() : null;
}

/** Extension shown on the file icon's badge: upper case, at most 4 characters. */
export function getFileExtension(filename: string | null | undefined): string | null {
  const ext = extOf(filename);
  return ext ? ext.slice(0, 4).toUpperCase() : null;
}

/** Category that picks the attachment icon's glyph and colour. */
export function getFileKind(mimeType: string | null, filename?: string | null): FileKind {
  const mime = mimeType?.toLowerCase() ?? "";
  const ext = extOf(filename);
  if (mime.startsWith("image/") || (ext && IMAGE_EXT.has(ext))) return "image";
  if (mime.startsWith("video/") || (ext && VIDEO_EXT.has(ext))) return "video";
  if (mime.startsWith("audio/") || (ext && AUDIO_EXT.has(ext))) return "audio";
  if (isPdf(mimeType, filename)) return "pdf";
  if (isEml(mimeType, filename)) return "email";
  if (isCalendarInvite(mimeType, filename)) return "calendar";
  if (mime === "application/vnd.ms-project" || ext === "mpp") return "project";
  if (isPresentation(mimeType, filename)) return "slides";
  if (isSpreadsheet(mimeType, filename)) return "sheet";
  if (isDocument(mimeType, filename)) return "doc";
  if (isArchive(mimeType, filename)) return "archive";
  if (
    mime === "application/json" || mime === "application/xml" || mime === "text/html" ||
    mime === "text/css" || mime === "text/javascript" || (ext && CODE_EXT.has(ext))
  ) return "code";
  return "generic";
}
