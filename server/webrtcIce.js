'use strict';

const DEFAULT_STUN = Object.freeze([
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
]);

let cachedMetered = null;
let cachedMeteredAt = 0;
const METERED_TTL_MS = 55 * 60 * 1000;
const METERED_MIN_REFRESH_MS = 30 * 1000;
const STATIC_TTL_MS = 60 * 60 * 1000;
const METERED_FETCH_TIMEOUT_MS = 8000;

function splitUrls(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractServerUrls(server) {
  if (!server || typeof server !== 'object') return [];
  const raw = server.urls !== undefined ? server.urls : server.url;
  if (Array.isArray(raw)) {
    return raw.map((u) => String(u || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

function hasTurnServer(iceServers) {
  if (!Array.isArray(iceServers)) return false;
  return iceServers.some((server) =>
    extractServerUrls(server).some((url) => /^turns?:/i.test(url))
  );
}

function summarizeIceServers(iceServers) {
  let stunCount = 0;
  let turnCount = 0;
  for (const server of iceServers || []) {
    for (const url of extractServerUrls(server)) {
      if (/^turns?:/i.test(url)) turnCount += 1;
      else if (/^stuns?:/i.test(url)) stunCount += 1;
    }
  }
  return { total: Array.isArray(iceServers) ? iceServers.length : 0, stunCount, turnCount };
}

function buildStaticTurnFromEnv(logger) {
  const urls = splitUrls(process.env.PAESTREAM_TURN_URLS || '');
  if (urls.length === 0) return [];

  const username = process.env.PAESTREAM_TURN_USERNAME || '';
  const credential = process.env.PAESTREAM_TURN_CREDENTIAL || '';
  if (!username || !credential) {
    const msg = 'PAESTREAM_TURN_URLS definido, mas falta PAESTREAM_TURN_USERNAME / PAESTREAM_TURN_CREDENTIAL.';
    console.warn(`[PaeStream] ${msg}`);
    logger?.warn('ice', msg);
    return [];
  }

  return urls.map((url) => ({
    urls: url,
    username,
    credential
  }));
}

function parseIceServersJson(logger) {
  const raw = process.env.PAESTREAM_ICE_SERVERS_JSON;
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      const msg = 'PAESTREAM_ICE_SERVERS_JSON deve ser um array JSON de iceServers.';
      console.warn(`[PaeStream] ${msg}`);
      logger?.warn('ice', msg);
      return null;
    }
    return parsed;
  } catch (err) {
    const msg = `PAESTREAM_ICE_SERVERS_JSON inválido: ${err.message}`;
    console.warn(`[PaeStream] ${msg}`);
    logger?.warn('ice', msg);
    return null;
  }
}

function normalizeMeteredAppName(raw) {
  let name = String(raw || '').trim();
  if (!name) return '';
  // Accept accidental full host/URL pastes from the dashboard.
  name = name.replace(/^https?:\/\//i, '');
  name = name.split('/')[0];
  name = name.replace(/\.metered\.live$/i, '');
  name = name.replace(/\.metered\.ca$/i, '');
  return name.trim();
}

async function fetchMeteredIceServers({ forceRefresh = false, logger } = {}) {
  const apiKey = String(process.env.PAESTREAM_METERED_TURN_API_KEY || '').trim();
  const appName = normalizeMeteredAppName(process.env.PAESTREAM_METERED_APP_NAME);
  if (!apiKey || !appName) return null;

  const now = Date.now();
  const cacheAge = now - cachedMeteredAt;
  const canUseCache =
    cachedMetered &&
    cacheAge < METERED_TTL_MS &&
    (!forceRefresh || cacheAge < METERED_MIN_REFRESH_MS);

  if (canUseCache) {
    return {
      iceServers: cachedMetered,
      ttlMs: Math.max(60_000, METERED_TTL_MS - cacheAge),
      fromCache: true
    };
  }

  const url = `https://${encodeURIComponent(appName)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METERED_FETCH_TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Timeout (${METERED_FETCH_TIMEOUT_MS}ms) ao buscar credenciais no Metered TURN.`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Metered TURN HTTP ${res.status}${body ? `: ${body.slice(0, 180)}` : ''}`);
  }

  const iceServers = await res.json();
  if (!Array.isArray(iceServers) || iceServers.length === 0) {
    throw new Error('Metered TURN retornou iceServers vazio.');
  }

  cachedMetered = iceServers;
  cachedMeteredAt = Date.now();

  const summary = summarizeIceServers(iceServers);
  const turnAvailable = hasTurnServer(iceServers);
  if (!turnAvailable) {
    const warnMsg = 'Metered respondeu, mas NÃO retornou servidores TURN (possível cota esgotada ou plano sem TURN).';
    console.warn(`[PaeStream] ${warnMsg}`);
    logger?.warn('ice', warnMsg, summary);
  } else {
    logger?.info(
      'ice',
      forceRefresh ? 'Credenciais Metered TURN renovadas.' : 'Credenciais Metered TURN obtidas.',
      summary
    );
  }

  return {
    iceServers,
    ttlMs: METERED_TTL_MS,
    fromCache: false
  };
}

/**
 * Build RTCPeerConnection iceServers for cross-region cinema calls.
 * Priority: PAESTREAM_ICE_SERVERS_JSON > Metered API > STUN + optional static TURN.
 */
async function getIceServers(options = {}) {
  const { forceRefresh = false, logger } = options || {};

  const fromJson = parseIceServersJson(logger);
  if (fromJson) {
    return {
      iceServers: fromJson,
      hasTurn: hasTurnServer(fromJson),
      source: 'env-json',
      ttlMs: STATIC_TTL_MS
    };
  }

  try {
    const metered = await fetchMeteredIceServers({ forceRefresh, logger });
    if (metered) {
      return {
        iceServers: metered.iceServers,
        hasTurn: hasTurnServer(metered.iceServers),
        source: 'metered',
        ttlMs: metered.ttlMs
      };
    }
  } catch (err) {
    const msg = `Falha ao buscar Metered TURN: ${err.message}`;
    console.warn(`[PaeStream] ${msg}`);
    logger?.error('ice', msg);
    // If we still have a recent cached Metered response, prefer it over dropping straight to STUN-only.
    if (cachedMetered && Date.now() - cachedMeteredAt < METERED_TTL_MS) {
      logger?.warn('ice', 'Usando último cache válido do Metered após falha de renovação.');
      return {
        iceServers: cachedMetered,
        hasTurn: hasTurnServer(cachedMetered),
        source: 'metered-cached',
        ttlMs: Math.max(60_000, METERED_TTL_MS - (Date.now() - cachedMeteredAt))
      };
    }
  }

  const iceServers = [...DEFAULT_STUN, ...buildStaticTurnFromEnv(logger)];
  const hasTurn = hasTurnServer(iceServers);
  return {
    iceServers,
    hasTurn,
    source: hasTurn ? 'stun+env-turn' : 'stun-only',
    ttlMs: STATIC_TTL_MS
  };
}

function clearIceCache() {
  cachedMetered = null;
  cachedMeteredAt = 0;
}

function createWebrtcIce() {
  return {
    getIceServers,
    hasTurnServer,
    clearIceCache,
    DEFAULT_STUN
  };
}

module.exports = {
  createWebrtcIce,
  getIceServers,
  hasTurnServer,
  clearIceCache,
  DEFAULT_STUN
};
