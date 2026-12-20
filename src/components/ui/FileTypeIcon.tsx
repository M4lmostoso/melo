import {
  Calendar,
  ChartGantt,
  Code,
  File,
  FileArchive,
  FileText,
  Image,
  Mail,
  Music,
  Presentation,
  Sheet,
  Video,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import { getFileExtension, getFileKind, type FileKind } from "@/utils/fileTypeHelpers";

/** lucide has no PDF glyph: a sheet with a signature stroke. */
function PdfGlyph(props: LucideProps) {
  const { size = 24, strokeWidth = 2, ...rest } = props;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...rest}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M8 17c1.2-3.5 2.2-5 3-5s1 3 2 3 1.5-1.5 3-1.5" />
    </svg>
  );
}

const GLYPHS: Record<FileKind, LucideIcon | typeof PdfGlyph> = {
  doc: FileText,
  sheet: Sheet,
  slides: Presentation,
  project: ChartGantt,
  pdf: PdfGlyph,
  image: Image,
  video: Video,
  audio: Music,
  archive: FileArchive,
  code: Code,
  email: Mail,
  calendar: Calendar,
  generic: File,
};

/** Below this size the extension badge would be unreadable: the file name next to the icon carries it. */
const BADGE_MIN_SIZE = 40;

interface FileTypeIconProps {
  mimeType: string | null;
  filename?: string | null;
  /** Edge in px at the default font scale; it follows the font scale (rem). */
  size?: number;
  className?: string;
}

/**
 * Neumorphic squircle for an attachment: glyph and colour by category, plus the
 * real extension as a badge on the larger sizes. Look in globals.css (.file-icon).
 */
export function FileTypeIcon({ mimeType, filename, size = 18, className }: FileTypeIconProps) {
  const kind = getFileKind(mimeType, filename);
  const ext = size >= BADGE_MIN_SIZE ? getFileExtension(filename) : null;
  const Glyph = GLYPHS[kind];
  const rem = (px: number) => `${px / 16}rem`;
  const small = size < 32;

  return (
    <span
      className={`file-icon${className ? ` ${className}` : ""}`}
      data-kind={kind}
      aria-hidden="true"
      style={{
        width: rem(size),
        height: rem(size),
        ["--fti-o" as string]: rem(Math.max(1, size * 0.07)),
        ["--fti-b" as string]: rem(Math.max(2, size * 0.17)),
      }}
    >
      <Glyph
        style={{ width: rem(size * (small ? 0.62 : 0.5)), height: rem(size * (small ? 0.62 : 0.5)) }}
        strokeWidth={small ? 2.4 : 1.8}
      />
      {ext && (
        <span
          className="file-icon-badge"
          style={{
            fontSize: rem(Math.max(8, Math.round(size * 0.165))),
            padding: `${rem(Math.max(2, Math.round(size * 0.045)))} ${rem(Math.max(3, Math.round(size * 0.07)))}`,
            borderRadius: rem(Math.max(3, Math.round(size * 0.08))),
          }}
        >
          {ext}
        </span>
      )}
    </span>
  );
}
