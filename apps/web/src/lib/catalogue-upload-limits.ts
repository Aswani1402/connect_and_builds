// Browser-safe upload limits shared with the API. A 3 MiB file encodes to
// 4 MiB of Base64; the remaining envelope fits below the hosted function's
// 4.5 MB request limit. Do not raise these limits without direct object storage.
export const MAX_IMPORT_BYTES = 3 * 1024 * 1024;
export const MAX_IMPORT_REQUEST_BYTES = 4_300_000;
export const MAX_IMPORT_RESPONSE_BYTES = 4_000_000;
export const MAX_IMPORT_BASE64_CHARS = Math.ceil(MAX_IMPORT_BYTES / 3) * 4;
export const IMPORT_FILE_TOO_LARGE = "Catalogue files must be at most 3 MiB. Split the catalogue into smaller files and try again.";
export const IMPORT_PREVIEW_TOO_LARGE = "The catalogue preview is too large to return safely. Split the catalogue into smaller files and try again.";
