"""Read frozen artifacts; create new analysis only. Run from repository root."""
import hashlib
import json
import pathlib

root = pathlib.Path.cwd()
out = root / 'docs/reviews/evidence/step1.7a-rss-investigation'
target = out / 'analysis.json'
assert not target.exists(), 'Never overwrite an existing investigation measurement'
M = 1024 ** 2

def projected(sample):
    keys = ['elapsedMs', 'rss', 'heapUsed', 'sockets', 'queue', 'heldAllocations', 'allocated',
            'reservations', 'reservationWorkers', 'commands', 'engineTasks', 'runtimeTimers',
            'pendingRequests', 'clientAckCallbacks', 'candidateStatements', 'passes']
    return {key: sample[key] for key in keys}

traces = []
for version in ['step1.7a-offline', 'step1.7a-offline-v2']:
    for tier in [10, 50, 100, 250]:
        source = root / 'docs/reviews/evidence' / version / f'tier-{tier}.json'
        data = json.loads(source.read_text())
        samples = data['samples']
        phases = {p['phase']: p for p in data['phases']}
        warm_start = phases['warmup']['startedMs']
        warm_end = warm_start + phases['warmup']['actualMs']
        steady_start = phases['steady']['startedMs']
        steady_end = steady_start + phases['steady']['actualMs']
        churn_start = phases.get('churn', {}).get('startedMs')
        churn_end = churn_start + phases['churn']['actualMs'] if churn_start is not None else None

        def phase(s):
            t = s['elapsedMs']
            if t < warm_start:
                return 'ramp'
            if t <= warm_end:
                return 'warmup'
            if t < steady_start:
                return 'controlled-scenarios'
            if t <= steady_end:
                return 'steady'
            if churn_start is not None and churn_start <= t <= churn_end:
                return 'churn'
            return 'cleanup-or-phase-boundary'

        groups = {}
        for s in samples:
            groups.setdefault(phase(s), []).append(s)
        phase_summary = {name: {'n': len(rows), 'rssMin': min(s['rss'] for s in rows),
                                       'rssMax': max(s['rss'] for s in rows),
                                       'heapMin': min(s['heapUsed'] for s in rows),
                                       'heapMax': max(s['heapUsed'] for s in rows),
                                       'first': projected(rows[0]), 'last': projected(rows[-1])}
                         for name, rows in groups.items()}
        before = [s for s in samples if s['elapsedMs'] <= warm_end]
        peak = max(before, key=lambda s: s['rss'])
        after_peak = [s for s in before if s['elapsedMs'] >= peak['elapsedMs']]
        trough = min(after_peak, key=lambda s: s['rss'])
        post = [s for s in samples if s['elapsedMs'] >= warm_end]
        deltas = [{
            'fromMs': a['elapsedMs'], 'toMs': b['elapsedMs'], 'rssDelta': b['rss'] - a['rss'],
            'heapDelta': b['heapUsed'] - a['heapUsed'], 'from': projected(a), 'to': projected(b)
        } for a, b in zip(samples, samples[1:])]
        baseline = data['resources']['postWarmupRSS']
        after = data['resources']['afterCleanup']
        r = {'version': version, 'tier': tier, 'verdict': data['verdict'], 'errorCode': data['errorCode'],
             'sourceSha256': hashlib.sha256(source.read_bytes()).hexdigest(), 'source': source.relative_to(root).as_posix(),
             'phases': data['phases'], 'baselineRSS': baseline, 'baselineTimeDerivedMs': warm_end,
             'baselineHeap': 'UNKNOWN: only RSS captured at the exact baseline instant',
             'preWarmEndPeak': projected(peak), 'troughAfterThatPeakBeforeWarmEnd': projected(trough),
             'nearestSampleBeforeBaseline': projected(before[-1]),
             'nearestSampleAfterBaseline': projected(post[0]),
             'wholeRunPeak': projected(max(samples, key=lambda s: s['rss'])),
             'postWarmupPeak': projected(max(post, key=lambda s: s['rss'])),
             'postWarmupPeakGrowth': max(s['rss'] for s in post) - baseline,
             'finalPeriodicSample': projected(samples[-1]), 'finalPeriodicSamplePhase': phase(samples[-1]),
             'afterCleanup': after, 'afterMinusFinalRSS': after['rss'] - samples[-1]['rss'],
             'afterMinusFinalHeap': after['heapUsed'] - samples[-1]['heapUsed'],
             'phaseSummary': phase_summary,
             'largestAdjacentRSSDecreases': sorted(deltas, key=lambda d: d['rssDelta'])[:3],
             'largestAdjacentHeapDecreases': sorted(deltas, key=lambda d: d['heapDelta'])[:3],
             'retainedObservationCounts': {'periodicSamples': len(samples), 'modelStatements': sum(data['modelOperations'].values()),
                                           'transactionsBegun': data['modelTransactions']['begin'], 'acknowledgements': data['ackLatencyMs']['n'],
                                           'searchObservations': sum(q['n'] for q in data['queueMs'].values()),
                                           'reservationObservations': data['attemptedPairings'],
                                           'responseRecords': len(data.get('responseDiagnostics', {}).get('responses', [])),
                                           'recoveryCaptures': data.get('recoveryBacklog', {}).get('observations', 'NOT IN ORIGINAL OBSERVER'),
                                           'reconnects': data['reconnects']},
             'cleanup': data['cleanup'],
             'historicallyMissingFields': ['heapTotal', 'external', 'arrayBuffers', 'V8 heap spaces/physical capacity',
                                          'GC events', 'Windows private committed bytes/working-set composition',
                                          'exact simultaneous heap at baseline', 'socket/connection/allocation retained-object sizes']}
        traces.append(r)

micro = []
for source in sorted(out.glob('*.json')):
    if source.name in ['microbenchmark-run.json']:
        continue
    data = json.loads(source.read_text())
    if data.get('diagnostic') != 'step1.7a-rss':
        continue
    first, last = data['samples'][0], data['samples'][-1]
    micro.append({'mode': data['mode'], 'operations': data['operations'], 'workloadMs': data['workloadMs'],
                  'naturalGC': data['naturalGC'], 'extra': data['extra'],
                  'start': {k: first[k] for k in ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'totalPhysicalHeap']},
                  'finalPassiveIdle': {k: last[k] for k in ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'totalPhysicalHeap']},
                  'observedPeaks': {k: max(s[k] for s in data['samples']) for k in ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'totalPhysicalHeap']},
                  'finalMinusStart': {k: last[k] - first[k] for k in ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'totalPhysicalHeap']}})

result = {'version': 1, 'reportDate': '2026-12-09', 'timezone': 'Asia/Calcutta',
          'traces': traces, 'microbenchmarks': micro,
          'claimLimits': 'Adjacent RSS/heap falls do not identify GC or OS actions without historical event data. RSS minus heapUsed is not external memory. arrayBuffers is included in external, not an extra disjoint category. Microbenchmarks are not a paired acceptance run or a lifetime leak proof.'}
target.write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'frozenTracesAnalyzed': len(traces), 'microbenchmarks': len(micro), 'analysisCreated': True}))
for r in traces:
    if r['tier'] != 250:
        continue
    print(json.dumps({'version': r['version'], 'baselineMiB': r['baselineRSS'] / M,
                      'prePeak': {k: r['preWarmEndPeak'][k] / (M if k in ['rss', 'heapUsed'] else 1000) for k in ['elapsedMs', 'rss', 'heapUsed']},
                      'trough': {k: r['troughAfterThatPeakBeforeWarmEnd'][k] / (M if k in ['rss', 'heapUsed'] else 1000) for k in ['elapsedMs', 'rss', 'heapUsed']},
                      'lastPhase': r['finalPeriodicSamplePhase'], 'afterMinusFinalRSSMiB': r['afterMinusFinalRSS'] / M,
                      'afterMinusFinalHeapMiB': r['afterMinusFinalHeap'] / M,
                      'largestAdjacentRSSDropMiB': r['largestAdjacentRSSDecreases'][0]['rssDelta'] / M,
                      'largestAdjacentRSSDropHeapMiB': r['largestAdjacentRSSDecreases'][0]['heapDelta'] / M}))
