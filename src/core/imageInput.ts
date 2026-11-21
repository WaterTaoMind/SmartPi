/**
 * Pasted-screenshot support — ALL logic that can be tested without Obsidian
 * or a DOM lives here (the repo's "pure logic is offline-testable" rule;
 * see scripts/image-input-test.mjs).
 *
 * Decisions this module encodes (task card 2026-11-21):
 * - Images are inline message content, never vault files: the only shapes
 *   here are base64 attachments (UI) and the RPC wire form.
 * - pi does its own downscaling (processImage: 2000×2000 / ≤4.5MiB), so no
 *   resizing/compression/OCR lives here — only the host-side admission gate.
 * - "Does this model accept images?" is answered ONLY from the live model
 *   catalog's `input` array; prime's get_state omits it.
 */
import { RpcImage } from './types';

/** Inline-image MIME types pi/prime accept (protocol whitelist). */
export const SUPPORTED_IMAGE_MIMES = [
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/bmp',
];

/** Hard cap per message (UI admission; the backend has no such cap). */
export const MAX_IMAGES_PER_MESSAGE = 4;
/** Hard cap per image. 25MB is deliberately generous: pi shrinks it later. */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/**
 * One image held by the input area. `data` is base64 only (no data URL
 * prefix) — the same shape the RPC wants, so sending is a projection.
 * `name`/`size` are UI-only and MUST NOT reach the wire.
 */
export interface ImageAttachment {
    data: string;
    mimeType: string;
    name?: string;
    size?: number;
}

export type ImageRejectReason = 'unsupported-mime' | 'too-large' | 'too-many';

export interface ImageReject {
    image: ImageAttachment;
    reason: ImageRejectReason;
}

export interface ClampResult {
    /** Existing attachments plus the accepted new ones (oldest first). */
    images: ImageAttachment[];
    accepted: ImageAttachment[];
    rejected: ImageReject[];
}

/** Normalise a MIME type for comparison (`IMAGE/PNG; charset=x` → `image/png`). */
export function normalizeImageMime(mime: string | undefined | null): string {
    if (typeof mime !== 'string') return '';
    return mime.split(';')[0].trim().toLowerCase();
}

export function isSupportedImageMime(mime: string | undefined | null): boolean {
    return SUPPORTED_IMAGE_MIMES.indexOf(normalizeImageMime(mime)) >= 0;
}

/**
 * Admission gate for new attachments. Existing ones are assumed already
 * admitted (they were clamped when they arrived). Order is preserved; a
 * rejected image never displaces an accepted earlier one (the card's
 * "第 5 张被拒且前 4 张保留").
 */
export function clampImageAttachments(
    existing: ImageAttachment[],
    incoming: ImageAttachment[]
): ClampResult {
    const images = (existing || []).slice();
    const accepted: ImageAttachment[] = [];
    const rejected: ImageReject[] = [];
    for (const image of incoming || []) {
        if (!image) continue;
        if (!isSupportedImageMime(image.mimeType)) {
            rejected.push({ image, reason: 'unsupported-mime' });
            continue;
        }
        if (typeof image.size === 'number' && image.size > MAX_IMAGE_BYTES) {
            rejected.push({ image, reason: 'too-large' });
            continue;
        }
        if (images.length >= MAX_IMAGES_PER_MESSAGE) {
            rejected.push({ image, reason: 'too-many' });
            continue;
        }
        images.push(image);
        accepted.push(image);
    }
    return { images, accepted, rejected };
}

/**
 * Wire projection: EXACTLY {type,data,mimeType}. Used for prompt, steer,
 * follow_up and the busy-refusal requeue alike.
 */
export function toRpcImages(images: ImageAttachment[] | undefined | null): RpcImage[] {
    if (!Array.isArray(images)) return [];
    const out: RpcImage[] = [];
    for (const image of images) {
        if (!image || typeof image.data !== 'string' || !image.data) continue;
        const mimeType = normalizeImageMime(image.mimeType);
        if (!mimeType) continue;
        out.push({ type: 'image', data: image.data, mimeType });
    }
    return out;
}

/** `data:<mime>;base64,<payload>` — what the UI renders. */
export function toDataUrl(image: { data: string; mimeType: string }): string {
    return `data:${normalizeImageMime(image.mimeType)};base64,${image.data}`;
}

/**
 * Split a data URL into mime + payload. Returns null for anything that is
 * not an image data URL. Legacy rows (pre-2026-11-21) stored bare base64 —
 * callers keep their own `data:image/jpeg` fallback for those.
 */
export function splitDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
    if (typeof dataUrl !== 'string' || dataUrl.indexOf('data:') !== 0) return null;
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const header = dataUrl.slice(5, comma);
    const marker = ';base64';
    const markerAt = header.toLowerCase().lastIndexOf(marker);
    if (markerAt < 0) return null;
    const mimeType = normalizeImageMime(header.slice(0, markerAt));
    if (!mimeType || mimeType.indexOf('image/') !== 0) return null;
    return { mimeType, data: dataUrl.slice(comma + 1) };
}

/** File extension for a MIME type (download names). */
export function mimeToExtension(mime: string | undefined | null): string {
    switch (normalizeImageMime(mime)) {
        case 'image/png': return 'png';
        case 'image/jpeg': return 'jpg';
        case 'image/jpg': return 'jpg';
        case 'image/gif': return 'gif';
        case 'image/webp': return 'webp';
        case 'image/bmp': return 'bmp';
        default: return 'png';
    }
}

/**
 * Pull images out of a session message content array (`TextContent |
 * ImageContent`). Replay-only; tolerant by design — a malformed session line
 * must never break replay (non-array, missing data, unknown block → skip).
 * Returns data URLs, ready for ChatMessage.images.
 */
export function extractImagesFromContent(content: unknown): string[] {
    if (!Array.isArray(content)) return [];
    const out: string[] = [];
    for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as any;
        if (b.type !== 'image') continue;
        const source = b.source && typeof b.source === 'object' ? b.source : null;
        const data = typeof b.data === 'string'
            ? b.data
            : source && typeof source.data === 'string' ? source.data : '';
        const mimeType = typeof b.mimeType === 'string'
            ? b.mimeType
            : source && typeof source.media_type === 'string' ? source.media_type : '';
        if (!data || !isSupportedImageMime(mimeType)) continue;
        out.push(toDataUrl({ data, mimeType }));
    }
    return out;
}

/**
 * Capability verdict for the CURRENT model's `input` list.
 * allow   — the catalog says image is accepted
 * block   — the catalog says text only (the user's decision: refuse, never
 *           let pi silently drop the picture)
 * unknown — catalog missing the field or the query failed: send anyway and
 *           let the backend be the judge (console.warn at the call site)
 */
export function decideImageSend(input: unknown): 'allow' | 'block' | 'unknown' {
    if (!Array.isArray(input) || input.length === 0) return 'unknown';
    for (const modality of input) {
        if (typeof modality === 'string' && modality.toLowerCase() === 'image') return 'allow';
        // Tolerate the provider-style "text+image" spelling.
        if (typeof modality === 'string' && modality.toLowerCase().split('+').indexOf('image') >= 0) return 'allow';
    }
    return 'block';
}

/** Agent-side text when the user sends images without typing anything. */
export function defaultImagePrompt(text: string): string {
    return text && text.trim() ? text : '请看我附上的截图。';
}

/** Bubble-side text for an image-only message (never leaks the canned prompt). */
export function defaultImageDisplay(text: string, count: number): string {
    if (text && text.trim()) return text;
    return count > 1 ? `📷 截图 ×${count}` : '📷 截图';
}

/**
 * pi appends machine hints to the user text when it resizes/converts an
 * attachment, and those hints are PERSISTED in the session jsonl:
 *   [Image: original 3200x2000, displayed at 2000x1250. Multiply coordinates …]
 *   [Image converted from image/heic to image/png.]
 *   [Image omitted: could not be resized below the inline image size limit.]
 * Replay and auto-titles must not show them (a real retina screenshot always
 * triggers the first one). The patterns are deliberately narrow: a user
 * typing a literal "[Image: …]" is left alone.
 */
const IMAGE_HINT_RE = new RegExp([
    '\\[Image: original \\d+x\\d+, displayed at \\d+x\\d+\\.[^\\]]*\\]',
    '\\[Image converted from [^\\]]+\\]',
    '\\[Image omitted: [^\\]]+\\]',
].join('|'), 'g');

export function stripImageHints(text: string): string {
    if (typeof text !== 'string' || !text) return '';
    return text
        .replace(IMAGE_HINT_RE, '')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Minimal structural types for clipboard extraction — no DOM lib needed, so
 * the mixed text+image selection is testable offline.
 */
export interface ClipboardItemLike {
    kind?: string;
    type?: string;
    name?: string;
    size?: number;
    getAsFile?: () => ClipboardFileLike | null;
}

export interface ClipboardFileLike {
    type?: string;
    name?: string;
    size?: number;
    arrayBuffer: () => Promise<ArrayBuffer>;
}

/**
 * First clipboard entry that IS an image but of an unsupported type
 * (svg/tiff/pdf-as-image…). `extractClipboardImages` drops those by design,
 * so the UI needs this second look to explain WHY nothing was attached
 * instead of silently ignoring the paste (card 2026-11-21: illegal formats
 * get a Notice).
 */
export function firstUnsupportedImageMime(
    items: ClipboardItemLike[] | undefined | null,
    files: ClipboardFileLike[] | undefined | null
): string | null {
    const candidates: ClipboardFileLike[] = [];
    if (Array.isArray(items)) {
        for (const item of items) {
            if (!item) continue;
            const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (file) candidates.push(file);
            else if (item.kind === 'file' && typeof item.type === 'string') candidates.push(item as ClipboardFileLike);
        }
    }
    if (Array.isArray(files)) candidates.push(...files);
    for (const file of candidates) {
        const mime = normalizeImageMime(file && file.type);
        if (mime && mime.indexOf('image/') === 0 && !isSupportedImageMime(mime)) return mime;
    }
    return null;
}

/**
 * Which clipboard entries are inline images?
 *
 * `items` is authoritative (it preserves the mixed text/image order and the
 * browser's `kind`), and `files` is normally just its file projection — so
 * files are used only when items yielded nothing. That avoids attaching the
 * same screenshot twice.
 */
export function extractClipboardImages(
    items: ClipboardItemLike[] | undefined | null,
    files: ClipboardFileLike[] | undefined | null
): ClipboardFileLike[] {
    const out: ClipboardFileLike[] = [];
    const seen: ClipboardFileLike[] = [];
    const push = (file: ClipboardFileLike | null | undefined) => {
        if (!file || !isSupportedImageMime(file.type)) return;
        if (seen.indexOf(file) >= 0) return;
        seen.push(file);
        out.push(file);
    };
    if (Array.isArray(items)) {
        for (const item of items) {
            if (!item) continue;
            const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (file) {
                push(file);
            } else if (item.kind === 'file' && typeof item.name === 'string') {
                // Some Electron versions expose the paste entry itself.
                push(item as ClipboardFileLike);
            }
        }
    }
    if (out.length === 0 && Array.isArray(files)) {
        for (const file of files) push(file);
    }
    return out;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Uint8Array → base64 without a Node Buffer dependency (the plugin runs in
 * Electron's renderer; tests run in node). Chunked to keep `apply` under the
 * argument-count limit for multi-megabyte screenshots.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        const slice = bytes.subarray(i, i + chunk);
        binary += String.fromCharCode.apply(null, Array.prototype.slice.call(slice) as number[]);
    }
    const btoaFn = (globalThis as any).btoa;
    if (typeof btoaFn === 'function') return btoaFn(binary);
    const BufferCtor = (globalThis as any).Buffer;
    if (BufferCtor && typeof BufferCtor.from === 'function') {
        return BufferCtor.from(binary, 'binary').toString('base64');
    }
    // Manual encoder — only reachable in exotic environments without btoa
    // and without Buffer. Kept tiny: correctness over speed.
    let result = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        result += BASE64_CHARS.charAt(a >> 2);
        result += BASE64_CHARS.charAt(((a & 3) << 4) | (b >> 4));
        result += i + 1 < bytes.length ? BASE64_CHARS.charAt(((b & 15) << 2) | (c >> 6)) : '=';
        result += i + 2 < bytes.length ? BASE64_CHARS.charAt(c & 63) : '=';
    }
    return result;
}