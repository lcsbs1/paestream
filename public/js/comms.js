(function (global) {
  'use strict';

  function createCommsController(options) {
    const {
      contract,
      player,
      elements,
      emitSocket,
      onToast
    } = options;

    const { SOCKET_EVENTS, ENDPOINTS } = contract;

    let role = 'guest';
    let myName = '';
    let mySocketId = null;
    let partnerName = 'Convidado';
    let partnerConnected = false;
    let activePartnerSocketId = null;
    let joined = false;

    // WebRTC state
    let pc = null;
    let localAudioTrack = null;
    let localVideoTrack = null;
    let localPreviewStream = null;
    let remoteStream = null;
    let boundAudioTrackId = null;
    let makingOffer = false;
    let ignoreOffer = false;
    let isSettingRemoteAnswerPending = false;
    let renegotiationPending = false;
    let iceRestartPending = false;
    let iceCandidateQueue = [];
    let partnerMicActive = false;
    let partnerHasVideo = false;
    let partnerHasAudio = false;
    let rtcConfig = null;
    let rtcConfigFetchedAt = 0;
    let rtcConfigTtlMs = 0;
    let rtcConfigSource = 'uninitialized';
    let rtcConfigPromise = null;
    let pcPromise = null;
    let signalQueue = Promise.resolve();
    let hasTurnRelay = false;
    let activeRouteType = null; // 'relay' | 'srflx' | 'prflx' | 'host' | null
    let lastConnectionToastAt = 0;
    let lastAutoplayToastAt = 0;
    let lastStateTelemetryKey = '';
    let audioPlaybackBlocked = false;
    let renegotiateTimer = null;
    let disconnectedRecoveryTimer = null;
    let failedRebuildTimer = null;
    let recoveryAttempts = 0;

    // Audio / Ducking state
    let audioCtx = null;
    let remoteSourceNode = null;
    let analyserNode = null;
    let analyserData = null;
    let voiceGainNode = null;
    let usingWebAudioForVoice = false;

    let micActive = false;
    let camActive = false;
    let movieVolume = 1.0;
    let voiceVolume = 1.0;
    let autoDuckEnabled = true;
    let currentDuckFactor = 1.0;
    let lastSpeechAt = 0;
    let duckTimer = null;

    const FALLBACK_RTC_CONFIG = {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
      ],
      iceCandidatePoolSize: 4
    };

    function emitTelemetry(event, detail, level = 'info', meta = undefined) {
      try {
        const prefix = '[PaeStream][WebRTC]';
        if (level === 'error') console.error(prefix, detail || event, meta || '');
        else if (level === 'warn') console.warn(prefix, detail || event, meta || '');
        else console.info(prefix, detail || event, meta || '');
      } catch (_e) {
        // Ignore console errors
      }
      if (!joined || !SOCKET_EVENTS.WEBRTC_TELEMETRY) return;
      emitSocket(SOCKET_EVENTS.WEBRTC_TELEMETRY, {
        event,
        detail: detail || event,
        level,
        meta
      });
    }

    function clearRecoveryTimers() {
      if (disconnectedRecoveryTimer) {
        clearTimeout(disconnectedRecoveryTimer);
        disconnectedRecoveryTimer = null;
      }
      if (failedRebuildTimer) {
        clearTimeout(failedRebuildTimer);
        failedRebuildTimer = null;
      }
    }

    function enqueueSignalTask(fn) {
      signalQueue = signalQueue
        .then(fn)
        .catch((err) => {
          emitTelemetry('signal-queue-error', `Erro na fila WebRTC: ${err && err.message ? err.message : String(err)}`, 'warn');
        });
      return signalQueue;
    }

    async function loadRtcConfig(configOptions = {}) {
      const forceRefresh = Boolean(configOptions && configOptions.forceRefresh);
      const now = Date.now();
      const cacheFresh =
        Boolean(rtcConfig) &&
        rtcConfigTtlMs > 0 &&
        now - rtcConfigFetchedAt < Math.max(60_000, rtcConfigTtlMs - 60_000);

      if (!forceRefresh && cacheFresh) return rtcConfig;
      if (rtcConfigPromise && !forceRefresh) return rtcConfigPromise;

      const reqPromise = (async () => {
        try {
          const baseEndpoint = (ENDPOINTS && ENDPOINTS.WEBRTC_ICE) || '/api/webrtc-ice';
          const endpoint = forceRefresh ? `${baseEndpoint}?refresh=1` : baseEndpoint;
          const res = await fetch(endpoint, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!data || !Array.isArray(data.iceServers) || data.iceServers.length === 0) {
            throw new Error('iceServers vazio');
          }
          hasTurnRelay = Boolean(data.hasTurn);
          rtcConfigSource = String(data.source || 'server');
          rtcConfigTtlMs = Math.max(120_000, Number(data.ttlMs) || 3_000_000);
          rtcConfigFetchedAt = Date.now();
          rtcConfig = {
            iceServers: data.iceServers,
            iceCandidatePoolSize: 4
          };
          emitTelemetry(
            'ice-config-loaded',
            `ICE carregado (${rtcConfigSource}, TURN=${hasTurnRelay ? 'ativo' : 'inativo'}, ${data.iceServers.length} servidor(es))`,
            hasTurnRelay ? 'info' : 'warn',
            { source: rtcConfigSource, hasTurn: hasTurnRelay, forceRefresh }
          );
          return rtcConfig;
        } catch (err) {
          // Never permanently lock in STUN-only fallback; retry /api/webrtc-ice next time.
          hasTurnRelay = false;
          rtcConfig = null;
          rtcConfigFetchedAt = 0;
          rtcConfigTtlMs = 0;
          rtcConfigSource = 'fallback-stun';
          emitTelemetry(
            'ice-config-fallback',
            `Falha ao obter /api/webrtc-ice (${err && err.message ? err.message : 'erro'}); usando STUN temporário.`,
            'warn'
          );
          return { ...FALLBACK_RTC_CONFIG };
        } finally {
          if (rtcConfigPromise === reqPromise) {
            rtcConfigPromise = null;
          }
        }
      })();

      rtcConfigPromise = reqPromise;
      return reqPromise;
    }

    function ensureAudioContext() {
      const AudioContextCtor = global.AudioContext || global.webkitAudioContext;
      if (!AudioContextCtor) return null;
      if (!audioCtx) {
        audioCtx = new AudioContextCtor();
        audioCtx.onstatechange = () => {
          syncRemoteAudioRouting();
        };
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return audioCtx;
    }

    function bindOneShotAutoplayUnlock() {
      const handler = () => {
        document.removeEventListener('pointerdown', handler, true);
        document.removeEventListener('keydown', handler, true);
        if (audioPlaybackBlocked) {
          unlockAudio();
        }
      };
      document.addEventListener('pointerdown', handler, true);
      document.addEventListener('keydown', handler, true);
    }

    function safePlayRemoteAudio() {
      const remoteAudio = elements.remoteAudio;
      if (!remoteAudio || !remoteAudio.srcObject) return;
      const playPromise = remoteAudio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            audioPlaybackBlocked = false;
          })
          .catch((err) => {
            if (err && err.name === 'AbortError') return;
            audioPlaybackBlocked = true;
            bindOneShotAutoplayUnlock();
            const now = Date.now();
            if (now - lastAutoplayToastAt > 10_000) {
              lastAutoplayToastAt = now;
              onToast?.('Toque na tela para liberar o áudio da voz.', false);
              emitTelemetry('audio-autoplay-blocked', `Navegador bloqueou reprodução da voz (${err && err.name ? err.name : 'play-rejected'}).`, 'warn');
            }
          });
      }
    }

    function unlockAudio() {
      const ctx = ensureAudioContext();
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      if (elements.remoteVideo && elements.remoteVideo.srcObject) {
        elements.remoteVideo.muted = true;
        elements.remoteVideo.play().catch(() => {});
      }
      if (elements.remoteAudio && elements.remoteAudio.srcObject) {
        safePlayRemoteAudio();
      }
      if (remoteStream) {
        bindRemoteMedia(remoteStream);
      } else {
        syncRemoteAudioRouting();
      }
    }

    function syncRemoteAudioRouting() {
      const remoteVideo = elements.remoteVideo;
      const remoteAudio = elements.remoteAudio;
      // Video tile must stay muted so autoplay of remote camera is allowed.
      if (remoteVideo) remoteVideo.muted = true;

      if (usingWebAudioForVoice && voiceGainNode && audioCtx && audioCtx.state === 'running') {
        voiceGainNode.gain.value = voiceVolume;
        if (remoteAudio) {
          remoteAudio.muted = true;
        }
        return;
      }

      if (remoteAudio) {
        remoteAudio.muted = false;
        try {
          remoteAudio.volume = Math.max(0, Math.min(1, voiceVolume));
        } catch (_err) {
          // Safe no-op on iOS
        }
        if (remoteAudio.srcObject) {
          safePlayRemoteAudio();
        }
      }
    }

    function teardownDuckAnalyser() {
      if (remoteSourceNode) {
        try {
          remoteSourceNode.disconnect();
        } catch (_e) {}
        remoteSourceNode = null;
      }
      if (analyserNode) {
        try {
          analyserNode.disconnect();
        } catch (_e) {}
        analyserNode = null;
      }
      if (voiceGainNode) {
        try {
          voiceGainNode.disconnect();
        } catch (_e) {}
        voiceGainNode = null;
      }
      usingWebAudioForVoice = false;
      analyserData = null;
    }

    function setupDuckAnalyser(audioTrack) {
      teardownDuckAnalyser();
      if (!audioTrack) return;

      const ctx = ensureAudioContext();
      if (!ctx) return;

      try {
        // Avoid audioTrack.clone() which breaks remote WebRTC audio on iOS Safari / WebKit.
        const duckStream = new MediaStream([audioTrack]);
        remoteSourceNode = ctx.createMediaStreamSource(duckStream);
        analyserNode = ctx.createAnalyser();
        analyserNode.fftSize = 512;
        analyserNode.smoothingTimeConstant = 0.78;
        analyserData = new Uint8Array(analyserNode.fftSize);
        remoteSourceNode.connect(analyserNode);
        // Analyser only — playback goes through <audio id="remoteAudio">.
      } catch (_err) {
        teardownDuckAnalyser();
      }
    }

    function bindRemoteMedia(stream) {
      if (!stream) return;
      remoteStream = stream;

      const remoteVideo = elements.remoteVideo;
      if (remoteVideo) {
        if (remoteVideo.srcObject !== stream) {
          remoteVideo.srcObject = stream;
        }
        remoteVideo.muted = true;
        remoteVideo.play().catch(() => {});
      }

      const audioTracks = stream.getAudioTracks().filter((t) => t.readyState !== 'ended');
      const remoteAudio = elements.remoteAudio;
      if (remoteAudio) {
        if (audioTracks.length > 0) {
          const primaryTrack = audioTracks[0];
          // Avoid reassigning srcObject if the same audio track is already bound (prevents glitches on cam toggle).
          if (boundAudioTrackId !== primaryTrack.id || !remoteAudio.srcObject) {
            boundAudioTrackId = primaryTrack.id;
            const audioOnly = new MediaStream([primaryTrack]);
            remoteAudio.srcObject = audioOnly;
            setupDuckAnalyser(primaryTrack);
            startDuckingMonitor();
          }
          syncRemoteAudioRouting();
        } else {
          boundAudioTrackId = null;
          remoteAudio.srcObject = null;
          teardownDuckAnalyser();
        }
      }
    }

    function startDuckingMonitor() {
      if (duckTimer) return;
      duckTimer = setInterval(() => {
        if (!autoDuckEnabled || !analyserNode || !analyserData) {
          if (currentDuckFactor !== 1.0) {
            currentDuckFactor = 1.0;
            player.setDuckFactor(1.0);
          }
          setSpeakingIndicator(false);
          return;
        }

        analyserNode.getByteTimeDomainData(analyserData);
        let sumSq = 0;
        for (let i = 0; i < analyserData.length; i += 1) {
          const normalized = (analyserData[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / analyserData.length);
        const now = Date.now();
        if (rms > 0.022) {
          lastSpeechAt = now;
        }
        const isSpeaking = now - lastSpeechAt < 650;
        setSpeakingIndicator(isSpeaking);

        const targetDuck = isSpeaking ? 0.28 : 1.0;
        const step = isSpeaking ? 0.45 : 0.16;
        currentDuckFactor = currentDuckFactor + (targetDuck - currentDuckFactor) * step;
        if (Math.abs(1.0 - currentDuckFactor) < 0.01 && !isSpeaking) {
          currentDuckFactor = 1.0;
        }
        player.setDuckFactor(currentDuckFactor);
      }, 65);
    }

    function setSpeakingIndicator(active) {
      if (elements.callPipOverlay) {
        elements.callPipOverlay.classList.toggle('is-speaking', Boolean(active));
      }
      if (elements.remoteSpeakingDot) {
        elements.remoteSpeakingDot.hidden = !active;
      }
    }

    function updateCallUi() {
      const {
        toggleMicBtn,
        micOnIcon,
        micOffIcon,
        micBtnLabel,
        toggleCamBtn,
        camBtnLabel,
        callStatusBadge,
        callPipOverlay,
        remotePlaceholder,
        remoteInitial,
        localVideo
      } = elements;

      if (toggleMicBtn) {
        toggleMicBtn.setAttribute('aria-pressed', String(micActive));
        toggleMicBtn.disabled = false;
      }
      if (micOnIcon) micOnIcon.hidden = !micActive;
      if (micOffIcon) micOffIcon.hidden = micActive;
      if (micBtnLabel) micBtnLabel.textContent = micActive ? 'Mic On' : 'Mic';

      if (toggleCamBtn) {
        toggleCamBtn.setAttribute('aria-pressed', String(camActive));
      }
      if (camBtnLabel) camBtnLabel.textContent = camActive ? 'Cam On' : 'Câmera';

      if (remoteInitial) {
        remoteInitial.textContent = (partnerName || 'C').trim().charAt(0).toUpperCase() || 'C';
      }

      // A remote video track only carries an image while it is live AND unmuted (receiving frames).
      const remoteLiveVideo = Boolean(
        remoteStream &&
          remoteStream.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
      );

      if (remotePlaceholder) {
        remotePlaceholder.hidden = remoteLiveVideo;
      }

      if (localVideo) {
        localVideo.hidden = !camActive;
      }

      const showPip = Boolean(
        camActive || micActive || partnerMicActive || partnerHasAudio || partnerHasVideo || remoteLiveVideo
      );
      if (callPipOverlay) {
        const wasHidden = callPipOverlay.hidden;
        callPipOverlay.hidden = !showPip;
        if (showPip && wasHidden && pipLayout) {
          applyPipLayout();
        }
      }

      if (callStatusBadge) {
        callStatusBadge.classList.remove('is-live');
        if (!partnerConnected) {
          callStatusBadge.textContent = 'Aguardando outra pessoa entrar...';
        } else if (pc && (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')) {
          const routeTag =
            activeRouteType === 'relay'
              ? ' (TURN)'
              : activeRouteType === 'host'
                ? ' (LAN)'
                : activeRouteType
                  ? ' (P2P)'
                  : '';
          callStatusBadge.textContent = `Conectado • voz pronta${routeTag}`;
          callStatusBadge.classList.add('is-live');
        } else if (pc && (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected')) {
          callStatusBadge.textContent = 'Reconectando voz...';
        } else if (pc && (pc.connectionState === 'connecting' || pc.iceConnectionState === 'checking')) {
          callStatusBadge.textContent = 'Conectando voz/câmera...';
        } else if (pc && (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed')) {
          callStatusBadge.textContent = hasTurnRelay
            ? 'Reconectando P2P — tentando nova rota...'
            : 'Falha P2P — configure TURN (regiões distintas)';
        } else {
          callStatusBadge.textContent = hasTurnRelay
            ? 'Voz pronta (TURN ativo)'
            : 'Voz pronta (só STUN — TURN recomendado)';
        }
      }
    }

    function sendWebRtcSignal(type, payload) {
      const msg = { type, payload };
      if (activePartnerSocketId) {
        msg.targetSocketId = activePartnerSocketId;
      }
      emitSocket(SOCKET_EVENTS.WEBRTC_SIGNAL, msg);
    }

    function broadcastCallState() {
      sendWebRtcSignal('call-state', {
        ready: true,
        micActive,
        camActive
      });
    }

    function describeLocalSdp(desc) {
      if (!desc) return null;
      return { type: desc.type, sdp: desc.sdp };
    }

    function findTransceiver(peer, kind) {
      if (!peer || typeof peer.getTransceivers !== 'function') return null;
      const list = peer.getTransceivers().filter((t) => {
        if (!t || t.stopped || t.currentDirection === 'stopped') return false;
        const rKind = t.receiver && t.receiver.track ? t.receiver.track.kind : null;
        const sKind = t.sender && t.sender.track ? t.sender.track.kind : null;
        return rKind === kind || sKind === kind;
      });
      if (list.length === 0) return null;
      const associated = list.find((t) => t.mid !== null && t.mid !== undefined);
      return associated || list[0];
    }

    function ensureTransceiver(peer, kind, initialDirection) {
      const existing = findTransceiver(peer, kind);
      if (existing) return existing;
      return peer.addTransceiver(kind, { direction: initialDirection || 'recvonly' });
    }

    async function syncLocalTracksToPeer(peer) {
      if (!peer || peer.signalingState === 'closed') return;

      const syncKind = async (kind, track) => {
        const hasLiveTrack = Boolean(track && track.readyState === 'live');
        if (!hasLiveTrack && role !== 'host') {
          const existing = findTransceiver(peer, kind);
          if (existing && existing.sender && existing.sender.track) {
            existing.direction = 'recvonly';
            await existing.sender.replaceTrack(null).catch(() => {});
          }
          return;
        }

        const primary = ensureTransceiver(peer, kind, hasLiveTrack ? 'sendrecv' : 'recvonly');
        // Clean up any unassociated duplicate transceivers of the same kind when an associated mid exists.
        if (primary && primary.mid !== null && typeof peer.getTransceivers === 'function') {
          for (const tr of peer.getTransceivers()) {
            if (!tr || tr === primary || tr.stopped || tr.mid !== null) continue;
            const rKind = tr.receiver && tr.receiver.track ? tr.receiver.track.kind : null;
            const sKind = tr.sender && tr.sender.track ? tr.sender.track.kind : null;
            if (rKind === kind || sKind === kind) {
              if (tr.sender && tr.sender.track) {
                await tr.sender.replaceTrack(null).catch(() => {});
              }
              try {
                tr.stop();
              } catch (_e) {}
            }
          }
        }

        if (hasLiveTrack) {
          primary.direction = 'sendrecv';
          if (primary.sender.track !== track) {
            await primary.sender.replaceTrack(track);
          }
        } else {
          if (primary.direction !== 'recvonly') {
            primary.direction = 'recvonly';
          }
          if (primary.sender && primary.sender.track) {
            await primary.sender.replaceTrack(null).catch(() => {});
          }
        }
      };

      await syncKind('audio', localAudioTrack);
      await syncKind('video', localVideoTrack);
    }

    function scheduleRenegotiation(opts = {}) {
      const wantsIceRestart = Boolean(opts && opts.iceRestart);
      if (wantsIceRestart) {
        iceRestartPending = true;
      }
      if (renegotiateTimer) clearTimeout(renegotiateTimer);
      renegotiateTimer = setTimeout(() => {
        renegotiateTimer = null;
        const doIceRestart = iceRestartPending;
        iceRestartPending = false;
        enqueueSignalTask(() => triggerRenegotiationIfNeeded({ iceRestart: doIceRestart }));
      }, 60);
    }

    async function refreshActiveRouteStats(peer) {
      if (!peer || peer !== pc || typeof peer.getStats !== 'function') return null;
      try {
        const stats = await peer.getStats();
        let selectedPair = null;
        stats.forEach((report) => {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            selectedPair = stats.get(report.selectedCandidatePairId) || selectedPair;
          }
        });
        if (!selectedPair) {
          stats.forEach((report) => {
            if (report.type === 'candidate-pair' && (report.selected || report.nominated) && report.state === 'succeeded') {
              selectedPair = report;
            }
          });
        }
        if (!selectedPair) return null;
        const localCand = selectedPair.localCandidateId ? stats.get(selectedPair.localCandidateId) : null;
        const remoteCand = selectedPair.remoteCandidateId ? stats.get(selectedPair.remoteCandidateId) : null;
        const localType = localCand && localCand.candidateType ? localCand.candidateType : null;
        const remoteType = remoteCand && remoteCand.candidateType ? remoteCand.candidateType : null;
        const nextRoute =
          localType === 'relay' || remoteType === 'relay'
            ? 'relay'
            : localType || remoteType || null;
        if (nextRoute && nextRoute !== activeRouteType) {
          activeRouteType = nextRoute;
          emitTelemetry(
            'connected-route',
            `Voz conectada via rota ${nextRoute === 'relay' ? 'TURN (relay)' : nextRoute} (local=${localType || '?'}, remoto=${remoteType || '?'})`,
            'info',
            {
              route: nextRoute,
              localType,
              remoteType,
              rttMs: selectedPair.currentRoundTripTime
                ? Math.round(selectedPair.currentRoundTripTime * 1000)
                : null
            }
          );
          updateCallUi();
        }
        return { selectedPair, localType, remoteType, route: nextRoute };
      } catch (_err) {
        return null;
      }
    }

    function requestOrRunIceRestart(reason) {
      if (!joined || !partnerConnected) return;
      emitTelemetry('ice-restart', `Iniciando recuperação ICE (${reason})`, 'warn', {
        reason,
        role,
        attempt: recoveryAttempts
      });

      if (role === 'host') {
        scheduleRenegotiation({ iceRestart: true });
      } else {
        sendWebRtcSignal('request-ice-restart', { reason });
      }

      if (failedRebuildTimer) clearTimeout(failedRebuildTimer);
      failedRebuildTimer = setTimeout(() => {
        failedRebuildTimer = null;
        if (!joined || !partnerConnected) return;
        const stillUnhealthy =
          !pc ||
          pc.connectionState === 'disconnected' ||
          pc.connectionState === 'failed' ||
          pc.connectionState === 'closed' ||
          pc.iceConnectionState === 'disconnected' ||
          pc.iceConnectionState === 'failed';
        if (stillUnhealthy && recoveryAttempts < 4) {
          rebuildPeerConnection(`${reason}-fallback`);
        }
      }, 8000);
    }

    function rebuildPeerConnection(reason) {
      if (!joined || !partnerConnected) return Promise.resolve();
      recoveryAttempts += 1;
      emitTelemetry(
        'pc-rebuild',
        `Reconstruindo conexão P2P com novas credenciais ICE (${reason}, tentativa ${recoveryAttempts})`,
        'warn',
        { reason, attempt: recoveryAttempts }
      );
      return enqueueSignalTask(async () => {
        if (!joined || !partnerConnected) return;
        closePeerConnection(`rebuild:${reason}`);
        const newPeer = await ensurePeerConnection({ forceRefreshIce: true });
        if (!newPeer) return;
        if (role === 'host') {
          await triggerRenegotiationIfNeeded({ iceRestart: false });
        } else {
          broadcastCallState();
        }
      });
    }

    function wirePeerConnection(peer) {
      remoteStream = new MediaStream();
      boundAudioTrackId = null;
      bindRemoteMedia(remoteStream);

      peer.onicecandidate = (event) => {
        if (peer !== pc) return;
        if (event.candidate) {
          sendWebRtcSignal(
            'candidate',
            event.candidate.toJSON ? event.candidate.toJSON() : event.candidate
          );
        }
      };

      peer.onnegotiationneeded = () => {
        if (!joined || !partnerConnected || !pc || pc !== peer) return;
        scheduleRenegotiation();
      };

      peer.onsignalingstatechange = () => {
        if (!pc || pc !== peer) return;
        if (peer.signalingState === 'stable' && renegotiationPending) {
          renegotiationPending = false;
          scheduleRenegotiation({ iceRestart: iceRestartPending });
        }
      };

      peer.ontrack = (event) => {
        if (!pc || pc !== peer) return;
        if (!remoteStream) {
          remoteStream = new MediaStream();
        }
        const track = event.track;
        const already = remoteStream.getTracks().some((t) => t.id === track.id);
        if (!already) {
          remoteStream.addTrack(track);
        }

        if (track.kind === 'audio') {
          partnerHasAudio = true;
          emitTelemetry('remote-audio-track', 'Faixa de áudio remoto recebida.', 'info', {
            muted: track.muted,
            readyState: track.readyState
          });
          track.onunmute = () => {
            partnerHasAudio = true;
            bindRemoteMedia(remoteStream);
            updateCallUi();
          };
          track.onmute = () => {
            updateCallUi();
          };
        } else if (track.kind === 'video') {
          partnerHasVideo = true;
          track.onunmute = () => {
            partnerHasVideo = true;
            updateCallUi();
          };
          track.onmute = () => {
            updateCallUi();
          };
        }

        track.onended = () => {
          if (remoteStream) {
            try {
              remoteStream.removeTrack(track);
            } catch (_e) {}
          }
          if (track.kind === 'video') partnerHasVideo = false;
          if (track.kind === 'audio') partnerHasAudio = false;
          bindRemoteMedia(remoteStream);
          updateCallUi();
        };

        bindRemoteMedia(remoteStream);
        updateCallUi();
      };

      const handleConnectionHealthChange = () => {
        if (!pc || pc !== peer) return;
        const connState = peer.connectionState || 'new';
        const iceState = peer.iceConnectionState || 'new';
        const stateKey = `${connState}/${iceState}`;

        if (stateKey !== lastStateTelemetryKey) {
          lastStateTelemetryKey = stateKey;
          const level =
            connState === 'failed' || iceState === 'failed'
              ? 'error'
              : connState === 'disconnected' || iceState === 'disconnected'
                ? 'warn'
                : 'info';
          emitTelemetry(
            'connection-state',
            `Estado WebRTC: connection=${connState}, ice=${iceState}`,
            level,
            { connectionState: connState, iceConnectionState: iceState, hasTurnRelay }
          );
        }

        const isConnected =
          connState === 'connected' ||
          iceState === 'connected' ||
          iceState === 'completed';

        if (isConnected) {
          clearRecoveryTimers();
          recoveryAttempts = 0;
          refreshActiveRouteStats(peer);
          updateCallUi();
          return;
        }

        if (connState === 'disconnected' || iceState === 'disconnected') {
          if (!disconnectedRecoveryTimer && partnerConnected && joined) {
            disconnectedRecoveryTimer = setTimeout(() => {
              disconnectedRecoveryTimer = null;
              if (!pc || pc !== peer || !partnerConnected || !joined) return;
              if (
                peer.connectionState === 'disconnected' ||
                peer.iceConnectionState === 'disconnected' ||
                peer.connectionState === 'failed' ||
                peer.iceConnectionState === 'failed'
              ) {
                requestOrRunIceRestart('ice-disconnected-timeout');
              }
            }, 4000);
          }
          updateCallUi();
          return;
        }

        if (connState === 'failed' || iceState === 'failed') {
          if (disconnectedRecoveryTimer) {
            clearTimeout(disconnectedRecoveryTimer);
            disconnectedRecoveryTimer = null;
          }
          const now = Date.now();
          if (now - lastConnectionToastAt > 10_000) {
            lastConnectionToastAt = now;
            onToast?.(
              hasTurnRelay
                ? 'Conexão de voz instável — tentando reconectar automaticamente...'
                : 'Conexão de voz falhou entre regiões. Verifique o servidor TURN (.env).',
              true
            );
          }

          if (partnerConnected && joined) {
            if (recoveryAttempts === 0) {
              recoveryAttempts = 1;
              requestOrRunIceRestart('ice-failed');
            } else if (recoveryAttempts < 4 && !failedRebuildTimer) {
              const delayMs = Math.min(10_000, recoveryAttempts * 2500);
              failedRebuildTimer = setTimeout(() => {
                failedRebuildTimer = null;
                if (!pc || pc !== peer || !partnerConnected || !joined) return;
                if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') {
                  rebuildPeerConnection('ice-failed-retry');
                }
              }, delayMs);
            }
          }
        }

        updateCallUi();
      };

      peer.onconnectionstatechange = handleConnectionHealthChange;
      peer.oniceconnectionstatechange = handleConnectionHealthChange;
    }

    function closePeerConnection(reason = 'reset') {
      clearRecoveryTimers();
      if (renegotiateTimer) {
        clearTimeout(renegotiateTimer);
        renegotiateTimer = null;
      }
      if (pc) {
        emitTelemetry('pc-closed', `Encerrando RTCPeerConnection (${reason})`, 'info', { reason });
        try {
          pc.onicecandidate = null;
          pc.onnegotiationneeded = null;
          pc.onsignalingstatechange = null;
          pc.ontrack = null;
          pc.onconnectionstatechange = null;
          pc.oniceconnectionstatechange = null;
          pc.close();
        } catch (_err) {
          // ignore
        }
      }
      pc = null;
      remoteStream = null;
      boundAudioTrackId = null;
      activeRouteType = null;
      lastStateTelemetryKey = '';
      iceCandidateQueue = [];
      makingOffer = false;
      ignoreOffer = false;
      isSettingRemoteAnswerPending = false;
      renegotiationPending = false;
      iceRestartPending = false;
      partnerHasAudio = false;
      partnerHasVideo = false;
      if (elements.remoteAudio) {
        elements.remoteAudio.srcObject = null;
      }
      if (elements.remoteVideo) {
        elements.remoteVideo.srcObject = null;
      }
      teardownDuckAnalyser();
      updateCallUi();
    }

    async function ensurePeerConnection(opts = {}) {
      if (pc && pc.signalingState !== 'closed') return pc;
      if (pcPromise) return pcPromise;
      if (typeof global.RTCPeerConnection === 'undefined') {
        onToast?.('WebRTC não disponível neste navegador.', true);
        return null;
      }

      const forceRefreshIce = Boolean(opts && opts.forceRefreshIce);
      pcPromise = (async () => {
        const config = await loadRtcConfig({ forceRefresh: forceRefreshIce });
        if (pc && pc.signalingState !== 'closed') return pc;
        const created = new global.RTCPeerConnection(config);
        pc = created;
        wirePeerConnection(created);
        await syncLocalTracksToPeer(created);
        return created;
      })()
        .catch((err) => {
          emitTelemetry(
            'pc-create-error',
            `Falha ao criar RTCPeerConnection: ${err && err.message ? err.message : String(err)}`,
            'error'
          );
          return null;
        })
        .finally(() => {
          pcPromise = null;
        });

      return pcPromise;
    }

    async function flushIceCandidates() {
      if (!pc || !pc.remoteDescription) return;
      while (iceCandidateQueue.length > 0) {
        const candidate = iceCandidateQueue.shift();
        try {
          await pc.addIceCandidate(new global.RTCIceCandidate(candidate));
        } catch (err) {
          if (!ignoreOffer) {
            emitTelemetry(
              'ice-candidate-error',
              `Candidato ICE descartado: ${err && err.message ? err.message : 'erro'}`,
              'warn'
            );
          }
        }
      }
    }

    async function triggerRenegotiationIfNeeded(opts = {}) {
      const iceRestart = Boolean(opts && opts.iceRestart);
      if (!pc || pc.signalingState === 'closed' || !joined || !partnerConnected) return;
      if (pc.signalingState !== 'stable') {
        renegotiationPending = true;
        if (iceRestart) iceRestartPending = true;
        return;
      }
      try {
        await syncLocalTracksToPeer(pc);
        makingOffer = true;
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        if (!pc || pc.signalingState === 'closed') return;
        await pc.setLocalDescription(offer);
        const desc = describeLocalSdp(pc.localDescription);
        if (desc) {
          sendWebRtcSignal('offer', desc);
        }
      } catch (err) {
        emitTelemetry(
          'offer-error',
          `Falha ao criar/enviar offer WebRTC: ${err && err.message ? err.message : String(err)}`,
          'warn'
        );
      } finally {
        makingOffer = false;
      }
    }

    async function processWebRtcSignal(data) {
      if (!data || !joined) return;
      const { type, payload, fromSocketId, fromRole } = data;

      // Ignore signals from our own role (e.g., Host PC vs Host Mobile)
      if (fromRole && fromRole === role) return;

      // Detect partner socket replacement (page reload / network switch before old ghost socket timed out)
      if (fromSocketId) {
        if (activePartnerSocketId && fromSocketId !== activePartnerSocketId) {
          const isCurrentlyHealthy = Boolean(
            pc &&
              (pc.connectionState === 'connected' ||
                pc.iceConnectionState === 'connected' ||
                pc.iceConnectionState === 'completed')
          );
          // If Guest already has a healthy voice call with Host PC, don't tear it down just because Host Mobile opened.
          if (role === 'guest' && isCurrentlyHealthy && type !== 'offer') {
            return;
          }
          const isNewSessionSignal =
            type === 'offer' ||
            (type === 'call-state' && payload && payload.ready) ||
            type === 'request-ice-restart';
          if (isNewSessionSignal) {
            emitTelemetry(
              'partner-socket-changed',
              `Parceiro trocou de sessão (${activePartnerSocketId.slice(0, 6)} → ${fromSocketId.slice(0, 6)}); reiniciando P2P.`,
              'info'
            );
            activePartnerSocketId = fromSocketId;
            closePeerConnection('partner-socket-changed');
          } else {
            // Stale answer/candidate from old disconnected socket -> ignore cleanly.
            return;
          }
        } else if (!activePartnerSocketId) {
          activePartnerSocketId = fromSocketId;
        }
      }

      if (type === 'call-state') {
        if (payload && typeof payload.micActive === 'boolean') {
          partnerMicActive = payload.micActive;
        }
        if (payload && typeof payload.camActive === 'boolean') {
          partnerHasVideo = payload.camActive;
        }
        if (payload && payload.ready && partnerConnected) {
          await ensurePeerConnection();
          if (role === 'host') {
            await triggerRenegotiationIfNeeded();
          }
        }
        updateCallUi();
        return;
      }

      if (type === 'request-ice-restart') {
        if (role === 'host' && partnerConnected) {
          const reason = (payload && payload.reason) || 'guest-request';
          emitTelemetry('guest-ice-restart-req', `Convidado solicitou ICE restart (${reason})`, 'warn');
          if (!pc || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed' || pc.connectionState === 'closed') {
            closePeerConnection('guest-requested-rebuild');
            const fresh = await ensurePeerConnection({ forceRefreshIce: true });
            if (fresh) {
              await triggerRenegotiationIfNeeded({ iceRestart: false });
            }
          } else {
            await triggerRenegotiationIfNeeded({ iceRestart: true });
          }
        }
        return;
      }

      const peer = await ensurePeerConnection();
      if (!peer) return;

      const polite = role === 'guest';

      try {
        if (type === 'offer' || type === 'answer') {
          const description = new global.RTCSessionDescription(payload);
          const readyForOffer =
            !makingOffer &&
            (peer.signalingState === 'stable' || isSettingRemoteAnswerPending);
          const offerCollision = description.type === 'offer' && !readyForOffer;

          ignoreOffer = !polite && offerCollision;
          if (ignoreOffer) {
            emitTelemetry('offer-collision-ignored', 'Colisão de offer ignorada (Host impolite).', 'info');
            return;
          }

          if (offerCollision && polite && peer.signalingState === 'have-local-offer') {
            await peer.setLocalDescription({ type: 'rollback' }).catch(() => {});
          }

          isSettingRemoteAnswerPending = description.type === 'answer';
          try {
            await peer.setRemoteDescription(description);
          } finally {
            isSettingRemoteAnswerPending = false;
          }
          await flushIceCandidates();

          if (description.type === 'offer') {
            // Reconcile local mic/cam tracks onto the remote-associated transceivers before answering.
            await syncLocalTracksToPeer(peer);
            const answer = await peer.createAnswer();
            await peer.setLocalDescription(answer);
            const answerDesc = describeLocalSdp(peer.localDescription);
            if (answerDesc) {
              sendWebRtcSignal('answer', answerDesc);
            }
          }

          if (peer.signalingState === 'stable' && renegotiationPending) {
            renegotiationPending = false;
            scheduleRenegotiation({ iceRestart: iceRestartPending });
          }
        } else if (type === 'candidate') {
          if (!payload) return;
          if (!peer.remoteDescription) {
            if (iceCandidateQueue.length < 150) {
              iceCandidateQueue.push(payload);
            }
          } else {
            try {
              await peer.addIceCandidate(new global.RTCIceCandidate(payload));
            } catch (err) {
              if (!ignoreOffer) throw err;
            }
          }
        }
      } catch (err) {
        emitTelemetry(
          'signal-handling-error',
          `Erro ao processar sinal WebRTC (${type}): ${err && err.message ? err.message : String(err)}`,
          'warn'
        );
        if (type === 'offer' && peer.signalingState !== 'stable') {
          await peer.setLocalDescription({ type: 'rollback' }).catch(() => {});
        }
      }
    }

    function handleWebRtcSignal(data) {
      return enqueueSignalTask(() => processWebRtcSignal(data));
    }

    async function toggleMic() {
      ensureAudioContext();
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        onToast?.('Microfone indisponível neste navegador (precisa de HTTPS ou localhost).', true);
        return;
      }
      const peer = await ensurePeerConnection();

      if (!micActive) {
        if (localAudioTrack && localAudioTrack.readyState === 'live') {
          localAudioTrack.enabled = true;
          micActive = true;
          if (peer) {
            await syncLocalTracksToPeer(peer);
            const tr = findTransceiver(peer, 'audio');
            if (tr && tr.currentDirection !== 'sendrecv' && tr.currentDirection !== 'sendonly') {
              scheduleRenegotiation();
            }
          }
        } else {
          try {
            const stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
              }
            });
            localAudioTrack = stream.getAudioTracks()[0] || null;
            if (localAudioTrack && peer) {
              localAudioTrack.enabled = true;
              await syncLocalTracksToPeer(peer);
              micActive = true;
              emitTelemetry('mic-enabled', 'Microfone local ativado.', 'info');
              scheduleRenegotiation();
            }
          } catch (err) {
            onToast?.('Não foi possível acessar o microfone. Verifique a permissão.', true);
            emitTelemetry(
              'mic-permission-error',
              `Erro ao acessar microfone: ${err && err.name ? err.name : 'permissão negada'}`,
              'warn'
            );
            micActive = false;
          }
        }
      } else {
        if (localAudioTrack) {
          localAudioTrack.enabled = false;
        }
        micActive = false;
        emitTelemetry('mic-muted', 'Microfone local silenciado.', 'info');
      }

      updateCallUi();
      broadcastCallState();
    }

    async function toggleCamera() {
      ensureAudioContext();
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        onToast?.('Câmera indisponível neste navegador (precisa de HTTPS ou localhost).', true);
        return;
      }
      const peer = await ensurePeerConnection();

      if (!camActive) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: 'user',
              width: { ideal: 640 },
              height: { ideal: 480 },
              frameRate: { ideal: 24 }
            }
          });
          localVideoTrack = stream.getVideoTracks()[0] || null;
          if (!localVideoTrack || !peer) {
            if (localVideoTrack) {
              localVideoTrack.stop();
              localVideoTrack = null;
            }
            onToast?.('Não foi possível publicar a câmera na chamada.', true);
            camActive = false;
          } else {
            localPreviewStream = new MediaStream([localVideoTrack]);
            if (elements.localVideo) {
              elements.localVideo.srcObject = localPreviewStream;
              elements.localVideo.play().catch(() => {});
            }
            await syncLocalTracksToPeer(peer);
            camActive = true;
            emitTelemetry('cam-enabled', 'Câmera local ativada.', 'info');
            scheduleRenegotiation();
          }
        } catch (err) {
          onToast?.('Não foi possível ativar a câmera. Verifique a permissão.', true);
          emitTelemetry(
            'cam-permission-error',
            `Erro ao ativar câmera: ${err && err.name ? err.name : 'permissão negada'}`,
            'warn'
          );
          camActive = false;
        }
      } else {
        if (localVideoTrack) {
          localVideoTrack.stop();
          localVideoTrack = null;
        }
        if (elements.localVideo) {
          elements.localVideo.srcObject = null;
        }
        if (peer) {
          const videoTr = findTransceiver(peer, 'video');
          if (videoTr) {
            videoTr.direction = 'recvonly';
            await videoTr.sender.replaceTrack(null).catch(() => {});
            scheduleRenegotiation();
          }
        }
        camActive = false;
        emitTelemetry('cam-disabled', 'Câmera local desligada.', 'info');
      }

      updateCallUi();
      broadcastCallState();
    }

    // ---------------------------------------------------------------------
    // Free-floating camera window: drag anywhere + resize from any corner
    // ---------------------------------------------------------------------
    const PIP_STORAGE_KEY = 'paestream_camera_pip_v1';
    const PIP_MARGIN = 6;
    const PIP_MIN_W = 96;
    const PIP_MIN_H = 68;
    const PIP_COLLAPSED = 48;
    let pipLayout = null; // { width, height, anchorX, anchorY } — anchors in [0, 1]

    function clampNum(value, min, max) {
      if (max < min) return min;
      return Math.min(max, Math.max(min, value));
    }

    function clamp01(value) {
      return clampNum(Number(value) || 0, 0, 1);
    }

    function getStageSize() {
      const stage = elements.playerStage;
      if (!stage) return null;
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      if (!w || !h) return null;
      return { w, h };
    }

    function loadPipLayout() {
      try {
        const raw = global.localStorage.getItem(PIP_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed) return null;
        const values = [parsed.width, parsed.height, parsed.anchorX, parsed.anchorY].map(Number);
        if (!values.every((v) => Number.isFinite(v))) return null;
        return {
          width: Math.max(PIP_MIN_W, values[0]),
          height: Math.max(PIP_MIN_H, values[1]),
          anchorX: clamp01(values[2]),
          anchorY: clamp01(values[3])
        };
      } catch (_err) {
        return null;
      }
    }

    function savePipLayout() {
      if (!pipLayout) return;
      try {
        global.localStorage.setItem(PIP_STORAGE_KEY, JSON.stringify(pipLayout));
      } catch (_err) {
        // Ignore storage restrictions
      }
    }

    function layoutFromBox(left, top, boxW, boxH, width, height, size) {
      const freeX = Math.max(0, size.w - PIP_MARGIN * 2 - boxW);
      const freeY = Math.max(0, size.h - PIP_MARGIN * 2 - boxH);
      return {
        width: Math.max(PIP_MIN_W, width),
        height: Math.max(PIP_MIN_H, height),
        anchorX: freeX > 0 ? clamp01((left - PIP_MARGIN) / freeX) : 0,
        anchorY: freeY > 0 ? clamp01((top - PIP_MARGIN) / freeY) : 0
      };
    }

    function captureLayoutFromDom() {
      const overlay = elements.callPipOverlay;
      const stage = elements.playerStage;
      const size = getStageSize();
      if (!overlay || !stage || !size) return null;
      const stageRect = stage.getBoundingClientRect();
      const rect = overlay.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return layoutFromBox(
        rect.left - stageRect.left,
        rect.top - stageRect.top,
        rect.width,
        rect.height,
        rect.width,
        rect.height,
        size
      );
    }

    function applyPipLayout() {
      const overlay = elements.callPipOverlay;
      const size = getStageSize();
      if (!overlay || !pipLayout || !size) return;
      const collapsed = overlay.classList.contains('is-collapsed');
      const width = clampNum(pipLayout.width, PIP_MIN_W, size.w - PIP_MARGIN * 2);
      const height = clampNum(pipLayout.height, PIP_MIN_H, size.h - PIP_MARGIN * 2);
      const boxW = collapsed ? PIP_COLLAPSED : width;
      const boxH = collapsed ? PIP_COLLAPSED : height;
      const freeX = Math.max(0, size.w - PIP_MARGIN * 2 - boxW);
      const freeY = Math.max(0, size.h - PIP_MARGIN * 2 - boxH);
      overlay.style.width = `${Math.round(width)}px`;
      overlay.style.height = `${Math.round(height)}px`;
      overlay.style.left = `${Math.round(PIP_MARGIN + freeX * pipLayout.anchorX)}px`;
      overlay.style.top = `${Math.round(PIP_MARGIN + freeY * pipLayout.anchorY)}px`;
      overlay.style.right = 'auto';
      overlay.style.bottom = 'auto';
    }

    function setupCameraPipInteractions() {
      const overlay = elements.callPipOverlay;
      const stage = elements.playerStage;
      if (!overlay || !stage) return;

      pipLayout = loadPipLayout();
      let gesture = null;

      overlay.addEventListener('pointerdown', (e) => {
        // Never let camera gestures toggle the player HUD underneath.
        e.stopPropagation();
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest('.pip-collapse-btn')) return;
        const handle = e.target.closest('[data-resize]');
        if (handle && overlay.classList.contains('is-collapsed')) return;
        if (!getStageSize()) return;

        const stageRect = stage.getBoundingClientRect();
        const rect = overlay.getBoundingClientRect();
        gesture = {
          id: e.pointerId,
          mode: handle ? handle.dataset.resize : 'move',
          startX: e.clientX,
          startY: e.clientY,
          left: rect.left - stageRect.left,
          top: rect.top - stageRect.top,
          width: rect.width,
          height: rect.height,
          moved: false,
          current: null
        };
        overlay.classList.add('is-interacting');
        try {
          overlay.setPointerCapture(e.pointerId);
        } catch (_err) {
          // ignore
        }
        e.preventDefault();
      });

      overlay.addEventListener('pointermove', (e) => {
        if (!gesture || e.pointerId !== gesture.id) return;
        const size = getStageSize();
        if (!size) return;
        const dx = e.clientX - gesture.startX;
        const dy = e.clientY - gesture.startY;
        if (!gesture.moved && Math.hypot(dx, dy) < 3) return;
        gesture.moved = true;

        let { left, top, width, height } = gesture;
        const mode = gesture.mode;

        if (mode === 'move') {
          left = clampNum(gesture.left + dx, PIP_MARGIN, size.w - PIP_MARGIN - gesture.width);
          top = clampNum(gesture.top + dy, PIP_MARGIN, size.h - PIP_MARGIN - gesture.height);
        } else {
          const right = gesture.left + gesture.width;
          const bottom = gesture.top + gesture.height;
          if (mode.includes('e')) {
            width = clampNum(gesture.width + dx, PIP_MIN_W, size.w - PIP_MARGIN - gesture.left);
          }
          if (mode.includes('w')) {
            width = clampNum(gesture.width - dx, PIP_MIN_W, right - PIP_MARGIN);
            left = right - width;
          }
          if (mode.includes('s')) {
            height = clampNum(gesture.height + dy, PIP_MIN_H, size.h - PIP_MARGIN - gesture.top);
          }
          if (mode.includes('n')) {
            height = clampNum(gesture.height - dy, PIP_MIN_H, bottom - PIP_MARGIN);
            top = bottom - height;
          }
          overlay.style.width = `${Math.round(width)}px`;
          overlay.style.height = `${Math.round(height)}px`;
        }

        overlay.style.left = `${Math.round(left)}px`;
        overlay.style.top = `${Math.round(top)}px`;
        overlay.style.right = 'auto';
        overlay.style.bottom = 'auto';
        gesture.current = { left, top, width, height };
      });

      const endGesture = (e) => {
        if (!gesture || e.pointerId !== gesture.id) return;
        overlay.classList.remove('is-interacting');
        try {
          overlay.releasePointerCapture(e.pointerId);
        } catch (_err) {
          // ignore
        }
        const size = getStageSize();
        if (gesture.moved && gesture.current && size) {
          const c = gesture.current;
          const collapsed = overlay.classList.contains('is-collapsed');
          const keepW = collapsed && pipLayout ? pipLayout.width : c.width;
          const keepH = collapsed && pipLayout ? pipLayout.height : c.height;
          pipLayout = layoutFromBox(c.left, c.top, c.width, c.height, keepW, keepH, size);
          savePipLayout();
          applyPipLayout();
        } else if (!gesture.moved && overlay.classList.contains('is-collapsed')) {
          toggleCameraPipCollapsed();
        }
        gesture = null;
      };
      overlay.addEventListener('pointerup', endGesture);
      overlay.addEventListener('pointercancel', endGesture);

      const relayout = () => {
        if (pipLayout) applyPipLayout();
      };
      if (typeof global.ResizeObserver === 'function') {
        try {
          new global.ResizeObserver(relayout).observe(stage);
        } catch (_err) {
          // ignore
        }
      }
      global.addEventListener('resize', relayout);
      global.addEventListener('orientationchange', relayout);
      document.addEventListener('fullscreenchange', relayout);
      document.addEventListener('webkitfullscreenchange', relayout);
      relayout();
    }

    function toggleCameraPipCollapsed() {
      const overlay = elements.callPipOverlay;
      if (!overlay) return;
      if (!pipLayout && !overlay.classList.contains('is-collapsed')) {
        pipLayout = captureLayoutFromDom();
      }
      overlay.classList.toggle('is-collapsed');
      if (pipLayout) {
        applyPipLayout();
        savePipLayout();
      }
    }

    /**
     * Called when the page returns to the foreground (mobile background / tab switch).
     * Resumes audio graph + media elements, reconciles OS-killed tracks and checks ICE health.
     */
    function handleAppResume() {
      if (audioCtx && audioCtx.state !== 'running') {
        audioCtx.resume().catch(() => {});
      }
      [elements.remoteVideo, elements.localVideo].forEach((el) => {
        if (el && el.srcObject) {
          el.play().catch(() => {});
        }
      });
      if (elements.remoteAudio && elements.remoteAudio.srcObject) {
        safePlayRemoteAudio();
      }

      let changed = false;
      if (localVideoTrack && localVideoTrack.readyState === 'ended') {
        localVideoTrack = null;
        localPreviewStream = null;
        camActive = false;
        if (elements.localVideo) elements.localVideo.srcObject = null;
        const videoTr = pc ? findTransceiver(pc, 'video') : null;
        if (videoTr) {
          videoTr.direction = 'recvonly';
          videoTr.sender.replaceTrack(null).catch(() => {});
        }
        changed = true;
      }
      if (localAudioTrack && localAudioTrack.readyState === 'ended') {
        localAudioTrack = null;
        micActive = false;
        const audioTr = pc ? findTransceiver(pc, 'audio') : null;
        if (audioTr) {
          audioTr.direction = 'recvonly';
          audioTr.sender.replaceTrack(null).catch(() => {});
        }
        changed = true;
      }
      if (changed) {
        scheduleRenegotiation();
        broadcastCallState();
        onToast?.('Câmera/microfone foram pausados pelo sistema. Ative novamente se quiser.', false);
      }

      if (joined && partnerConnected) {
        if (
          !pc ||
          pc.connectionState === 'failed' ||
          pc.connectionState === 'closed' ||
          pc.iceConnectionState === 'failed'
        ) {
          rebuildPeerConnection('app-resume');
        } else if (
          pc.connectionState === 'disconnected' ||
          pc.iceConnectionState === 'disconnected'
        ) {
          requestOrRunIceRestart('app-resume');
        }
      }

      if (pipLayout) applyPipLayout();
      updateCallUi();
    }

    function handleSocketDisconnect() {
      clearRecoveryTimers();
      updateCallUi();
    }

    function setMovieVolumePercent(pct) {
      const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
      movieVolume = clamped / 100;
      player.setMovieVolume(movieVolume);
      if (elements.movieVolumeValue) {
        elements.movieVolumeValue.textContent = `${Math.round(clamped)}%`;
      }
    }

    function setVoiceVolumePercent(pct) {
      const clamped = Math.max(0, Math.min(150, Number(pct) || 0));
      voiceVolume = clamped / 100;
      syncRemoteAudioRouting();
      if (elements.voiceVolumeValue) {
        elements.voiceVolumeValue.textContent = `${Math.round(clamped)}%`;
      }
    }

    function setSessionIdentity(nextRole, displayName, socketId) {
      role = nextRole === 'host' ? 'host' : 'guest';
      myName = displayName || (role === 'host' ? 'Lucas' : 'Convidado');
      if (socketId) {
        mySocketId = socketId;
      }
      joined = true;
      loadRtcConfig()
        .then(() => ensurePeerConnection())
        .then(() => {
          updateCallUi();
          broadcastCallState();
        })
        .catch(() => {
          updateCallUi();
          broadcastCallState();
        });
    }

    function updateRoomPresence(state) {
      if (!state) return;
      const wasPartnerConnected = partnerConnected;
      const prevPartnerSocketId = activePartnerSocketId;
      partnerConnected = role === 'host' ? Boolean(state.guestConnected) : Boolean(state.hostConnected);

      let latestPartner = null;
      if (Array.isArray(state.users)) {
        const partners = state.users.filter((u) => u && u.role !== role);
        if (partners.length > 0) {
          const existingActive = prevPartnerSocketId
            ? partners.find((u) => u.id === prevPartnerSocketId)
            : null;
          const isCallHealthy = Boolean(
            pc &&
              (pc.connectionState === 'connected' ||
                pc.iceConnectionState === 'connected' ||
                pc.iceConnectionState === 'completed')
          );
          // Keep current active partner while the call is healthy (e.g., Host Mobile opening alongside Host PC);
          // otherwise prefer the newest partner socket (handles reload before old ghost socket expires).
          latestPartner =
            existingActive && (isCallHealthy || role === 'guest')
              ? existingActive
              : partners[partners.length - 1];
          if (latestPartner && latestPartner.displayName) {
            partnerName = latestPartner.displayName;
          }
        }
      }

      if (!partnerConnected && wasPartnerConnected) {
        partnerMicActive = false;
        partnerHasVideo = false;
        partnerHasAudio = false;
        activePartnerSocketId = null;
        closePeerConnection('partner-disconnected');
      } else if (partnerConnected && latestPartner && latestPartner.id) {
        if (prevPartnerSocketId && latestPartner.id !== prevPartnerSocketId) {
          emitTelemetry(
            'partner-reconnected',
            `Parceiro reconectou com novo socket (${prevPartnerSocketId.slice(0, 6)} → ${latestPartner.id.slice(0, 6)})`,
            'info'
          );
          activePartnerSocketId = latestPartner.id;
          closePeerConnection('partner-replaced');
          if (joined) {
            ensurePeerConnection()
              .then(() => {
                broadcastCallState();
                if (role === 'host') {
                  scheduleRenegotiation();
                }
              })
              .catch(() => {});
          }
        } else {
          activePartnerSocketId = latestPartner.id;
          if (!wasPartnerConnected && joined) {
            ensurePeerConnection()
              .then(() => {
                broadcastCallState();
                // Only Host sends the initial offer to avoid guaranteed simultaneous glare.
                if (role === 'host') {
                  scheduleRenegotiation();
                }
              })
              .catch(() => {});
          }
        }
      } else if (partnerConnected && !wasPartnerConnected && joined) {
        ensurePeerConnection()
          .then(() => {
            broadcastCallState();
            if (role === 'host') {
              scheduleRenegotiation();
            }
          })
          .catch(() => {});
      }

      updateCallUi();
    }

    async function getDiagnostics() {
      const snapshot = {
        role,
        mySocketId,
        partnerConnected,
        activePartnerSocketId,
        hasTurnRelay,
        rtcConfigSource,
        connectionState: pc ? pc.connectionState : 'none',
        iceConnectionState: pc ? pc.iceConnectionState : 'none',
        signalingState: pc ? pc.signalingState : 'none',
        iceGatheringState: pc ? pc.iceGatheringState : 'none',
        activeRouteType: activeRouteType || 'desconhecida',
        micActive,
        camActive,
        partnerMicActive,
        partnerHasAudio,
        partnerHasVideo,
        audioPlaybackBlocked,
        recoveryAttempts,
        audioBytesSent: 0,
        audioBytesReceived: 0,
        audioPacketsLost: 0,
        rttMs: null
      };

      if (pc && typeof pc.getStats === 'function') {
        try {
          const stats = await pc.getStats();
          let selectedPair = null;
          stats.forEach((report) => {
            if (report.type === 'outbound-rtp' && report.kind === 'audio') {
              snapshot.audioBytesSent += Number(report.bytesSent) || 0;
            } else if (report.type === 'inbound-rtp' && report.kind === 'audio') {
              snapshot.audioBytesReceived += Number(report.bytesReceived) || 0;
              snapshot.audioPacketsLost += Number(report.packetsLost) || 0;
            } else if (report.type === 'transport' && report.selectedCandidatePairId) {
              selectedPair = stats.get(report.selectedCandidatePairId) || selectedPair;
            }
          });
          if (!selectedPair) {
            stats.forEach((report) => {
              if (report.type === 'candidate-pair' && (report.selected || report.nominated) && report.state === 'succeeded') {
                selectedPair = report;
              }
            });
          }
          if (selectedPair && Number.isFinite(selectedPair.currentRoundTripTime)) {
            snapshot.rttMs = Math.round(selectedPair.currentRoundTripTime * 1000);
          }
        } catch (_err) {
          // Ignore stats errors
        }
      }

      return snapshot;
    }

    // Wire UI events
    startDuckingMonitor();
    setupCameraPipInteractions();

    elements.toggleMicBtn?.addEventListener('click', () => {
      toggleMic();
    });

    elements.toggleCamBtn?.addEventListener('click', () => {
      toggleCamera();
    });

    elements.pipCollapseBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCameraPipCollapsed();
    });

    elements.movieVolumeSlider?.addEventListener('input', (e) => {
      setMovieVolumePercent(e.target.value);
    });

    elements.voiceVolumeSlider?.addEventListener('input', (e) => {
      setVoiceVolumePercent(e.target.value);
    });

    elements.autoDuckToggle?.addEventListener('change', (e) => {
      autoDuckEnabled = Boolean(e.target.checked);
      if (!autoDuckEnabled) {
        currentDuckFactor = 1.0;
        player.setDuckFactor(1.0);
        setSpeakingIndicator(false);
      }
    });

    return {
      unlockAudio,
      setSessionIdentity,
      updateRoomPresence,
      handleWebRtcSignal,
      handleAppResume,
      handleSocketDisconnect,
      getDiagnostics,
      setMovieVolumePercent,
      setVoiceVolumePercent
    };
  }

  global.PaeStreamComms = {
    createCommsController
  };
})(window);
