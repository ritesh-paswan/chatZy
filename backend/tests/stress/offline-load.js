import net from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

// Enforce isolation even if this opt-in driver is invoked without the private
// verification runner. Test credentials never come from the real environment.
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  const options = normalized[0] ?? {};
  if (!options.path && options.host && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(options.host))) throw new Error('OFFLINE_EXTERNAL_CONNECTION_FORBIDDEN');
  return originalConnect.apply(this, args);
};

if (process.env.CHATZY_OFFLINE_STRESS !== '1') throw new Error('Set CHATZY_OFFLINE_STRESS=1 to opt in to the bounded offline run.');
if (['CHATZY_INTEGRATION', 'CHATZY_FOUNDATION_INTEGRATION', 'CHATZY_LATENCY_DIAGNOSTIC'].some(key => process.env[key] === '1')) throw new Error('Live gates must be disabled.');
const count = Number(process.argv[2]);
if (![10, 50, 100, 250].includes(count)) throw new Error('Only the four approved tiers are supported.');
if ((await fs.readdir(os.tmpdir())).some(name => /^chatzy-(?:auth|foundation|step17a)-fixtures-.*\.json$/.test(name))) throw new Error('Unresolved recovery manifest; stop before fixture creation.');
const evidence = path.resolve(process.argv[3] ?? '');
if (!process.argv[3]) throw new Error('An explicit evidence directory is required.');
await fs.mkdir(evidence, { recursive: true });
const target = path.join(evidence, `tier-${count}.json`);
try { await fs.access(target); throw new Error('Existing tier evidence must never be overwritten or retried silently.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
let previousEvidencePath = null;
let expectedSha256 = null;
for (const arg of process.argv.slice(4)) {
  if (arg.startsWith('--previous-evidence=')) {
    previousEvidencePath = arg.slice('--previous-evidence='.length);
    if (!previousEvidencePath) throw new Error('Missing --previous-evidence path.');
  } else if (arg.startsWith('--previous-sha256=')) {
    expectedSha256 = arg.slice('--previous-sha256='.length);
    if (!expectedSha256) throw new Error('Missing --previous-sha256 hash.');
  } else {
    throw new Error(`Unsupported offline-load argument: ${arg}`);
  }
}
const { measureSerializationBoundary, captureMemoryBoundary, verifyPrerequisiteEvidence } = await import('../helpers/stress-observer.js');
const prerequisite = await verifyPrerequisiteEvidence({ count, evidenceDir: evidence, previousEvidencePath, expectedSha256 });
const { runTier, closeUnusedPool } = await import('../helpers/offline-stress.js');
await closeUnusedPool();
const driverStartMs = performance.now();
const result = await runTier({ count, seed: 0x170a0000 + count, progress: item => console.log(JSON.stringify(item)) });
const { serializedText, serializedBytes, serializationCompletion } = measureSerializationBoundary(result, { startAtMs: driverStartMs });
await fs.writeFile(target, serializedText, { flag: 'wx' });
const postWriteBoundary = captureMemoryBoundary('postWriteCompletion', {
  startAtMs: driverStartMs,
  details: { serializedBytes }
});
const boundaryTarget = path.join(evidence, `tier-${count}-serialization.json`);
await fs.writeFile(boundaryTarget, JSON.stringify({
  tier: count,
  serializedBytes,
  prerequisiteProvenance: prerequisite.provenance,
  serializationCompletion,
  postWriteCompletion: postWriteBoundary
}, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ tier: count, verdict: result.verdict, errorCode: result.errorCode, matches: result.successfulMatches, cleanup: result.cleanup, prerequisiteProvenance: prerequisite.provenance, serializedBytes, serializationCompletion: serializationCompletion.memory }));
process.exitCode = result.verdict === 'PASS' ? 0 : 1;
