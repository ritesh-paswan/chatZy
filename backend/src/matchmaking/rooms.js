import { currentDeadline } from './deadline.js';
import { FoundationError, UUID, uuid } from './validation.js';

const invalidConfig = () => new FoundationError('ROOM_CONFIGURATION_INVALID', 500);
const unavailable = (code = 'SERVICE_UNAVAILABLE', status = 503) => new FoundationError(code, status);
const isNonEmptyString = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max;

// Private Socket.IO match-room manager. Rooms hold at most two distinct reserved
// owner sockets for one match attempt; client payloads never specify rooms.
export class RoomManager {
  #rooms = new Map();
  #byMatch = new Map();
  #byConnection = new Map();
  #customNow;
  #customTimers;
  #metrics = { prepared: 0, verified: 0, disposed: 0, disposalFailures: 0, revoked: 0 };

  constructor({
    io,
    gateway = null,
    roomAuthority = null,
    epoch,
    namespace = '/',
    now,
    wall = Date.now,
    capacity = 2000,
    joinSettleMs = 0,
    leaveTimeoutMs = 1000,
    timers,
    onDisposalFailure = null
  } = {}) {
    if (!io || typeof io.of !== 'function' || typeof namespace !== 'string' || !namespace.startsWith('/')) throw invalidConfig();
    const nsp = io.of(namespace);
    if (!(nsp?.sockets instanceof Map) || !(nsp?.adapter?.rooms instanceof Map) || typeof nsp?.adapter?.socketRooms !== 'function') throw invalidConfig();
    if (gateway !== null && typeof gateway?.roomAuthority !== 'function') throw invalidConfig();
    if (now !== undefined && typeof now !== 'function') throw invalidConfig();
    if (timers !== undefined && (typeof timers?.setTimeout !== 'function' || typeof timers?.clearTimeout !== 'function')) throw invalidConfig();
    this.#customNow = now !== undefined;
    this.#customTimers = timers !== undefined;
    const resolvedNow = now ?? (() => performance.now());
    const resolvedTimers = timers ?? { setTimeout, clearTimeout };
    const gatewayAuthority = gateway ? id => gateway.roomAuthority(id) : null;
    const authority = typeof roomAuthority === 'function' ? roomAuthority : gatewayAuthority;
    if (!authority || typeof wall !== 'function'
      || !Number.isFinite(resolvedNow()) || resolvedNow() < 0 || !Number.isSafeInteger(wall()) || wall() < 0
      || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 2000
      || !Number.isSafeInteger(joinSettleMs) || joinSettleMs < 0 || joinSettleMs > 1000
      || !Number.isSafeInteger(leaveTimeoutMs) || leaveTimeoutMs < 1 || leaveTimeoutMs > 8000
      || onDisposalFailure !== null && typeof onDisposalFailure !== 'function') throw invalidConfig();
    this.io = io;
    this.nsp = nsp;
    this.gateway = gateway;
    this.gatewayAuthority = gatewayAuthority;
    this.epoch = uuid(epoch);
    this.roomAuthority = authority;
    this.now = resolvedNow;
    this.wall = wall;
    this.capacity = capacity;
    this.joinSettleMs = joinSettleMs;
    this.leaveTimeoutMs = leaveTimeoutMs;
    this.timers = resolvedTimers;
    this.onDisposalFailure = onDisposalFailure;
  }

  #roomName(roomKey) {
    return `match:${this.epoch}:${roomKey}`;
  }

  #socketRooms(socket) {
    return this.nsp.adapter.socketRooms(socket.id) ?? socket.rooms ?? new Set();
  }

  #expectedRoomAllowed(room, socketId, sessionId, matchRoom = null) {
    return room === socketId || room === `session:${sessionId}` || matchRoom !== null && room === matchRoom;
  }

  #authorizedOwner(connectionId, matchId, expected = null) {
    if (!isNonEmptyString(connectionId, 128)) return null;
    let auth;
    try { auth = this.roomAuthority(connectionId); } catch { return null; }
    if (!auth || typeof auth !== 'object' || auth.authorized !== true) return null;
    if (!isNonEmptyString(auth.userId) || !isNonEmptyString(auth.sessionId)) return null;
    if (!Number.isSafeInteger(auth.connectionGeneration) || auth.connectionGeneration < 1
      || !Number.isSafeInteger(auth.engineGeneration) || auth.engineGeneration < 1
      || !Number.isSafeInteger(auth.ownerGeneration) || auth.ownerGeneration < 1) {
      return null;
    }
    if (auth.state !== 'MATCHING' || auth.reservationId !== matchId || auth.matchId !== null) return null;

    if (this.gatewayAuthority && this.roomAuthority !== this.gatewayAuthority) {
      let gwAuth;
      try { gwAuth = this.gatewayAuthority(connectionId); } catch { return null; }
      if (!gwAuth || typeof gwAuth !== 'object' || gwAuth.authorized !== true
        || gwAuth.userId !== auth.userId || gwAuth.sessionId !== auth.sessionId
        || gwAuth.connectionGeneration !== auth.connectionGeneration
        || gwAuth.engineGeneration !== auth.engineGeneration
        || gwAuth.ownerGeneration !== auth.ownerGeneration
        || gwAuth.state !== 'MATCHING' || gwAuth.reservationId !== matchId || gwAuth.matchId !== null) {
        return null;
      }
    }

    if (expected) {
      if (auth.userId !== expected.userId || auth.sessionId !== expected.sessionId
        || auth.connectionGeneration !== expected.connectionGeneration
        || auth.engineGeneration !== expected.engineGeneration
        || auth.ownerGeneration !== expected.ownerGeneration) {
        return null;
      }
    }
    const socket = this.nsp.sockets.get(connectionId);
    if (!socket || socket.connected !== true || socket.id !== connectionId) return null;
    return { auth, socket };
  }

  #inspectMembership(record, owners) {
    if (!record || record.revoked || record.disposed || record.cleanupPending || record.preparing || record.pendingJoins.size > 0 || this.now() >= record.deadline) return false;
    if (!Array.isArray(owners) || owners.length !== 2 || owners[0] === owners[1]) return false;
    const [a, b] = record.owners;
    if (!(owners[0] === a && owners[1] === b || owners[0] === b && owners[1] === a)) return false;
    const members = this.nsp.adapter.rooms.get(record.roomName);
    if (!(members instanceof Set) || members.size !== 2 || !members.has(a) || !members.has(b)) return false;
    for (const exp of record.expected) {
      const checked = this.#authorizedOwner(exp.connectionId, record.matchId, exp);
      if (!checked) return false;
      const rooms = this.#socketRooms(checked.socket);
      if (!rooms.has(record.roomName)) return false;
      for (const room of rooms) {
        if (!this.#expectedRoomAllowed(room, checked.socket.id, exp.sessionId, record.roomName)) return false;
      }
    }
    return true;
  }

  #unindex(record) {
    if (this.#rooms.get(record.roomKey) === record) this.#rooms.delete(record.roomKey);
    if (this.#byMatch.get(record.matchId) === record) this.#byMatch.delete(record.matchId);
    for (const connectionId of record.owners) {
      if (this.#byConnection.get(connectionId) === record) this.#byConnection.delete(connectionId);
    }
  }

  #parseRefs({ matchId = null, roomKey = null, handle = null, connectionId = null } = {}) {
    if (handle !== null && (typeof handle !== 'object' || Array.isArray(handle))) return null;
    if (matchId !== null && !isNonEmptyString(matchId)) return null;
    if (roomKey !== null && !isNonEmptyString(roomKey)) return null;
    if (connectionId !== null && !isNonEmptyString(connectionId, 128)) return null;

    const handleMatchId = handle?.matchId ?? null;
    const handleRoomKey = handle?.roomKey ?? null;
    const handleRoomName = handle?.roomName ?? null;
    const handleOwners = handle?.owners ?? null;

    if (handle && 'matchId' in handle && handle.matchId !== null && !isNonEmptyString(handleMatchId)) return null;
    if (handle && 'roomKey' in handle && handle.roomKey !== null && !isNonEmptyString(handleRoomKey)) return null;
    if (handle && 'roomName' in handle && handle.roomName !== null && !isNonEmptyString(handleRoomName)) return null;
    if (handle && 'owners' in handle && handle.owners !== null
      && (!Array.isArray(handleOwners) || handleOwners.length !== 2 || !isNonEmptyString(handleOwners[0], 128) || !isNonEmptyString(handleOwners[1], 128))) {
      return null;
    }

    if (matchId !== null && handleMatchId !== null && matchId !== handleMatchId) return null;
    if (roomKey !== null && handleRoomKey !== null && roomKey !== handleRoomKey) return null;

    const match = matchId ?? handleMatchId;
    const key = roomKey ?? handleRoomKey;
    if (handleRoomName !== null && key !== null && handleRoomName !== this.#roomName(key)) return null;
    if (connectionId !== null && handleOwners !== null && !handleOwners.includes(connectionId)) return null;

    return { matchId, roomKey, handleMatchId, handleRoomKey, handleRoomName, handleOwners, connectionId, match, key };
  }

  #resolveRecord(refs) {
    if (!refs) return null;
    let record = null;
    if (refs.key !== null) record = this.#rooms.get(refs.key) ?? null;
    else if (refs.match !== null) record = this.#byMatch.get(refs.match) ?? null;
    else if (refs.connectionId !== null) record = this.#byConnection.get(refs.connectionId) ?? null;
    else if (refs.handleRoomName !== null) {
      for (const candidate of this.#rooms.values()) {
        if (candidate.roomName === refs.handleRoomName) {
          record = candidate;
          break;
        }
      }
    }
    if (!record) return null;
    if (refs.match !== null && record.matchId !== refs.match) return null;
    if (refs.key !== null && record.roomKey !== refs.key) return null;
    if (refs.handleRoomName !== null && record.roomName !== refs.handleRoomName) return null;
    if (refs.handleOwners !== null && (refs.handleOwners[0] !== record.owners[0] || refs.handleOwners[1] !== record.owners[1])) return null;
    if (refs.connectionId !== null && !record.owners.includes(refs.connectionId)) return null;
    return record;
  }

  #revokeRecord(record) {
    if (!record) return false;
    const changed = !record.revoked;
    record.revoked = true;
    record.cleanupPending = true;
    if (changed) this.#metrics.revoked++;
    return changed;
  }

  revoke(input = {}) {
    const refs = this.#parseRefs(input);
    const record = this.#resolveRecord(refs);
    if (!record) return false;
    return this.#revokeRecord(record);
  }

  #hasRoomResidue(roomName, candidateIds = []) {
    if (this.nsp.adapter.rooms.get(roomName)?.size) return true;
    for (const sid of candidateIds) {
      const socket = this.nsp.sockets.get(sid);
      if (socket && this.#socketRooms(socket).has(roomName)) return true;
    }
    return false;
  }

  #clockContext() {
    const ctx = currentDeadline() ?? null;
    return {
      ctx,
      now: this.#customNow ? this.now : (ctx?.now ?? this.now),
      timers: this.#customTimers ? this.timers : (ctx?.timers ?? this.timers)
    };
  }

  async #runBounded(work, deadline, { ctx, now, timers }) {
    const remaining = Math.max(0, deadline - now());
    let timer = null, unsubscribe = null, settled = false;
    const opPromise = Promise.resolve().then(() => work());
    // Attach handlers immediately so late completion or rejection never leaks an unhandled rejection.
    const handledOp = opPromise.then(
      value => ({ ok: true, timedOut: false, value }),
      error => ({ ok: false, timedOut: false, error })
    );
    const timeoutPromise = new Promise(resolve => {
      const onTimeout = () => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, timedOut: true });
      };
      timer = timers.setTimeout(onTimeout, remaining);
      timer?.unref?.();
      unsubscribe = ctx?.subscribe?.(onTimeout) ?? null;
    });
    try {
      const result = await Promise.race([handledOp, timeoutPromise]);
      settled = true;
      return result;
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
      unsubscribe?.();
    }
  }

  async #evictMembers(roomName, candidateIds = []) {
    const clockCtx = this.#clockContext();
    const deadline = Math.min(clockCtx.now() + this.leaveTimeoutMs, clockCtx.ctx?.deadline ?? Infinity);
    const members = this.nsp.adapter.rooms.get(roomName);
    const targets = new Set([...candidateIds, ...(members instanceof Set ? members : [])]);
    const attempted = new Set();
    let leaveFailed = false;
    for (const sid of targets) {
      if (typeof sid !== 'string' || !sid) continue;
      let sidFailed = false;
      const socket = this.nsp.sockets.get(sid);
      if (socket) {
        const inRoom = this.nsp.adapter.rooms.get(roomName)?.has(sid) === true || this.#socketRooms(socket).has(roomName);
        if (inRoom) {
          attempted.add(sid);
          const outcome = await this.#runBounded(() => socket.leave(roomName), deadline, clockCtx);
          const stillInAdapter = this.nsp.adapter.rooms.get(roomName)?.has(sid) === true;
          const stillInSocketRooms = this.#socketRooms(socket).has(roomName);
          if (!outcome.ok || outcome.timedOut || stillInAdapter || stillInSocketRooms) {
            sidFailed = true;
            try { socket.disconnect(true); } catch { /* Retain cleanup obligation below. */ }
          }
        }
      } else if (this.nsp.adapter.rooms.get(roomName)?.has(sid) === true) {
        attempted.add(sid);
        const outcome = await this.#runBounded(() => this.nsp.adapter.del(sid, roomName), deadline, clockCtx);
        if (!outcome.ok || outcome.timedOut || this.nsp.adapter.rooms.get(roomName)?.has(sid) === true) {
          sidFailed = true;
        }
      }
      if (sidFailed) leaveFailed = true;
    }
    const remaining = this.nsp.adapter.rooms.get(roomName);
    if (remaining instanceof Set && remaining.size > 0) {
      leaveFailed = true;
      for (const sid of [...remaining]) {
        const socket = this.nsp.sockets.get(sid);
        if (socket) {
          try { socket.disconnect(true); } catch { /* Checked below. */ }
        } else if (!attempted.has(sid)) {
          attempted.add(sid);
          await this.#runBounded(() => this.nsp.adapter.del(sid, roomName), deadline, clockCtx);
        }
      }
    }
    const after = this.nsp.adapter.rooms.get(roomName);
    if (after instanceof Set && after.size > 0) return false;
    for (const sid of targets) {
      const socket = this.nsp.sockets.get(sid);
      if (socket && socket.connected && this.#socketRooms(socket).has(roomName)) return false;
    }
    return !leaveFailed;
  }

  async #awaitBoundedJoins(record) {
    if (!record || this.joinSettleMs <= 0 || !record.pendingJoins.size) return;
    const { ctx, now, timers } = this.#clockContext();
    const waitMs = Math.min(this.joinSettleMs, Math.max(0, (ctx?.deadline ?? Infinity) - now()));
    let timer = null, unsubscribe = null;
    try {
      const settling = Promise.allSettled([...record.pendingJoins]);
      const bound = new Promise(resolve => {
        timer = timers.setTimeout(resolve, waitMs);
        timer?.unref?.();
        unsubscribe = ctx?.subscribe?.(resolve) ?? null;
      });
      await Promise.race([settling, bound]);
    } finally {
      if (timer !== null) timers.clearTimeout(timer);
      unsubscribe?.();
    }
  }

  async #cleanupRecord(record, roomName, candidateIds) {
    if (record?.evicting) return record.evicting;
    const run = (async () => {
      await this.#awaitBoundedJoins(record);
      for (let pass = 0; pass < 4; pass++) {
        const settledBefore = record?.joinSettledCount ?? 0;
        const clean = await this.#evictMembers(roomName, candidateIds).catch(() => false);
        if (!clean) return false;
        if (record && record.pendingJoins.size > 0) return false;
        if (record && record.joinSettledCount !== settledBefore) continue;
        if (this.#hasRoomResidue(roomName, candidateIds)) continue;
        if (record) {
          record.disposed = true;
          record.cleanupPending = false;
          this.#unindex(record);
        }
        return true;
      }
      return false;
    })();
    if (record) {
      record.evicting = run;
      try { return await run; }
      finally {
        if (record.evicting === run) record.evicting = null;
      }
    }
    return run;
  }

  async #issueJoin(record, socket) {
    if (record.revoked || record.disposed || this.now() >= record.deadline) throw unavailable();
    const joinPromise = Promise.resolve().then(() => {
      if (record.revoked || record.disposed || this.now() >= record.deadline) throw unavailable();
      return socket.join(record.roomName);
    });
    record.pendingJoins.add(joinPromise);
    try {
      return await joinPromise;
    } finally {
      record.pendingJoins.delete(joinPromise);
      record.joinSettledCount++;
    }
  }

  async prepare({ matchId, roomKey, owners, deadline } = {}) {
    uuid(matchId);
    uuid(roomKey);
    if (matchId === roomKey || !Array.isArray(owners) || owners.length !== 2) throw unavailable('INVALID_PAYLOAD', 400);
    if (!isNonEmptyString(owners[0], 128) || !isNonEmptyString(owners[1], 128) || owners[0] === owners[1]) throw unavailable('INVALID_PAYLOAD', 400);
    if (!Number.isFinite(deadline) || this.now() >= deadline) throw unavailable();
    if (this.#rooms.size >= this.capacity) throw unavailable();
    if (this.#rooms.has(roomKey) || this.#byMatch.has(matchId)) throw unavailable('INVALID_STATE', 409);

    const roomName = this.#roomName(roomKey);
    if (this.nsp.adapter.rooms.get(roomName)?.size) throw unavailable('INVALID_STATE', 409);

    const checked = [];
    for (const connectionId of owners) {
      if (this.#byConnection.has(connectionId)) throw unavailable('INVALID_STATE', 409);
      const owner = this.#authorizedOwner(connectionId, matchId);
      if (!owner) throw unavailable();
      const rooms = this.#socketRooms(owner.socket);
      for (const room of rooms) {
        if (!this.#expectedRoomAllowed(room, owner.socket.id, owner.auth.sessionId)) throw unavailable('INVALID_STATE', 409);
      }
      checked.push(owner);
    }
    if (checked[0].auth.userId === checked[1].auth.userId || checked[0].auth.sessionId === checked[1].auth.sessionId) {
      throw unavailable('INVALID_PARTICIPANTS', 400);
    }

    const record = {
      matchId,
      roomKey,
      roomName,
      owners: Object.freeze([owners[0], owners[1]]),
      expected: Object.freeze(checked.map(({ auth, socket }) => Object.freeze({
        connectionId: socket.id,
        userId: auth.userId,
        sessionId: auth.sessionId,
        connectionGeneration: auth.connectionGeneration,
        engineGeneration: auth.engineGeneration,
        ownerGeneration: auth.ownerGeneration
      }))),
      deadline,
      revoked: false,
      disposed: false,
      cleanupPending: false,
      preparing: true,
      pendingJoins: new Set(),
      joinSettledCount: 0,
      evicting: null
    };

    this.#rooms.set(roomKey, record);
    this.#byMatch.set(matchId, record);
    this.#byConnection.set(owners[0], record);
    this.#byConnection.set(owners[1], record);

    try {
      await this.#issueJoin(record, checked[0].socket);
      if (record.revoked || record.disposed || this.now() >= deadline) throw unavailable();
      if (!this.#authorizedOwner(owners[0], matchId, record.expected[0]) || !this.#authorizedOwner(owners[1], matchId, record.expected[1])) {
        throw unavailable();
      }
      await this.#issueJoin(record, checked[1].socket);
      record.preparing = false;
      if (!this.#inspectMembership(record, record.owners)) throw unavailable();
      this.#metrics.prepared++;
      return Object.freeze({ matchId, roomKey, roomName, owners: record.owners, deadline });
    } catch (error) {
      record.preparing = false;
      this.#revokeRecord(record);
      const clean = await this.#cleanupRecord(record, roomName, record.owners).catch(() => false);
      if (!clean && record.pendingJoins.size === 0) {
        this.#metrics.disposalFailures++;
        if (this.onDisposalFailure) {
          try { this.onDisposalFailure({ matchId: record.matchId, roomKey: record.roomKey }); } catch { /* Best-effort telemetry hook. */ }
        }
      }
      throw error;
    }
  }

  async verify(handle, owners) {
    const ok = this.ready(handle, owners);
    if (ok) this.#metrics.verified++;
    return ok;
  }

  ready(handle, owners) {
    if (!handle || typeof handle !== 'object' || typeof handle.roomKey !== 'string' || typeof handle.matchId !== 'string') return false;
    const record = this.#rooms.get(handle.roomKey);
    if (!record || record.matchId !== handle.matchId || record.roomName !== handle.roomName) return false;
    return this.#inspectMembership(record, owners);
  }

  async dispose({ matchId = null, roomKey = null, handle = null } = {}) {
    if (handle !== null && (typeof handle !== 'object' || Array.isArray(handle))) return false;
    if (handle && 'roomKey' in handle && !isNonEmptyString(handle.roomKey)) return false;
    if (handle && 'matchId' in handle && !isNonEmptyString(handle.matchId)) return false;
    if (handle && 'roomName' in handle && !isNonEmptyString(handle.roomName)) return false;
    let handleOwners = null;
    if (handle && 'owners' in handle) {
      if (!Array.isArray(handle.owners) || handle.owners.length !== 2
        || !isNonEmptyString(handle.owners[0], 128) || !isNonEmptyString(handle.owners[1], 128)
        || handle.owners[0] === handle.owners[1]) {
        return false;
      }
      handleOwners = handle.owners;
    }
    if (handle?.roomKey != null && roomKey !== null && handle.roomKey !== roomKey) return false;
    if (handle?.matchId != null && matchId !== null && handle.matchId !== matchId) return false;

    const key = roomKey ?? handle?.roomKey ?? null;
    const match = matchId ?? handle?.matchId ?? null;
    if (key !== null) uuid(key);
    if (match !== null) uuid(match);
    if (!key && !match) throw unavailable('INVALID_PAYLOAD', 400);
    if (key !== null && match !== null && key === match) return false;

    let handleRoomByName = null;
    if (handle?.roomName != null) {
      const prefix = `match:${this.epoch}:`;
      if (!handle.roomName.startsWith(prefix)) return false;
      const roomKeyFromName = handle.roomName.slice(prefix.length);
      if (!UUID.test(roomKeyFromName)) return false;
      if (key !== null && handle.roomName !== this.#roomName(key)) return false;
      handleRoomByName = this.#rooms.get(roomKeyFromName) ?? null;
    }

    const byKey = key ? this.#rooms.get(key) ?? null : null;
    const byMatch = match ? this.#byMatch.get(match) ?? null : null;
    if (byKey && byMatch && byKey !== byMatch) return false;
    if (handleRoomByName && (byKey && handleRoomByName !== byKey || byMatch && handleRoomByName !== byMatch)) return false;
    const record = byKey ?? byMatch ?? handleRoomByName;
    if (record) {
      if (match && record.matchId !== match || key && record.roomKey !== key
        || handle?.roomName != null && record.roomName !== handle.roomName
        || handleOwners && (handleOwners[0] !== record.owners[0] || handleOwners[1] !== record.owners[1])) {
        return false;
      }
      this.#revokeRecord(record);
    } else if (handleOwners && (this.#byConnection.has(handleOwners[0]) || this.#byConnection.has(handleOwners[1]))) {
      return false;
    }

    const roomName = record?.roomName ?? handle?.roomName ?? (key ? this.#roomName(key) : null);
    if (!roomName) return true;
    const owners = [...new Set([...(record?.owners ?? []), ...(handleOwners ?? [])])];
    const hasResidual = this.#hasRoomResidue(roomName, owners);

    if ((!record || record.disposed && !record.preparing && !record.pendingJoins.size) && !hasResidual) {
      if (record) this.#unindex(record);
      return true;
    }

    const clean = await this.#cleanupRecord(record, roomName, owners).catch(() => false);
    if (!clean) {
      this.#metrics.disposalFailures++;
      if (this.onDisposalFailure) {
        try { this.onDisposalFailure({ matchId: record?.matchId ?? match, roomKey: record?.roomKey ?? key }); } catch { /* Best-effort telemetry hook. */ }
      }
      return false;
    }

    this.#metrics.disposed++;
    return true;
  }

  /** Verify active matched room membership without accepting unverified or disposing rooms. */
  verifyActiveMatch(matchId, senderConnectionId = null) {
    if (typeof matchId !== 'string' || !UUID.test(matchId)) return { ok: false };
    if (senderConnectionId !== null && !isNonEmptyString(senderConnectionId, 128)) return { ok: false };
    const record = this.#byMatch.get(matchId);
    if (!record || record.revoked || record.disposed || record.cleanupPending || record.preparing || record.pendingJoins.size > 0) {
      return { ok: false };
    }
    const [a, b] = record.owners;
    if (!a || !b || a === b) return { ok: false };
    if (senderConnectionId !== null && a !== senderConnectionId && b !== senderConnectionId) return { ok: false };

    const members = this.nsp.adapter.rooms.get(record.roomName);
    if (!(members instanceof Set) || members.size !== 2 || !members.has(a) || !members.has(b)) return { ok: false };

    for (const exp of record.expected) {
      let auth;
      try { auth = this.roomAuthority(exp.connectionId); } catch { return { ok: false }; }
      if (!auth || typeof auth !== 'object' || auth.authorized !== true) return { ok: false };
      if (auth.userId !== exp.userId || auth.sessionId !== exp.sessionId
        || auth.connectionGeneration !== exp.connectionGeneration
        || auth.engineGeneration !== exp.engineGeneration
        || auth.ownerGeneration !== exp.ownerGeneration
        || auth.state !== 'MATCHED' || auth.matchId !== matchId || auth.reservationId !== null) {
        return { ok: false };
      }
      if (this.gatewayAuthority && this.roomAuthority !== this.gatewayAuthority) {
        let gwAuth;
        try { gwAuth = this.gatewayAuthority(exp.connectionId); } catch { return { ok: false }; }
        if (!gwAuth || typeof gwAuth !== 'object' || gwAuth.authorized !== true
          || gwAuth.userId !== auth.userId || gwAuth.sessionId !== auth.sessionId
          || gwAuth.connectionGeneration !== auth.connectionGeneration
          || gwAuth.engineGeneration !== auth.engineGeneration
          || gwAuth.ownerGeneration !== auth.ownerGeneration
          || gwAuth.state !== 'MATCHED' || gwAuth.matchId !== matchId || gwAuth.reservationId !== null) {
          return { ok: false };
        }
      }
      const socket = this.nsp.sockets.get(exp.connectionId);
      if (!socket || socket.connected !== true || socket.id !== exp.connectionId) return { ok: false };
      const rooms = this.#socketRooms(socket);
      if (!rooms.has(record.roomName)) return { ok: false };
      for (const room of rooms) {
        if (!this.#expectedRoomAllowed(room, socket.id, exp.sessionId, record.roomName)) return { ok: false };
      }
    }

    return { ok: true, matchId: record.matchId, roomName: record.roomName, owners: record.owners };
  }

  gauges() {
    let active = 0, revoked = 0, cleanupPending = 0, pendingJoins = 0;
    for (const record of this.#rooms.values()) {
      if (record.cleanupPending) cleanupPending++;
      if (record.revoked) revoked++;
      else if (!record.disposed) active++;
      pendingJoins += record.pendingJoins.size;
    }
    return {
      rooms: this.#rooms.size,
      active,
      revoked,
      cleanupPending,
      pendingJoins,
      byMatch: this.#byMatch.size,
      byConnection: this.#byConnection.size,
      metrics: { ...this.#metrics }
    };
  }
}
