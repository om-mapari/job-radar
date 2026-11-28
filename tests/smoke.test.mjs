import assert from 'node:assert/strict';

assert.equal(typeof process.versions.node, 'string');
assert.ok(Number(process.versions.node.split('.')[0]) >= 22, 'Node 22+ required');
console.log('smoke ok');
