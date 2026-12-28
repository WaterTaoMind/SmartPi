#!/usr/bin/env node
/**
 * briefer-settings-test.mjs — four fields, defaults, persistence, disable (验收 7).
 *
 * Asserts:
 * - exactly four user-facing fields: enabled / summaryModel / decisionModel /
 *   fallbackModel (no advanced knobs)
 * - the host requires opt-in before using a second model
 * - partial/legacy/invalid input normalizes to a complete object
 * - a JSON round-trip persists every field
 * - disable stops NEW generation, keeps existing cards visible and read-only
 * - model pools are slot → fallback (no surprise third model)
 *
 * exit 0 only when every assertion passes.
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-briefer-settings-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(ROOT, 'src', 'briefer', 'core', 'index.ts'))};\n` +
    `export { DEFAULT_SETTINGS } from ${JSON.stringify(path.join(ROOT, 'src', 'core', 'types.ts'))};\n`);
const outfile = path.join(tmp, 'briefer.cjs');
await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'silent', target: 'node16' });
const core = require(outfile);

const failures = [];
function check(name, fn) {
    try { fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
}

const D = core.DEFAULT_BRIEFER_SETTINGS;
const GEMINI = 'gemini-3-8-flash';

check('exactly four fields', () => {
    assert.deepEqual(Object.keys(D).sort(), ['decisionModel', 'enabled', 'fallbackModel', 'summaryModel']);
});
check('a new vault does not opt into model calls or vault trust', () => {
    const host = core.DEFAULT_SETTINGS;
    assert.equal(core.shouldGenerateCard(host.briefer, 'c', 'm'), false);
    assert.equal(host.brieferMermaidTrust, false);
    assert.equal(host.piModeConfig.attachCurrentNote, false);
    assert.equal(host.piModeConfig.autoApproveProjectTrust, false);
});
check('standalone engine defaults', () => {
    assert.equal(D.enabled, true);
    assert.equal(D.summaryModel, GEMINI);
    assert.equal(D.decisionModel, GEMINI);
    assert.equal(D.fallbackModel, 'agnes-2.5-flash');
});
check('partial input fills every missing field', () => {
    const s = core.normalizeBrieferSettings({ enabled: false });
    assert.deepEqual(s, {
        enabled: false,
        summaryModel: GEMINI,
        decisionModel: GEMINI,
        fallbackModel: 'agnes-2.5-flash',
    });
});
check('empty/invalid values fall back to defaults', () => {
    const s = core.normalizeBrieferSettings({ summaryModel: '   ', decisionModel: 42, fallbackModel: null });
    assert.equal(s.summaryModel, GEMINI);
    assert.equal(s.decisionModel, GEMINI);
    assert.equal(s.fallbackModel, 'agnes-2.5-flash');
});
check('null/undefined input returns the defaults', () => {
    assert.deepEqual(core.normalizeBrieferSettings(null), D);
    assert.deepEqual(core.normalizeBrieferSettings(undefined), D);
});
check('values are trimmed', () => {
    const s = core.normalizeBrieferSettings({ summaryModel: '  model-a  ' });
    assert.equal(s.summaryModel, 'model-a');
});
check('JSON round-trip persists every field', () => {
    const saved = core.normalizeBrieferSettings({
        enabled: false,
        summaryModel: 'sum',
        decisionModel: 'dec',
        fallbackModel: 'fb',
    });
    const restored = core.normalizeBrieferSettings(JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(restored, saved);
});
check('model pool = slot → fallback (deduped)', () => {
    assert.deepEqual(core.modelPool('sum', 'fb'), ['sum', 'fb']);
    assert.deepEqual(core.modelPool('same', 'same'), ['same']);
    assert.deepEqual(core.modelPool('', 'fb'), ['fb']);
});
check('disable stops new generation', () => {
    const disabled = { ...D, enabled: false };
    assert.equal(core.shouldGenerateCard(disabled, 'conv', 'm1'), false);
    assert.equal(core.shouldGenerateCard(D, 'conv', 'm1'), true);
    assert.equal(core.shouldGenerateCard(D, null, 'm1'), false);
    assert.equal(core.shouldGenerateCard(D, 'conv', null), false);
});
check('disable keeps existing cards visible but read-only', () => {
    const cards = [1, 2].map((n) => ({
        turnIndex: n,
        conversationId: 'conv',
        messageId: `m${n}`,
        summary: `摘要 ${n}。`,
        diagram: null,
        explanation: { position: 'p', tradeoff: 't', ranking: 'r' },
        suggestions: [{ id: 's1', text: 'a', kind: 'reply' }, { id: 's2', text: 'b', kind: 'reply' }],
        decisionPending: false,
        fallback: false,
        createdAt: n,
        summaryAt: n,
        decisionAt: n,
    }));
    const models = core.buildVisibleCardModels(cards, {
        allowNone: true,
        disableChips: true,
        forceReadOnly: true,
    });
    assert.equal(models.length, 2);
    assert.ok(models.every((m) => m.readOnly));
    assert.ok(models.every((m) => m.suggestions.every((c) => c.disabled)));
});
check('saving new model slots changes the engine pools (next turn uses them)', () => {
    const store = {
        async read() { return null; }, async write() {}, async appendEvent() {}, async listConversationIds() { return []; },
    };
    const runner = { async complete(req) { return { text: '{}', model: req.model, conversationId: null }; } };
    const engine = new core.BrieferEngine({
        store, runner, config: {},
        settings: { enabled: true, summaryModel: 'old-s', decisionModel: 'old-d', fallbackModel: 'fb' },
    });
    assert.deepEqual(engine.getModelPools(), { turn: ['old-s', 'fb'], decision: ['old-d', 'fb'] });
    engine.setSettings({ enabled: true, summaryModel: 'new-s', decisionModel: 'new-d', fallbackModel: 'new-fb' });
    assert.deepEqual(engine.getModelPools(), { turn: ['new-s', 'new-fb'], decision: ['new-d', 'new-fb'] });
});
check('SettingsTab exposes the four Briefer model controls + Render2 trust switch', () => {
    // Render2 (2026-12-09) adds one host-level control ("Mermaid 图表渲染");
    // the BrieferSettings OBJECT is still exactly four fields (asserted above).
    const source = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'SettingsTab.ts'), 'utf8');
    const section = source.slice(source.indexOf("text: 'Briefer'"));
    const names = [...section.matchAll(/setName\('([^']+)'\)/g)].map((m) => m[1]);
    assert.deepEqual(names, ['Enable Briefer', 'Mermaid 图表渲染', 'Summary Model', 'Decision Model', 'Fallback Model']);
});

if (failures.length > 0) {
    for (const failure of failures) console.error('FAIL', failure);
    console.log('FAIL');
    process.exit(1);
}
console.log(JSON.stringify({
    ok: true,
    fields: Object.keys(D),
    defaults: D,
    pool: core.modelPool('sum', 'fb'),
    disabledGenerates: core.shouldGenerateCard({ ...D, enabled: false }, 'conv', 'm1'),
}));
console.log('ALL PASS');
process.exit(0);