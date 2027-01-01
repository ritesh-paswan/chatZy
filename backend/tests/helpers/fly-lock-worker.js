import fs from 'node:fs';
import { acquireDeployLock } from '../../scripts/deploy-fly-single.mjs';

const payloadArg = process.argv[2];
if (!payloadArg) {
  process.exit(2);
}

const cfg = JSON.parse(payloadArg);

function emit(obj) {
  fs.writeSync(1, `${JSON.stringify(obj)}\n`);
}

function waitUntilMs(timeoutMs = 15000) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, timeoutMs);
}

try {
  if (cfg.mode === 'sleep') {
    await new Promise(resolve => setTimeout(resolve, cfg.ms || 5000));
    process.exit(0);
  }

  if (cfg.mode === 'acquire-and-hold' || cfg.mode === 'break-and-hold') {
    // Optional barrier file polling so two spawned processes enter acquireDeployLock closely together.
    if (cfg.goFile) {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(cfg.goFile) && Date.now() < deadline) {
        waitUntilMs(5);
      }
    }

    const handle = acquireDeployLock(cfg.lockDir, cfg.app, {
      breakStaleLock: cfg.mode === 'break-and-hold',
      confirmRemoteLockDead: cfg.confirmRemoteLockDead || '',
      recoverOpLock: cfg.recoverOpLock || '',
      lockId: cfg.lockId,
      hooks: cfg.pauseInOpMutex
        ? {
            onBreakMutexAcquired(info) {
              emit({ event: 'in-op-mutex', opMutexPath: info.opMutexPath, opId: `break-${cfg.lockId}` });
              waitUntilMs(cfg.pauseMs || 30000);
            }
          }
        : cfg.pauseBeforeReleaseUnlink
          ? {
              onBeforeReleaseUnlink(info) {
                emit({ event: 'in-release-unlink', lockPath: info.lockPath, opMutexPath: info.opMutexPath, lockId: info.lockId });
                if (cfg.releaseGoFile) {
                  const deadline = Date.now() + (cfg.pauseMs || 15000);
                  while (!fs.existsSync(cfg.releaseGoFile) && Date.now() < deadline) {
                    waitUntilMs(5);
                  }
                } else {
                  waitUntilMs(cfg.pauseMs || 30000);
                }
              }
            }
          : null
    });

    emit({ event: 'acquired', pid: process.pid, lockId: handle.lockId, lockPath: handle.lockPath, opMutexPath: handle.opMutexPath });

    if (cfg.autoReleaseAfterMs !== undefined) {
      await new Promise(resolve => setTimeout(resolve, cfg.autoReleaseAfterMs));
      const rel = handle.release();
      emit({ event: 'released', release: rel });
      process.exit(0);
    }

    process.stdin.setEncoding('utf8');
    let lineBuf = '';
    process.stdin.on('data', chunk => {
      lineBuf += chunk;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const cmd of lines) {
        if (cmd === 'RELEASE') {
          const rel = handle.release();
          emit({ event: 'released', release: rel });
          process.exit(rel.released ? 0 : 1);
        } else if (cmd === 'EXIT_WITHOUT_RELEASE') {
          emit({ event: 'abandoned', pid: process.pid, lockId: handle.lockId });
          process.exit(0);
        }
      }
    });
  } else {
    throw new Error(`Unknown worker mode: ${cfg.mode}`);
  }
} catch (err) {
  emit({
    event: 'error',
    pid: process.pid,
    code: err?.code || 'ERR_UNKNOWN',
    message: err?.message || String(err)
  });
  process.exit(1);
}
