#!/usr/bin/env node
/**
 * session-artifacts-store-test.mjs — deterministic harness for
 * SessionStore.addSessionArtifacts (task card 历史会话保留产出清单, 验收 3).
 *
 * Repo tradition: no test framework — `npm run build` + script harnesses.
 * The plugin is faked in-memory (settings + saveSettings counter); nothing
 * touches data.json, the vault, or Obsidian.
 *
 * Asserts the card's contract:
 * ① written paths land under meta[sessionId].artifacts
 * ② empty list leaves NO bare entry (fresh id: never created; artifacts-only
 *    id: deleted outright)
 * ③ pinned survives an empty write — only the paths go
 * ④ title and artifacts coexist without clobbering each other (and the
 *    title/pin cleanup paths never drop an entry that still owns artifacts)
 * ⑤ union/dedupe/cap behave as mergeArtifactLists promises through the store
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpi-storeartifacts-'));
const entry = path.join(tmp, 'entry.ts');
fs.writeFileSync(entry,
    `export * from ${JSON.stringify(path.join(ROOT, 'src', 'sessions', 'SessionStore.ts'))};\n`);
const bundlePath = path.join(tmp, 'SessionStore.cjs');
await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundlePath,
    logLevel: 'silent',
});
const { SessionStore } = createRequire(bundlePath)(bundlePath);

let passed = 0;
let failed = 0;
const results = [];
function check(name, cond, detail) {
    if (cond) { passed++; results.push(`PASS ${name}`); }
    else { failed++; results.push(`FAIL ${name}${detail !== undefined ? ' — got: ' + JSON.stringify(detail) : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function fakePlugin() {
    const plugin = {
        settings: { conversations: { meta: {}, lastActive: {} } },
        saves: 0,
        saveSettings() { plugin.saves++; return Promise.resolve(); },
    };
    return plugin;
}

// ① write → paths stored, persisted via plugin.saveSettings()
{
    const plugin = fakePlugin();
    const store = new SessionStore(plugin);
    await store.addSessionArtifacts('sess-1', ['AgentOutputs/a.md', 'plan.md']);
    check('write-paths', eq(plugin.settings.conversations.meta['sess-1'].artifacts,
        ['AgentOutputs/a.md', 'plan.md']));
    check('persist-via-saveSettings', plugin.saves === 1, plugin.saves);
}

// ② empty list: never creates an entry; a stale BARE artifacts entry (a state
// only reachable from foreign/hand-edited data.json — the API itself never
// writes an empty list) is removed outright. And a no-output run must never
// wipe a conversation's existing list (union semantics).
{
    const plugin = fakePlugin();
    const store = new SessionStore(plugin);
    await store.addSessionArtifacts('ghost', []);
    check('empty-never-creates', !('ghost' in plugin.settings.conversations.meta));
    plugin.settings.conversations.meta['bare'] = { artifacts: [] };
    await store.addSessionArtifacts('bare', []);
    check('empty-removes-bare-entry', !('bare' in plugin.settings.conversations.meta),
        plugin.settings.conversations.meta);
    await store.addSessionArtifacts('sess-2', ['x.md']);
    await store.addSessionArtifacts('sess-2', []);
    check('empty-write-keeps-union',
        eq(plugin.settings.conversations.meta['sess-2']?.artifacts, ['x.md']));
}

// ③ pinned + empty write → only the (empty) paths field cleared, pinned survives
{
    const plugin = fakePlugin();
    const store = new SessionStore(plugin);
    plugin.settings.conversations.meta['sess-3'] = { pinned: true, artifacts: [] };
    await store.addSessionArtifacts('sess-3', []);
    const meta = plugin.settings.conversations.meta['sess-3'];
    check('pinned-survives-empty',
        !!meta && meta.pinned === true && meta.artifacts === undefined, meta);
}

// ④ title coexists with artifacts, neither clobbers the other
{
    const plugin = fakePlugin();
    const store = new SessionStore(plugin);
    await store.addSessionArtifacts('sess-4', ['a.md']);
    await store.setTitle('sess-4', '我的标题');
    await store.addSessionArtifacts('sess-4', ['b.md']);
    const meta = plugin.settings.conversations.meta['sess-4'];
    check('title-and-artifacts-coexist',
        meta && meta.title === '我的标题' && eq(meta.artifacts, ['a.md', 'b.md']), meta);
    await store.setTitle('sess-4', null);
    check('clear-title-keeps-artifacts-entry',
        !!plugin.settings.conversations.meta['sess-4']?.artifacts);
    await store.togglePin('sess-4');
    await store.setTitle('sess-4', 'T');
    await store.togglePin('sess-4'); // unpin while artifacts live → entry must stay
    check('unpin-keeps-artifacts-entry',
        !!plugin.settings.conversations.meta['sess-4']?.artifacts);
}

// ⑤ union through the store: append order, re-add dedupe, cap keeps the newest
{
    const plugin = fakePlugin();
    const store = new SessionStore(plugin);
    for (let i = 0; i < 40; i++) await store.addSessionArtifacts('sess-5', [`AgentOutputs/f${i}.md`]);
    const arts = plugin.settings.conversations.meta['sess-5'].artifacts;
    check('store-union-order', arts.length === 40 && arts[0] === 'AgentOutputs/f0.md'
        && arts[39] === 'AgentOutputs/f39.md', arts.length);
    await store.addSessionArtifacts('sess-5', ['AgentOutputs/f0.md', 'AgentOutputs/f40.md']);
    const arts2 = plugin.settings.conversations.meta['sess-5'].artifacts;
    check('store-readd-dedupes', arts2.length === 41 && arts2[0] === 'AgentOutputs/f0.md'
        && arts2[40] === 'AgentOutputs/f40.md', arts2.length);
    await store.addSessionArtifacts('sess-5',
        Array.from({ length: 20 }, (_, i) => `AgentOutputs/g${i}.md`));
    const arts3 = plugin.settings.conversations.meta['sess-5'].artifacts;
    check('store-cap-50-keeps-recent', arts3.length === 50
        && arts3[arts3.length - 1] === 'AgentOutputs/g19.md'
        && !arts3.includes('AgentOutputs/f0.md'), arts3.length);
}

console.log(results.join('\n'));
console.log(`cases=${passed + failed} passed=${passed} failed=${failed}`);
console.log(failed === 0 ? 'ALL PASS' : 'SOME FAIL');
process.exit(failed === 0 ? 0 : 1);
