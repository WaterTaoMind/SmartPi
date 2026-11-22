#!/usr/bin/env node
/**
 * image-input-test.mjs — offline harness for src/core/imageInput.ts (pasted
 * screenshots, 2026-11-21).
 *
 * Repo tradition (see note-context-test.mjs): esbuild bundles the pure module,
 * plain assertions drive it — zero Obsidian, zero DOM, zero filesystem.
 *
 * Coverage required by the task card:
 * ① MIME whitelist accepts png/jpeg/jpg/gif/webp/bmp, rejects svg/tiff/pdf
 * ② fifth image rejected while the first four survive
 * ③ >25MB rejected
 * ④ toRpcImages emits ONLY {type,data,mimeType} (no UI name/size)
 * ⑤ toDataUrl keeps the real mime (png stays png)
 * ⑥ extractImagesFromContent: text+image / image-only / non-array / no-data
 * ⑦ decideImageSend allow / block / unknown
 * ⑧ image-only prompt + bubble text conventions
 * ⑨ clipboard extraction skips text entries, empty when no image
 *
 * Expected stdout tail: PASS lines, `cases=NN` (>=15), `ALL PASS`, exit 0.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-imageinput-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'core', 'imageInput.ts'))};\n`);
const bundlePath = path.join(tmp, 'imageInput.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const m = createRequire(bundlePath)(bundlePath);

// --- Tiny runner (same grammar as the other scripts/) ---
let count = 0;
let failures = 0;
function testCase(name, fn) {
    count++;
    try {
        fn();
        console.log(`PASS ${name}`);
    } catch (e) {
        failures++;
        console.log(`FAIL ${name}: ${e && e.message ? e.message : e}`);
    }
}
function eq(actual, expected, label) {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${label || 'value'}: expected ${b}, got ${a}`);
}
function ok(value, label) {
    if (!value) throw new Error(label || 'expected truthy');
}
function throwsNot(fn, label) {
    try { fn(); } catch (e) { throw new Error(`${label} threw: ${e}`); }
}

const img = (over = {}) => Object.assign(
    { data: 'AAAA', mimeType: 'image/png', name: 'shot.png', size: 1024 }, over);

// ① MIME whitelist -----------------------------------------------------
testCase('mime-accepts-png-jpeg-jpg-gif-webp-bmp', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp']) {
        ok(m.isSupportedImageMime(mime), mime);
    }
});
testCase('mime-rejects-svg-tiff-pdf', () => {
    for (const mime of ['image/svg+xml', 'image/tiff', 'application/pdf', '', undefined, null]) {
        ok(!m.isSupportedImageMime(mime), String(mime));
    }
});
testCase('mime-normalises-case-and-params', () => {
    ok(m.isSupportedImageMime('IMAGE/PNG; charset=binary'), 'uppercase+params');
    eq(m.normalizeImageMime('  Image/JPEG ; q=1 '), 'image/jpeg');
});

// ②⑤ 4-image cap -------------------------------------------------------
testCase('fifth-image-rejected-first-four-kept', () => {
    const incoming = [1, 2, 3, 4, 5].map((n) => img({ data: `IMG${n}` }));
    const r = m.clampImageAttachments([], incoming);
    eq(r.images.map((i) => i.data), ['IMG1', 'IMG2', 'IMG3', 'IMG4'], 'kept');
    eq(r.rejected.length, 1, 'rejected count');
    eq(r.rejected[0].reason, 'too-many');
    eq(r.rejected[0].image.data, 'IMG5');
});
testCase('cap-counts-existing-attachments', () => {
    const r = m.clampImageAttachments([img({ data: 'A' }), img({ data: 'B' })],
        [img({ data: 'C' }), img({ data: 'D' }), img({ data: 'E' })]);
    eq(r.images.map((i) => i.data), ['A', 'B', 'C', 'D']);
    eq(r.rejected.map((x) => x.image.data), ['E']);
    eq(m.MAX_IMAGES_PER_MESSAGE, 4);
});

// ③ 25MB cap -----------------------------------------------------------
testCase('oversize-image-rejected', () => {
    const big = img({ data: 'BIG', size: m.MAX_IMAGE_BYTES + 1 });
    const small = img({ data: 'OK', size: m.MAX_IMAGE_BYTES });
    const r = m.clampImageAttachments([], [big, small]);
    eq(r.accepted.map((i) => i.data), ['OK']);
    eq(r.rejected[0].reason, 'too-large');
    eq(m.MAX_IMAGE_BYTES, 25 * 1024 * 1024);
});
testCase('rejects-mime-before-size', () => {
    const r = m.clampImageAttachments([], [img({ mimeType: 'image/svg+xml', size: 1 })]);
    eq(r.rejected[0].reason, 'unsupported-mime');
});

// ④ wire projection ----------------------------------------------------
testCase('to-rpc-images-drops-ui-fields', () => {
    const out = m.toRpcImages([img()]);
    eq(out, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
    eq(Object.keys(out[0]).sort(), ['data', 'mimeType', 'type']);
    ok(out[0].name === undefined && out[0].size === undefined, 'ui fields leaked');
});
testCase('to-rpc-images-empty-and-invalid-input', () => {
    eq(m.toRpcImages(undefined), []);
    eq(m.toRpcImages(null), []);
    eq(m.toRpcImages([]), []);
    eq(m.toRpcImages([{ data: '', mimeType: 'image/png' }]), []);
});

// ⑤ data URL mime fidelity --------------------------------------------
testCase('to-data-url-preserves-png-mime', () => {
    const url = m.toDataUrl({ data: 'QUJD', mimeType: 'image/png' });
    eq(url, 'data:image/png;base64,QUJD');
    ok(url.indexOf('jpeg') < 0, 'png demoted to jpeg');
});
testCase('split-data-url-roundtrip', () => {
    eq(m.splitDataUrl('data:image/webp;base64,ZZZ'), { mimeType: 'image/webp', data: 'ZZZ' });
    eq(m.splitDataUrl('data:text/plain;base64,ZZZ'), null);
    eq(m.splitDataUrl('QUJD'), null);
});
testCase('mime-to-extension', () => {
    eq(m.mimeToExtension('image/png'), 'png');
    eq(m.mimeToExtension('image/jpeg'), 'jpg');
    eq(m.mimeToExtension('image/jpg'), 'jpg');
    eq(m.mimeToExtension('image/webp'), 'webp');
});

// ⑥ replay extraction --------------------------------------------------
testCase('extract-text-plus-image', () => {
    const urls = m.extractImagesFromContent([
        { type: 'text', text: '看这个' },
        { type: 'image', data: 'QUJD', mimeType: 'image/png' },
    ]);
    eq(urls, ['data:image/png;base64,QUJD']);
});
testCase('extract-image-only', () => {
    const urls = m.extractImagesFromContent([
        { type: 'image', data: 'WFla', mimeType: 'image/webp' },
    ]);
    eq(urls, ['data:image/webp;base64,WFla']);
});
testCase('extract-non-array-and-garbage-do-not-throw', () => {
    throwsNot(() => {
        eq(m.extractImagesFromContent(undefined), []);
        eq(m.extractImagesFromContent(null), []);
        eq(m.extractImagesFromContent('nope'), []);
        eq(m.extractImagesFromContent({ type: 'image' }), []);
        eq(m.extractImagesFromContent([null, 3, 'x']), []);
    }, 'extract');
});
testCase('extract-missing-data-is-skipped', () => {
    eq(m.extractImagesFromContent([{ type: 'image', mimeType: 'image/png' }]), []);
    eq(m.extractImagesFromContent([{ type: 'image', data: 'QQ==' }]), []);
    eq(m.extractImagesFromContent([{ type: 'image', data: 'QQ==', mimeType: 'image/svg+xml' }]), []);
});
testCase('extract-anthropic-source-shape', () => {
    const urls = m.extractImagesFromContent([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
    ]);
    eq(urls, ['data:image/png;base64,QUJD']);
});

// ⑦ capability verdict -------------------------------------------------
testCase('decide-allow-block-unknown', () => {
    eq(m.decideImageSend(['text', 'image']), 'allow');
    eq(m.decideImageSend(['image', 'text']), 'allow');
    eq(m.decideImageSend(['text']), 'block');
    eq(m.decideImageSend(undefined), 'unknown');
    eq(m.decideImageSend(null), 'unknown');
    eq(m.decideImageSend([]), 'unknown');
    eq(m.decideImageSend('image'), 'unknown');
});
testCase('decide-tolerates-text+image-spelling', () => {
    eq(m.decideImageSend(['text+image']), 'allow');
    ok(m.decideImageSend(['text+audio']) === 'block', 'non-image modality');
});

// ⑧ prompt / bubble text ----------------------------------------------
testCase('image-only-prompt-and-bubble-text', () => {
    eq(m.defaultImagePrompt(''), '请看我附上的截图。');
    eq(m.defaultImagePrompt('   '), '请看我附上的截图。');
    eq(m.defaultImagePrompt('这是什么？'), '这是什么？');
    eq(m.defaultImageDisplay('', 1), '📷 截图');
    eq(m.defaultImageDisplay('', 3), '📷 截图 ×3');
    eq(m.defaultImageDisplay('这是什么？', 2), '这是什么？');
});

// ⑨ clipboard extraction ----------------------------------------------
function file(type, name) {
    return { type, name, size: 10, arrayBuffer: async () => new ArrayBuffer(0) };
}
testCase('clipboard-mixed-items-only-images', () => {
    const textItem = { kind: 'string', type: 'text/plain', getAsFile: () => null };
    const pngFile = file('image/png', 'shot.png');
    const pngItem = { kind: 'file', type: 'image/png', getAsFile: () => pngFile };
    const out = m.extractClipboardImages([textItem, pngItem], [pngFile]);
    eq(out.length, 1, 'exactly one image');
    eq(out[0].name, 'shot.png');
});
testCase('clipboard-no-image-returns-empty', () => {
    eq(m.extractClipboardImages([{ kind: 'string', type: 'text/plain' }], []), []);
    eq(m.extractClipboardImages(undefined, undefined), []);
    eq(m.extractClipboardImages([], [file('application/pdf', 'x.pdf')]), []);
});
testCase('unsupported-image-mime-is-diagnosable', () => {
    eq(m.firstUnsupportedImageMime(
        [{ kind: 'file', type: 'image/svg+xml', getAsFile: () => file('image/svg+xml', 'x.svg') }], []),
        'image/svg+xml');
    eq(m.firstUnsupportedImageMime([], [file('image/tiff', 'a.tiff')]), 'image/tiff');
    eq(m.firstUnsupportedImageMime([], [file('image/png', 'ok.png')]), null);
    eq(m.firstUnsupportedImageMime([{ kind: 'string', type: 'text/plain' }], []), null);
});
testCase('clipboard-falls-back-to-files', () => {
    const out = m.extractClipboardImages([], [file('image/gif', 'a.gif'), file('text/plain', 'b.txt')]);
    eq(out.map((f) => f.name), ['a.gif']);
});
testCase('drop-files-extract-images-only', () => {
    // Drop reuses the same extractor: images are admitted, non-images are
    // left to Obsidian's default (the DOM glue lives in InputArea).
    const out = m.extractClipboardImages([], [
        file('image/png', 'shot.png'),
        file('application/pdf', 'doc.pdf'),
        file('text/plain', 'notes.txt'),
    ]);
    eq(out.map((f) => f.name), ['shot.png']);
    eq(m.firstUnsupportedImageMime([], [file('image/svg+xml', 'x.svg')]), 'image/svg+xml');
});

// ⑩ pi image hints (persisted in the session jsonl) ---------------------
testCase('strip-image-hints-dimension-note', () => {
    const canned = '请看我附上的截图。';
    eq(m.stripImageHints(`${canned}\n\n[Image: original 3200x2000, displayed at 2000x1250. Multiply coordinates by 1.60 to map to original image.]`), canned);
    eq(m.stripImageHints('看这个\n\n[Image converted from image/heic to image/png.]'), '看这个');
    eq(m.stripImageHints('x\n\n[Image omitted: could not be resized below the inline image size limit.]'), 'x');
});
testCase('strip-image-hints-leaves-real-text-and-literals', () => {
    eq(m.stripImageHints('这段文字要保留'), '这段文字要保留');
    eq(m.stripImageHints('[Image: foo] 是我自己打的'), '[Image: foo] 是我自己打的');
    eq(m.stripImageHints(''), '');
});
testCase('strip-image-hints-image-only-replay-detection', () => {
    const canned = m.defaultImagePrompt('');
    const sessionText = `${canned}\n\n[Image: original 2880x1800, displayed at 2000x1250. Multiply coordinates by 1.44 to map to original image.]`;
    eq(m.stripImageHints(sessionText) === canned, true, 'canned prompt + hint must compare equal');
    eq(m.stripImageHints('帮我看一下这个报错\n\n[Image: original 2880x1800, displayed at 2000x1250. Multiply coordinates by 1.44 to map to original image.]'),
        '帮我看一下这个报错');
});

// base64 helper --------------------------------------------------------
testCase('bytes-to-base64', () => {
    eq(m.bytesToBase64(new Uint8Array([65, 66, 67])), 'QUJD');
    eq(m.bytesToBase64(new Uint8Array([])), '');
    eq(m.bytesToBase64(new Uint8Array([0, 255, 16])), 'AP8Q');
});

console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`${failures} FAILED`);
    process.exit(1);
}
console.log('ALL PASS');