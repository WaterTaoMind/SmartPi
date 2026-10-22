#!/usr/bin/env node
/**
 * note-context-test.mjs — offline harness for src/core/noteContext.ts.
 *
 * Repo tradition (see command-suggest-test.mjs): no test framework — esbuild
 * bundles the pure module, plain node:assert drives it, zero Obsidian, zero DOM.
 *
 * Coverage required by the task card (16 behaviours):
 * ① card = identity + summary, no body/outline/footer
 * ② frontmatter summary wins over first prose
 * ③ firstProse skips frontmatter/heading/fence/table/quote, caps at 200
 * ④ frontmatter fields rendered, missing ones as `-`
 * ⑤ `@note:full` carries body + mode="full"
 * ⑥ 20k full body not truncated, sentinel + exact length
 * ⑦ `$&` / `$'` / `$1` preserved, prompt tail not duplicated
 * ⑧ duplicate `@note` → one card + same-note link
 * ⑨ boundaries: @notes / @note.md / foo@note do not match
 * ⑩ @clipboard full text + marker
 * ⑪ 20k clipboard not truncated, sentinel + exact length
 * ⑫ clipboard `$&` / `$'` preserved
 * ⑬ `@note` inside injected body not expanded (single scan)
 * ⑭ note + clipboard in one prompt
 * ⑮ empty note: chars="0", summary: -
 * ⑯ display/send separation
 *
 * Expected stdout tail: PASS lines, `cases=NN` (>=16), `ALL PASS`, exit 0.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-notectx-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'core', 'noteContext.ts'))};\n`);
const bundlePath = path.join(tmp, 'noteContext.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const {
    resolveMentions, hasNoteMention, hasClipboardMention,
    renderNoteCard, firstProse,
} = createRequire(bundlePath)(bundlePath);

// --- Tiny runner ---
let count = 0;
let failures = 0;
function testCase(name, fn) {
    count++;
    try {
        fn();
        console.log(`PASS ${name}`);
    } catch (err) {
        failures++;
        console.log(`FAIL ${name}: ${err && err.message}`);
    }
}

const note = (over = {}) => ({
    path: 'Tech/big.md',
    basename: 'big',
    content: 'UNIQUE-BODY-SENTENCE\n',
    frontmatter: {},
    ...over,
});

/** Body between the full-note tag and its closing tag (exact, sizewise). */
function fullBody(agentText) {
    const start = agentText.indexOf('<note ');
    assert.ok(start >= 0, 'missing <note tag');
    const tagEnd = agentText.indexOf('>', start) + 1;
    assert.equal(agentText[tagEnd], '\n');
    const end = agentText.lastIndexOf('\n</note>');
    assert.ok(end > tagEnd, 'missing </note>');
    return agentText.slice(tagEnd + 1, end);
}

function clipboardBody(agentText) {
    const start = agentText.indexOf('<clipboard ');
    assert.ok(start >= 0, 'missing <clipboard tag');
    const tagEnd = agentText.indexOf('>', start) + 1;
    assert.equal(agentText[tagEnd], '\n');
    const end = agentText.lastIndexOf('\n</clipboard>');
    assert.ok(end > tagEnd, 'missing </clipboard>');
    return agentText.slice(tagEnd + 1, end);
}

// ① card: identity + summary, never the body / outline / footer
testCase('card-has-identity-and-summary-no-body', () => {
    const n = note({
        path: 'Tech/big.md',
        basename: 'big',
        content: '---\nsummary: A concise summary\n---\n\nUNIQUE-BODY-SENTENCE\n',
        frontmatter: { summary: 'A concise summary' },
        mtime: Date.UTC(2026, 9, 22),
    });
    const r = resolveMentions('@note 帮我概括这篇', { note: n });
    const card = r.agentText;
    assert.ok(card.includes('path="Tech/big.md"'), 'path field');
    assert.ok(card.includes('title="big"'), 'title field');
    assert.ok(card.includes('chars="'), 'chars field');
    assert.ok(card.includes('summary: A concise summary'), 'summary line');
    assert.ok(card.includes('modified="2026-10-22'), 'modified from mtime');
    assert.ok(!card.includes('UNIQUE-BODY-SENTENCE'), 'must not inject body');
    assert.ok(!card.includes('outline:'), 'no outline');
    assert.ok(!card.includes('Read:'), 'no footer');
    const tagBlock = card.slice(card.indexOf('<note-ref'), card.indexOf('</note-ref>') + '</note-ref>'.length);
    assert.ok(tagBlock.endsWith('</note-ref>'), 'card ends with </note-ref>');
    assert.equal(r.usedNote, true);
});

// ② frontmatter summary wins over first prose
testCase('frontmatter-summary-wins', () => {
    const n = note({
        content: '---\nsummary: FM-SUMMARY\n---\n\nFIRST-PROSE-PARAGRAPH\n',
        frontmatter: { summary: 'FM-SUMMARY' },
    });
    const r = resolveMentions('@note', { note: n });
    assert.ok(r.agentText.includes('summary: FM-SUMMARY'));
    assert.ok(!r.agentText.includes('FIRST-PROSE-PARAGRAPH'));
});

// ③ firstProse fallback skips frontmatter / heading / fence / table / quote
testCase('first-prose-skips-non-prose-and-caps-200', () => {
    const long = 'P'.repeat(300);
    const n = note({
        content: [
            '---', 'type: note', '---', '',
            '# Heading', '',
            '```js', 'const x = 1;', '```', '',
            '| a | b |', '| --- | --- |', '| 1 | 2 |', '',
            '> quoted words', '',
            long, '',
        ].join('\n'),
    });
    const prose = firstProse(n.content);
    assert.equal(prose, long);
    const r = resolveMentions('@note', { note: n });
    const summaryLine = r.agentText.split('\n').find((l) => l.startsWith('summary: '));
    assert.ok(summaryLine);
    const value = summaryLine.slice('summary: '.length);
    assert.equal(value.length, 200);
    assert.ok(value.startsWith('PPPP'));
    assert.ok(!r.agentText.includes('const x = 1'), 'fenced code skipped');
    assert.ok(!r.agentText.includes('quoted words'), 'quote skipped');
    assert.ok(!r.agentText.includes('| a | b |'), 'table skipped');
    assert.ok(!r.agentText.includes('# Heading'), 'heading skipped');
});

// ④ frontmatter fields rendered; missing → `-`
testCase('frontmatter-fields-and-missing-dashes', () => {
    const full = note({
        frontmatter: {
            type: 'note', status: 'active', date: '2026-10-22',
            tags: ['agent', 'obsidian'], topics: ['SmartPi'],
        },
    });
    const card = renderNoteCard(full);
    assert.ok(card.includes('type=note'));
    assert.ok(card.includes('status=active'));
    assert.ok(card.includes('date=2026-10-22'));
    assert.ok(card.includes('tags=agent, obsidian'));
    assert.ok(card.includes('topics=SmartPi'));

    const bare = renderNoteCard(note({ frontmatter: {} }));
    for (const field of ['type', 'status', 'date', 'tags', 'topics']) {
        assert.ok(bare.includes(`${field}=-`), `${field} missing → dash`);
    }
});

// ⑤ @note:full carries the body + mode="full"
testCase('note-full-mode-carries-body', () => {
    const n = note({ content: 'BODY-LINE-1\nBODY-LINE-2\n' });
    const r = resolveMentions('read @note:full please', { note: n });
    assert.ok(r.agentText.includes('mode="full"'));
    assert.ok(r.agentText.includes('BODY-LINE-1'));
    assert.ok(r.agentText.includes('BODY-LINE-2'));
    assert.equal(fullBody(r.agentText), n.content);
});

// ⑥ 20k @note:full: sentinel present, no truncation, exact length
testCase('note-full-20k-not-truncated', () => {
    const content = 'A'.repeat(20000) + '\nFINAL-UNIQUE-SENTINEL-20K\n';
    const n = note({ content });
    const r = resolveMentions('@note:full', { note: n });
    assert.ok(r.agentText.includes('FINAL-UNIQUE-SENTINEL-20K'));
    assert.ok(!r.agentText.includes('truncated'));
    assert.equal(fullBody(r.agentText).length, content.length);
    assert.equal(fullBody(r.agentText), content);
});

// ⑦ $& / $' / $1 preserved; no prompt-tail duplication / @note re-injection
testCase('dollar-patterns-preserved-no-tail-duplication', () => {
    const content = 'cost is $& and tail $\' and group $1 here\n';
    const n = note({ content });
    const prompt = 'summarize @note:full TAIL-MARKER';
    const r = resolveMentions(prompt, { note: n });
    assert.ok(r.agentText.includes(content), 'body preserved verbatim');
    assert.ok(r.agentText.includes('cost is $& and tail $\' and group $1 here'));
    assert.equal(r.agentText.indexOf('@note'), -1, 'token must be replaced, not re-injected');
    // Old String.replace(re, string) with `$'` duplicated everything after
    // the match (i.e. " TAIL-MARKER") into the injected content.
    const tailCount = r.agentText.split('TAIL-MARKER').length - 1;
    assert.equal(tailCount, 1, 'prompt tail must appear exactly once');
    assert.ok(r.agentText.endsWith(' TAIL-MARKER'));
});

// ⑧ duplicate @note → one card + same-note link (no repeated body)
testCase('duplicate-note-expands-once', () => {
    const n = note({
        path: 'Tech/big.md',
        content: '---\nsummary: S\n---\nDUPLICATED-BODY\n',
        frontmatter: { summary: 'S' },
    });
    const r = resolveMentions('@note then again @note', { note: n });
    assert.equal(r.agentText.split('<note-ref').length - 1, 1, 'one card');
    assert.ok(r.agentText.includes('[[Tech/big.md]] (same note as above)'));
    assert.equal(r.agentText.split('DUPLICATED-BODY').length - 1, 0, 'card has no body');
});

// ⑨ token boundaries
testCase('token-boundaries', () => {
    const n = note();
    const plain = (p) => resolveMentions(p, { note: n });
    for (const p of ['@notes', '@note.md', 'foo@note', '@note:outline']) {
        const r = plain(`keep ${p} here`);
        assert.equal(r.agentText, `keep ${p} here`, `${p} must not match`);
        assert.equal(r.usedNote, false, `${p} must not consume note`);
    }
    const full = plain('@note:full');
    assert.ok(full.agentText.includes('mode="full"'));
    assert.equal(full.usedNote, true);
    const upper = plain('@NOTE');
    assert.ok(upper.agentText.includes('<note-ref'));
    assert.equal(hasNoteMention('@notes'), false);
    assert.equal(hasNoteMention('foo@note'), false);
    assert.equal(hasNoteMention('@note:full'), true);
});

// ⑩ @clipboard: full text + marker + display
testCase('clipboard-full-text-and-marker', () => {
    const text = 'line one\nline two\n';
    const r = resolveMentions('@clipboard summarize', { clipboard: text });
    assert.ok(r.agentText.includes('<clipboard chars="18">'));
    assert.equal(clipboardBody(r.agentText), text);
    assert.equal(r.displayText, '📋 clipboard summarize');
    assert.equal(r.usedClipboard, true);
});

// ⑪ 20k clipboard: sentinel, no truncation, exact length
testCase('clipboard-20k-not-truncated', () => {
    const text = 'B'.repeat(20000) + '\nFINAL-CLIP-SENTINEL-20K\n';
    const r = resolveMentions('@clipboard', { clipboard: text });
    assert.ok(r.agentText.includes('FINAL-CLIP-SENTINEL-20K'));
    assert.ok(!r.agentText.includes('truncated'));
    assert.equal(clipboardBody(r.agentText).length, text.length);
    assert.equal(clipboardBody(r.agentText), text);
});

// ⑫ clipboard $& / $' preserved
testCase('clipboard-dollar-patterns-preserved', () => {
    const text = 'clip has $& and $\' and $1\n';
    const r = resolveMentions('@clipboard TAIL', { clipboard: text });
    assert.equal(clipboardBody(r.agentText), text);
    assert.equal(r.agentText.split('TAIL').length - 1, 1);
});

// ⑬ @note inside injected body is not expanded (single scan)
testCase('injected-body-not-rescanned', () => {
    const body = 'this body says @note and @clipboard but must stay literal\n';
    const n = note({ content: body });
    const r = resolveMentions('@note:full', { note: n, clipboard: 'CLIP' });
    assert.equal(fullBody(r.agentText), body);
    assert.equal(r.agentText.split('<note ').length - 1, 1, 'no second note expansion');
    assert.ok(!r.agentText.includes('<clipboard'));
    assert.ok(!r.agentText.includes('<note-ref'));
});

// ⑭ note + clipboard in one prompt
testCase('note-and-clipboard-together', () => {
    const n = note({ basename: 'alpha', content: '---\nsummary: S\n---\nbody\n', frontmatter: { summary: 'S' } });
    const r = resolveMentions('@note versus @clipboard', { note: n, clipboard: 'CLIP-BODY' });
    assert.ok(r.agentText.includes('<note-ref'));
    assert.ok(r.agentText.includes('<clipboard chars="9">'));
    assert.ok(r.displayText.includes('📄 alpha'));
    assert.ok(r.displayText.includes('📋 clipboard'));
    assert.equal(r.usedNote, true);
    assert.equal(r.usedClipboard, true);
});

// ⑮ empty note: no crash, chars="0", summary dash
testCase('empty-note', () => {
    const n = note({ content: '', frontmatter: {} });
    const r = resolveMentions('@note', { note: n });
    assert.ok(r.agentText.includes('chars="0"'));
    assert.ok(r.agentText.includes('summary: -'));
    assert.ok(!r.displayText.includes('UNIQUE-BODY'));
});

// ⑯ display/send separation
testCase('display-vs-agent-text', () => {
    const n = note({ basename: 'quarterly', content: '---\nsummary: Q3\n---\nSECRET-BODY-TEXT\n', frontmatter: { summary: 'Q3' } });
    const r = resolveMentions('@note 帮我看看', { note: n });
    assert.ok(r.displayText.includes('📄 quarterly'));
    assert.ok(!r.displayText.includes('SECRET-BODY-TEXT'));
    assert.ok(!r.displayText.includes('<note-ref'));
    assert.ok(r.agentText.includes('<note-ref'));
    assert.ok(!r.agentText.includes('SECRET-BODY-TEXT'));
});

// Extra: no mention → both texts untouched
testCase('no-mention-passthrough', () => {
    const prompt = 'plain prompt with $& and @notes';
    const r = resolveMentions(prompt, { note: note(), clipboard: 'x' });
    assert.equal(r.agentText, prompt);
    assert.equal(r.displayText, prompt);
    assert.equal(r.usedNote, false);
    assert.equal(r.usedClipboard, false);
});

// Extra: frontmatter summary array → text, still capped
testCase('frontmatter-summary-array', () => {
    const n = note({ frontmatter: { summary: ['part one', 'part two'] } });
    const r = resolveMentions('@note', { note: n });
    assert.ok(r.agentText.includes('summary: part one, part two'));
});

// Extra: mention helpers
testCase('mention-helpers', () => {
    assert.equal(hasNoteMention('@clipboard only'), false);
    assert.equal(hasClipboardMention('@note only'), false);
    assert.equal(hasClipboardMention('@clipboard'), true);
    assert.equal(hasClipboardMention('@clipboards'), false);
});

console.log(`cases=${count}`);
if (failures > 0) {
    console.log(`FAILURES=${failures}`);
    process.exit(1);
}
console.log('ALL PASS');
