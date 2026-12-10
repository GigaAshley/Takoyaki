import { FILE_CHIP_MIME } from "./file-url";

// An OS file drag (upload) — not a FileChip drag, which split view owns even
// if a browser ever tags it with Files.
export function isOsFileDrag(dt: DataTransfer): boolean {
  return dt.types.includes("Files") && !dt.types.includes(FILE_CHIP_MIME);
}
