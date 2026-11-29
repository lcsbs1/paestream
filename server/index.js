'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server: SocketIOServer } = require('socket.io');

const { loadEnv } = require('./loadEnv');
loadEnv(path.join(__dirname, '..'));

const { ENDPOINTS } = require('../shared/contract');
const { createMediaScanner, timingSafeMatch } = require('./mediaScanner');
const { createSubtitleService } = require('./subtitleService');
const { createHlsManager } = require('./hlsManager');
const { createRoomSync } = require('./roomSync');
const { createTunnelManager } = require('./tunnelManager');
const { createHostPairing } = require('./hostPairing');
const { getIceServers } = require('./webrtcIce');
const { createLogger } = require('./logger');
const {
  folderLabelForClient,
  sanitizeMoviesPayload,
  sanitizeSubtitleTrackForClient,
  sanitizeRoomStateForClient
} = require('./publicData');

const LOCALHOST_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = [
  'cf-connecting-ip',
  'cf-ray',
  'x-forwarded-for',
  'forwarded',
  'x-real-ip'
];

function extractHostHeaderName(hostHeader) {
  if (typeof hostHeader !== 'string') return '';
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket !== -1 ? trimmed.slice(0, endBracket + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed;
}

function firstForwardedIp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const first = value.split(',')[0].trim();
  return first || null;
}

/**
 * Prefer real client IP behind cloudflared/proxies. Only trust proxy headers when the
 * immediate peer is loopback (typical for local cloudflared); otherwise use socket IP
 * so LAN clients cannot spoof rate-limit keys.
 */
function getClientIp(req) {
  const remoteAddr = (req.socket && req.socket.remoteAddress) || req.ip || '';
  if (LOCALHOST_IPS.has(remoteAddr)) {
    const cfIp = firstForwardedIp(req.headers['cf-connecting-ip']);
    if (cfIp) return cfIp;
    const xff = firstForwardedIp(req.headers['x-forwarded-for']);
    if (xff) return xff;
    const realIp = firstForwardedIp(req.headers['x-real-ip']);
    if (realIp) return realIp;
  }
  return remoteAddr || 'unknown';
}

function isLocalhostRequest(req) {
  const remoteAddr = req.socket && req.socket.remoteAddress;
  if (!LOCALHOST_IPS.has(remoteAddr)) {
    return false;
  }

  for (const headerName of PROXY_HEADERS) {
    if (req.headers[headerName]) {
      return false;
    }
  }

  const hostName = extractHostHeaderName(req.headers.host);
  return hostName === 'localhost' || hostName === '127.0.0.1' || hostName === '[::1]';
}

async function startServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || path.join(__dirname, '..'));
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT) || 3000;
  const enableTunnel =
    options.enableTunnel !== undefined
      ? options.enableTunnel
      : process.env.PAESTREAM_DISABLE_TUNNEL !== '1';

  const mediaScanner = createMediaScanner({ rootDir });
  const hostToken = mediaScanner.getHostToken();
  const logger = createLogger({ maxEntries: 400, secrets: [hostToken] });
  const subtitleService = createSubtitleService({ rootDir, mediaScanner });
  const hlsManager = createHlsManager({
    rootDir,
    ffmpegPath: mediaScanner.binaries.ffmpegPath,
    hlsBasePath: ENDPOINTS.HLS_BASE,
    logger
  });

  await mediaScanner.scanMovies();
  logger.info('server', 'Servidor PaeStream inicializando...', {
    moviesFound: mediaScanner.getMovies().length
  });

  const app = express();
  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    pingInterval: 15_000,
    pingTimeout: 15_000,
    cors: {
      origin: '*',
      methods: ['GET', 'POST']
    }
  });

  const hostPairing = createHostPairing({ getHostToken: () => hostToken });

  const roomSync = createRoomSync({
    io,
    mediaScanner,
    hlsManager,
    getHostToken: () => hostToken,
    logger
  });

  const redeemRateLimiter = (() => {
    const hits = new Map();
    return (key) => {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || now - entry.start >= 60_000) {
        entry = { start: now, count: 0 };
        hits.set(key, entry);
      }
      entry.count += 1;
      return entry.count <= 10;
    };
  })();

  app.use(
    cors({
      origin: '*',
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'x-host-token', 'Range']
    })
  );
  app.use(express.json({ limit: '15mb' }));

  const publicDir = path.join(rootDir, 'public');
  const sharedDir = path.join(rootDir, 'shared');
  fs.mkdirSync(publicDir, { recursive: true });

  app.use('/shared', express.static(sharedDir));
  app.use(express.static(publicDir));

  function hasValidHostToken(req) {
    const token = req.get('x-host-token');
    return timingSafeMatch(token, hostToken);
  }

  function requireHostToken(req, res, next) {
    if (!hasValidHostToken(req)) {
      return res.status(403).json({
        error: 'Acesso negado: apenas o Host autorizado pode executar esta ação.'
      });
    }
    return next();
  }

  app.get(ENDPOINTS.HOST_BOOTSTRAP, (req, res) => {
    if (!isLocalhostRequest(req)) {
      return res.status(403).json({
        error: 'Bootstrap disponível apenas localmente no computador Host.'
      });
    }
    return res.json({ hostToken });
  });

  app.get(ENDPOINTS.MOVIES, requireHostToken, async (req, res) => {
    try {
      const data = await mediaScanner.scanMovies();
      return res.json(sanitizeMoviesPayload(data));
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Erro ao escanear filmes.' });
    }
  });

  app.post(ENDPOINTS.HOST_ADD_FOLDER, requireHostToken, async (req, res) => {
    try {
      const { folderPath } = req.body || {};
      const result = await mediaScanner.addFolder(folderPath);
      return res.json({
        ok: true,
        folder: folderLabelForClient(result.folderPath),
        ...sanitizeMoviesPayload(result)
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post(ENDPOINTS.HOST_SELECT_MOVIE, requireHostToken, async (req, res) => {
    try {
      const { movieId, audioIndex, subtitleId, startTime } = req.body || {};
      if (!movieId) {
        return res.status(400).json({ error: 'movieId é obrigatório.' });
      }
      const state = await roomSync.selectMovie({
        movieId,
        audioIndex,
        subtitleId,
        startTime
      });
      return res.json({ ok: true, state: sanitizeRoomStateForClient(state) });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post(ENDPOINTS.HOST_UPLOAD_SUBTITLE, requireHostToken, (req, res) => {
    try {
      const { movieId, filename, content } = req.body || {};
      const subtitleTrack = subtitleService.uploadSubtitle({ movieId, filename, content });
      const state = roomSync.onSubtitleUploaded(movieId, subtitleTrack);
      return res.json({
        ok: true,
        subtitleTrack: sanitizeSubtitleTrackForClient(subtitleTrack),
        state: sanitizeRoomStateForClient(state)
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.post(ENDPOINTS.HOST_PAIRING, (req, res) => {
    if (!hasValidHostToken(req) && !isLocalhostRequest(req)) {
      return res.status(403).json({ error: 'Acesso negado ao pareamento do Host.' });
    }
    const pairing = hostPairing.createCode();
    logger.info('server', 'Código de pareamento Host Mobile gerado.');
    return res.json({
      ok: true,
      code: pairing.code,
      expiresAt: pairing.expiresAt
    });
  });

  app.post(ENDPOINTS.HOST_REDEEM_PAIRING, (req, res) => {
    const clientKey = getClientIp(req);
    if (!redeemRateLimiter(clientKey)) {
      logger.warn('server', 'Rate limit atingido no pareamento Host Mobile.');
      return res.status(429).json({ error: 'Muitas tentativas de pareamento. Aguarde um minuto.' });
    }
    try {
      const { code } = req.body || {};
      const redeemed = hostPairing.redeemCode(code);
      logger.info('server', 'Pareamento Host Mobile concluído com sucesso.');
      return res.json({ ok: true, hostToken: redeemed.hostToken });
    } catch (err) {
      logger.warn('server', `Falha no pareamento Host Mobile: ${err.message}`);
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.get(ENDPOINTS.HOST_LOGS, requireHostToken, (req, res) => {
    const limit = Number(req.query.limit) || 250;
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const level = typeof req.query.level === 'string' ? req.query.level : undefined;
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      entries: logger.getEntries({ limit, category, level })
    });
  });

  app.get(`${ENDPOINTS.SUBTITLE_BASE}/:subtitleFile`, async (req, res) => {
    try {
      const rawParam = String(req.params.subtitleFile || '');
      const subtitleId = rawParam.replace(/\.vtt$/i, '');
      const offset = Number(req.query.offset) || 0;
      const vtt = await subtitleService.getSubtitleVtt(subtitleId, offset);

      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.send(vtt);
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  app.get(`${ENDPOINTS.HLS_BASE}/:sessionId/:filename`, (req, res) => {
    const filePath = hlsManager.resolveSegmentFile(req.params.sessionId, req.params.filename);
    if (!filePath) {
      return res.status(404).end();
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    if (filePath.endsWith('.m3u8')) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
    } else if (filePath.endsWith('.ts')) {
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }

    return res.sendFile(filePath, (err) => {
      if (err && !res.headersSent) {
        res.status(err.statusCode || 404).end();
      }
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addressInfo = httpServer.address();
  const actualPort = typeof addressInfo === 'object' && addressInfo ? addressInfo.port : port;
  logger.info('server', `Servidor HTTP/Socket.io escutando na porta ${actualPort}.`, { port: actualPort });

  const tunnelManager = createTunnelManager({
    rootDir,
    port: actualPort,
    enabled: enableTunnel,
    createHostPairingCode: () => hostPairing.getOrCreateLiveCode(),
    logger
  });

  app.get(ENDPOINTS.TUNNEL, (req, res) => {
    return res.json(tunnelManager.getPublicInfo());
  });

  app.get(ENDPOINTS.WEBRTC_ICE, async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const ice = await getIceServers({ forceRefresh, logger });
      logger.info('ice', `ICE entregue ao cliente (${ice.source}, hasTurn=${ice.hasTurn})`, {
        source: ice.source,
        hasTurn: ice.hasTurn,
        count: Array.isArray(ice.iceServers) ? ice.iceServers.length : 0,
        forceRefresh
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        iceServers: ice.iceServers,
        hasTurn: ice.hasTurn,
        source: ice.source,
        ttlMs: ice.ttlMs
      });
    } catch (err) {
      logger.error('ice', `Erro ao montar iceServers: ${err.message}`);
      return res.status(500).json({ error: err.message || 'Falha ao montar iceServers.' });
    }
  });

  app.get(ENDPOINTS.HOST_TUNNEL, (req, res) => {
    if (!hasValidHostToken(req) && !isLocalhostRequest(req)) {
      return res.status(403).json({ error: 'Acesso negado ao link privado do Host.' });
    }
    const hostInfo = tunnelManager.getHostInfo();
    return res.json(hostInfo);
  });

  await tunnelManager.start();

  async function close() {
    logger.info('server', 'Encerrando servidor PaeStream...');
    roomSync.dispose();
    await tunnelManager.stop();
    await hlsManager.shutdown();
    await new Promise((resolve) => io.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return {
    app,
    httpServer,
    io,
    port: actualPort,
    hostToken,
    logger,
    mediaScanner,
    hlsManager,
    subtitleService,
    roomSync,
    tunnelManager,
    close
  };
}

if (require.main === module) {
  startServer()
    .then((server) => {
      const localUrl = `http://localhost:${server.port}`;
      const hostMobileLocal = `${server.tunnelManager.getHostInfo().hostMobileUrl}`;
      getIceServers()
        .then((ice) => {
          console.log('====================================================');
          console.log('🍿 PaeStream Cinema Privado iniciado!');
          console.log(`🎬 Host PC:     ${localUrl}`);
          console.log(`🔑 Host Mobile: ${hostMobileLocal}`);
          console.log(`📁 Filmes em:   ${server.mediaScanner.moviesDir}`);
          console.log(`🎞️ FFmpeg:      ${server.mediaScanner.binaries.ffmpegPath}`);
          console.log(
            ice.hasTurn
              ? `📡 WebRTC ICE:  TURN ativo (${ice.source})`
              : '📡 WebRTC ICE:  só STUN — para regiões distintas, configure .env (veja .env.example)'
          );
          console.log('====================================================');
        })
        .catch(() => {
          console.log('====================================================');
          console.log('🍿 PaeStream Cinema Privado iniciado!');
          console.log(`🎬 Host PC:     ${localUrl}`);
          console.log('====================================================');
        });

      const shutdown = async () => {
        console.log('\n[PaeStream] Encerrando servidor...');
        await server.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[PaeStream] Falha ao iniciar servidor:', err);
      process.exit(1);
    });
}

module.exports = {
  startServer,
  isLocalhostRequest,
  getClientIp
};
