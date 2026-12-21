import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import {
  assertDedicatedIntegrationDirectory,
  ensureRestrictedIntegrationDirectory,
  ensureAndVerifyRestrictedFile,
  writeRestrictedIntegrationFile
} from './integration-acl.js';

const wrappedPools = new WeakSet();
const wrappedConnections = new WeakSet();

function readStrictCounter(filePath, key) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw Object.assign(new Error('Integration SQL accounting file could not be read.'), {
      code: 'INTEGRATION_ACCOUNTING_CORRUPTED',
      status: 503
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Integration SQL accounting file is corrupted.'), {
      code: 'INTEGRATION_ACCOUNTING_CORRUPTED',
      status: 503
    });
  }
  if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed[key]) || parsed[key] < 0) {
    throw Object.assign(new Error('Integration SQL accounting state is invalid.'), {
      code: 'INTEGRATION_ACCOUNTING_CORRUPTED',
      status: 503
    });
  }
  return parsed[key];
}

function safeReadServerState(meterPath) {
  return { serverQueries: meterPath ? readStrictCounter(meterPath, 'serverQueries') : 0 };
}

function safeReadParentQueries(parentMeterPath) {
  return parentMeterPath ? readStrictCounter(parentMeterPath, 'parentQueries') : 0;
}

function safeReadCampaignTotal(ledgerPath) {
  return ledgerPath ? readStrictCounter(ledgerPath, 'totalQueries') : 0;
}

/**
 * Installs bounded SQL statement accounting on `mysql2/promise` pools when
 * explicitly enabled inside an isolated integration harness child process.
 */
export function installIntegrationSqlMeter({ env = process.env, mysqlLib = mysql } = {}) {
  if (env.CHATZY_INTEGRATION !== '1') return { installed: false, reason: 'OPT_IN_REQUIRED' };
  if (env.CHATZY_INTEGRATION_SQL_LIMIT === undefined) {
    return { installed: false, reason: 'SQL_LIMIT_NOT_SET' };
  }
  const rawWorkloadLimit = String(env.CHATZY_INTEGRATION_SQL_LIMIT).trim();
  const workloadLimit = rawWorkloadLimit ? Number(rawWorkloadLimit) : NaN;
  if (!Number.isInteger(workloadLimit) || workloadLimit < 1 || workloadLimit > 1000) {
    throw Object.assign(new Error('Invalid integration SQL workload limit.'), { code: 'INTEGRATION_CONFIGURATION_INVALID' });
  }
  const poolLimit = env.CHATZY_INTEGRATION_POOL_LIMIT === undefined
    ? 8
    : Number(String(env.CHATZY_INTEGRATION_POOL_LIMIT).trim() || NaN);
  if (!Number.isInteger(poolLimit) || poolLimit < 1 || poolLimit > 8) {
    throw Object.assign(new Error('Invalid integration pool connection limit.'), { code: 'INTEGRATION_CONFIGURATION_INVALID' });
  }
  const campaignLimit = env.CHATZY_INTEGRATION_CAMPAIGN_LIMIT === undefined
    ? 1600
    : Number(String(env.CHATZY_INTEGRATION_CAMPAIGN_LIMIT).trim() || NaN);
  if (!Number.isInteger(campaignLimit) || campaignLimit < 1 || campaignLimit > 3000) {
    throw Object.assign(new Error('Invalid integration campaign SQL limit.'), { code: 'INTEGRATION_CONFIGURATION_INVALID' });
  }
  const meterPath = typeof env.CHATZY_INTEGRATION_METER_PATH === 'string' ? env.CHATZY_INTEGRATION_METER_PATH.trim() : '';
  const parentMeterPath = typeof env.CHATZY_INTEGRATION_PARENT_METER_PATH === 'string' ? env.CHATZY_INTEGRATION_PARENT_METER_PATH.trim() : '';
  const ledgerPath = typeof env.CHATZY_INTEGRATION_LEDGER_PATH === 'string' ? env.CHATZY_INTEGRATION_LEDGER_PATH.trim() : '';
  if (!meterPath || !parentMeterPath || !ledgerPath) {
    throw Object.assign(new Error('Integration SQL meter and campaign ledger paths are required.'), {
      code: 'INTEGRATION_CONFIGURATION_INVALID'
    });
  }
  const meterDir = assertDedicatedIntegrationDirectory(path.dirname(path.resolve(meterPath)), { env });
  const parentDir = assertDedicatedIntegrationDirectory(path.dirname(path.resolve(parentMeterPath)), { env });
  const ledgerDir = assertDedicatedIntegrationDirectory(path.dirname(path.resolve(ledgerPath)), { env });
  const norm = value => (process.platform === 'win32' ? value.toLowerCase() : value);
  if (norm(meterDir) !== norm(parentDir) || norm(meterDir) !== norm(ledgerDir)) {
    throw Object.assign(new Error('Integration SQL meter and campaign ledger must reside in the same dedicated directory.'), {
      code: 'INTEGRATION_CONFIGURATION_INVALID'
    });
  }
  ensureRestrictedIntegrationDirectory(meterDir, { env });
  if (fs.existsSync(parentMeterPath)) ensureAndVerifyRestrictedFile(parentMeterPath);
  if (fs.existsSync(ledgerPath)) ensureAndVerifyRestrictedFile(ledgerPath);
  let meterVerified = fs.existsSync(meterPath);
  if (meterVerified) ensureAndVerifyRestrictedFile(meterPath);

  let serverQueries = safeReadServerState(meterPath).serverQueries;
  safeReadParentQueries(parentMeterPath);
  safeReadCampaignTotal(ledgerPath);
  const persist = () => {
    writeRestrictedIntegrationFile(meterPath, JSON.stringify({ serverQueries }), { verify: !meterVerified });
    meterVerified = true;
  };

  const countSql = () => {
    const parentQueries = safeReadParentQueries(parentMeterPath);
    if (serverQueries + parentQueries >= workloadLimit) {
      throw Object.assign(new Error('Integration SQL workload budget exceeded.'), {
        code: 'INTEGRATION_SQL_BUDGET_EXCEEDED',
        status: 503
      });
    }
    const campaignTotal = safeReadCampaignTotal(ledgerPath);
    if (campaignTotal + serverQueries + parentQueries >= campaignLimit) {
      throw Object.assign(new Error('Integration campaign SQL budget exceeded.'), {
        code: 'INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED',
        status: 503
      });
    }
    serverQueries++;
    persist();
  };

  const wrapConnection = conn => {
    if (!conn || wrappedConnections.has(conn)) return conn;
    wrappedConnections.add(conn);
    for (const method of ['execute', 'query', 'beginTransaction', 'commit', 'rollback']) {
      if (typeof conn[method] !== 'function') continue;
      const base = conn[method].bind(conn);
      conn[method] = async (...args) => {
        countSql();
        return base(...args);
      };
    }
    return conn;
  };

  const wrapPool = pool => {
    if (!pool || wrappedPools.has(pool)) return pool;
    wrappedPools.add(pool);
    for (const method of ['execute', 'query']) {
      if (typeof pool[method] !== 'function') continue;
      const base = pool[method].bind(pool);
      pool[method] = async (...args) => {
        countSql();
        return base(...args);
      };
    }
    if (typeof pool.getConnection === 'function') {
      const baseGetConn = pool.getConnection.bind(pool);
      pool.getConnection = async (...args) => wrapConnection(await baseGetConn(...args));
    }
    return pool;
  };

  const origCreatePool = mysqlLib.createPool.bind(mysqlLib);
  mysqlLib.createPool = (poolConfig = {}, ...rest) => {
    const requestedLimit = Number(poolConfig?.connectionLimit);
    const boundedLimit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, poolLimit)
      : poolLimit;
    const pool = origCreatePool({ ...poolConfig, connectionLimit: boundedLimit }, ...rest);
    return wrapPool(pool);
  };

  return {
    installed: true,
    stats: () => ({
      serverQueries,
      parentQueries: safeReadParentQueries(parentMeterPath),
      workloadLimit,
      poolLimit
    })
  };
}

if (process.env.CHATZY_INTEGRATION === '1' && process.env.CHATZY_INTEGRATION_SQL_LIMIT !== undefined) {
  installIntegrationSqlMeter({ env: process.env, mysqlLib: mysql });
}
