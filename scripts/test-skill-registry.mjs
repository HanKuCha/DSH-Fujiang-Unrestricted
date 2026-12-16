import assert from 'node:assert/strict';
import { countReaTools } from '../payload/dsh-ws-helper-preset/upstream/lib/skills.js';

const rea = [
  { name: 'mcp__fujiang_rea__analyze_binary' },
  { name: 'mcp__fujiang_rea__inspect_artifact' },
];
const unrelated = [{ name: 'mcp__other__tool' }, { name: 'read' }];

assert.equal(countReaTools({ getAll: () => [...rea, ...unrelated], schemas: () => { throw new Error('legacy method should not win'); } }), 2);
assert.equal(countReaTools({ schemas: () => [...rea, ...unrelated] }), 2);
assert.equal(countReaTools({}), 0);
assert.equal(countReaTools({ getAll: () => { throw new Error('registry unavailable'); } }), 0);

console.log('SKILL_REGISTRY_PASS: DSH 0.3 getAll, legacy schemas fallback, filtering and errors');
