/* ==========================================================================
   Call Santa — Native WebSocket + Web Audio API (iOS Safari Compatible)
   No external JS SDKs or ESM imports.
   ========================================================================== */

(function () {
  'use strict';

  // ElevenLabs Conversational AI Configuration
  var AGENT_ID = 'agent_9401m8yegyk2fvvbbae6ewdbch9a';
  var WS_URL =
    'wss://api.elevenlabs.io/v1/convai/conversation?agent_id=' +
    encodeURIComponent(AGENT_ID);
  var CALLING_DURATION_MS = 5000;
  var INPUT_TARGET_SAMPLE_RATE = 16000;

  // DOM Elements
  var bodyEl = document.body;
  var ringtoneEl = document.getElementById('ringtone-audio');
  var avatarContainer = document.getElementById('avatar-container');
  var avatarImg = document.getElementById('santa-avatar');
  var avatarFallback = document.getElementById('avatar-fallback');
  var statusEl = document.getElementById('caller-status');
  var liveBadge = document.getElementById('live-badge');
  var liveText = document.getElementById('live-text');
  var toastEl = document.getElementById('toast');

  var readyControls = document.getElementById('ready-controls');
  var incallControls = document.getElementById('incall-controls');
  var btnCall = document.getElementById('btn-call');
  var btnEnd = document.getElementById('btn-end');
  var btnMute = document.getElementById('btn-mute');
  var labelMute = document.getElementById('label-mute');
  var btnSpeaker = document.getElementById('btn-speaker');
  var btnKeypad = document.getElementById('btn-keypad');
  var btnContacts = document.getElementById('btn-contacts');

  var keypadOverlay = document.getElementById('keypad-overlay');
  var keypadDisplay = document.getElementById('keypad-display');
  var keypadGrid = document.getElementById('keypad-grid');
  var btnHideKeypad = document.getElementById('btn-hide-keypad');
  var btnEndFromKeypad = document.getElementById('btn-end-from-keypad');

  var contactsOverlay = document.getElementById('contacts-overlay');
  var btnCloseContacts = document.getElementById('btn-close-contacts');

  // Call & Session State
  var callState = 'ready'; // 'ready' | 'calling' | 'connecting' | 'active'
  var currentSessionId = 0;
  var isMuted = false;
  var isSpeakerOn = true;
  var isSantaSpeaking = false;

  // Timers
  var callingTimeoutId = null;
  var callTimerIntervalId = null;
  var callStartTimestamp = 0;
  var toastTimeoutId = null;

  // Network & Media State
  var ws = null;
  var mediaStream = null;
  var audioCtx = null;
  var playbackGain = null;
  var micSource = null;
  var scriptProcessor = null;
  var silentMicGain = null;

  // Gapless Playback Queue State
  var outputSampleRate = 16000;
  var outputEncoding = 'pcm'; // 'pcm' | 'ulaw'
  var nextPlayTime = 0;
  var activeSources = new Set();
  var lastInterruptionEventId = null;

  // Ringtone & Fallback Tone State
  var ringtoneMissing = false;
  var fallbackRingIntervalId = null;
  var fallbackRingNodes = [];

  // DTMF Frequency Table for iOS Keypad Realism
  var DTMF_FREQS = {
    '1': [697, 1209],
    '2': [697, 1336],
    '3': [697, 1477],
    '4': [770, 1209],
    '5': [770, 1336],
    '6': [770, 1477],
    '7': [852, 1209],
    '8': [852, 1336],
    '9': [852, 1477],
    '*': [941, 1209],
    '0': [941, 1336],
    '#': [941, 1477]
  };

  /* ========================================================================
     Asset Fallbacks (Avatar & Ringtone)
     ======================================================================== */

  function setupAvatarFallback() {
    if (!avatarImg || !avatarFallback) return;

    function showPhoto() {
      avatarImg.classList.remove('is-hidden');
      avatarFallback.hidden = true;
    }

    function showFallback() {
      avatarImg.classList.add('is-hidden');
      avatarFallback.hidden = false;
    }

    avatarImg.addEventListener('load', function () {
      if (avatarImg.naturalWidth > 0) {
        showPhoto();
      } else {
        showFallback();
      }
    });

    avatarImg.addEventListener('error', showFallback);

    // Handle cached or already-failed image state immediately
    if (avatarImg.complete) {
      if (avatarImg.naturalWidth > 0) {
        showPhoto();
      } else {
        showFallback();
      }
    }
  }

  function setupRingtoneFallbackListener() {
    if (!ringtoneEl) {
      ringtoneMissing = true;
      return;
    }

    ringtoneEl.addEventListener('error', function () {
      ringtoneMissing = true;
      if (callState === 'calling') {
        startFallbackRingtone();
      }
    });
  }

  /* ========================================================================
     AudioContext Initialization & iOS Safari Unlocking
     ======================================================================== */

  function ensureAudioContext() {
    if (!audioCtx) {
      var AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtxCtor) {
        return null;
      }
      audioCtx = new AudioCtxCtor();
    }

    if (!playbackGain && audioCtx) {
      playbackGain = audioCtx.createGain();
      playbackGain.gain.value = isSpeakerOn ? 1.0 : 0.45;
      playbackGain.connect(audioCtx.destination);
    }

    return audioCtx;
  }

  function unlockAudioSynchronously() {
    var ctx = ensureAudioContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        try {
          ctx.resume();
        } catch (err) {
          // Ignore resume errors during sync unlock
        }
      }

      // Play a 1-sample silent buffer synchronously to unlock iOS Safari audio output
      try {
        var silentBuf = ctx.createBuffer(1, 1, 22050);
        var src = ctx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(ctx.destination);
        src.start(0);
      } catch (err) {
        // Ignore if already unlocked
      }
    }

    // Unlock and start ringtone.wav synchronously inside the click handler
    if (ringtoneEl && !ringtoneMissing) {
      try {
        ringtoneEl.loop = true;
        ringtoneEl.volume = 1.0;
        ringtoneEl.currentTime = 0;
        var playPromise = ringtoneEl.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(function () {
            if (callState === 'calling') {
              startFallbackRingtone();
            }
          });
        }
      } catch (err) {
        ringtoneMissing = true;
        startFallbackRingtone();
      }
    } else {
      startFallbackRingtone();
    }
  }

  function stopRingtone() {
    if (ringtoneEl) {
      try {
        ringtoneEl.pause();
        ringtoneEl.currentTime = 0;
      } catch (err) {
        // Ignore pause errors
      }
    }
    stopFallbackRingtone();
  }

  // Graceful synthesized phone ringback tone (440Hz + 480Hz) if ringtone.wav is missing
  function playSingleRingbackBurst() {
    if (!audioCtx || callState !== 'calling') return;

    if (audioCtx.state === 'suspended') {
      try {
        audioCtx.resume();
      } catch (err) {
        // Ignore
      }
    }

    var now = audioCtx.currentTime;
    var duration = 1.45;

    try {
      var gain = audioCtx.createGain();
      var osc1 = audioCtx.createOscillator();
      var osc2 = audioCtx.createOscillator();

      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(440, now);
      osc2.frequency.setValueAtTime(480, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.08, now + 0.04);
      gain.gain.setValueAtTime(0.08, now + duration - 0.05);
      gain.gain.linearRampToValueAtTime(0.0001, now + duration);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(audioCtx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + duration + 0.02);
      osc2.stop(now + duration + 0.02);

      fallbackRingNodes.push(osc1, osc2, gain);
    } catch (err) {
      // Ignore oscillator errors
    }
  }

  function startFallbackRingtone() {
    if (fallbackRingIntervalId !== null) return;
    if (callState !== 'calling') return;

    ensureAudioContext();
    playSingleRingbackBurst();
    fallbackRingIntervalId = window.setInterval(function () {
      if (callState !== 'calling') {
        stopFallbackRingtone();
        return;
      }
      playSingleRingbackBurst();
    }, 2600);
  }

  function stopFallbackRingtone() {
    if (fallbackRingIntervalId !== null) {
      window.clearInterval(fallbackRingIntervalId);
      fallbackRingIntervalId = null;
    }
    for (var i = 0; i < fallbackRingNodes.length; i++) {
      var node = fallbackRingNodes[i];
      try {
        if (typeof node.stop === 'function') {
          node.stop();
        }
      } catch (err) {
        // Already stopped
      }
      try {
        node.disconnect();
      } catch (err) {
        // Already disconnected
      }
    }
    fallbackRingNodes = [];
  }

  /* ========================================================================
     UI State Management
     ======================================================================== */

  function showToast(message, durationMs) {
    if (!toastEl) return;
    if (toastTimeoutId !== null) {
      window.clearTimeout(toastTimeoutId);
      toastTimeoutId = null;
    }

    toastEl.textContent = message;
    toastEl.hidden = false;

    toastTimeoutId = window.setTimeout(function () {
      toastEl.hidden = true;
      toastTimeoutId = null;
    }, durationMs || 4200);
  }

  function clearToast() {
    if (toastTimeoutId !== null) {
      window.clearTimeout(toastTimeoutId);
      toastTimeoutId = null;
    }
    if (toastEl) {
      toastEl.hidden = true;
      toastEl.textContent = '';
    }
  }

  function setSantaSpeaking(speaking) {
    isSantaSpeaking = Boolean(speaking);
    if (avatarContainer) {
      avatarContainer.classList.toggle('is-speaking', isSantaSpeaking && callState === 'active');
    }
    updateLiveBadge();
  }

  function updateLiveBadge() {
    if (!liveBadge || !liveText) return;
    liveBadge.classList.toggle('is-speaking', isSantaSpeaking && callState === 'active');
    liveBadge.classList.toggle('is-muted', isMuted && callState === 'active');

    if (callState !== 'active') {
      liveText.textContent = '';
      return;
    }

    if (isMuted) {
      liveText.textContent = 'Muted';
    } else if (isSantaSpeaking) {
      liveText.textContent = 'Santa is speaking';
    } else {
      liveText.textContent = 'Listening';
    }
  }

  function setCallButtonsDisabled(disabled) {
    btnMute.disabled = disabled;
    btnKeypad.disabled = disabled;
    btnContacts.disabled = disabled;
  }

  function setUIState(nextState) {
    callState = nextState;
    bodyEl.setAttribute('data-state', nextState);

    if (nextState === 'ready') {
      readyControls.hidden = false;
      incallControls.hidden = true;
      statusEl.textContent = 'North Pole \u2022 Mobile';
      setSantaSpeaking(false);
      closeOverlays();
      resetMuteUI();
      return;
    }

    readyControls.hidden = true;
    incallControls.hidden = false;

    if (nextState === 'calling') {
      statusEl.textContent = 'Calling Santa...';
      setCallButtonsDisabled(true);
      setSantaSpeaking(false);
    } else if (nextState === 'connecting') {
      statusEl.textContent = 'Connecting...';
      setCallButtonsDisabled(true);
      setSantaSpeaking(false);
    } else if (nextState === 'active') {
      setCallButtonsDisabled(false);
      updateLiveBadge();
    }
  }

  function formatDuration(totalSeconds) {
    var mins = Math.floor(totalSeconds / 60);
    var secs = totalSeconds % 60;
    var mm = mins < 10 ? '0' + mins : String(mins);
    var ss = secs < 10 ? '0' + secs : String(secs);
    return mm + ':' + ss;
  }

  function startCallTimer() {
    stopCallTimer();
    callStartTimestamp = Date.now();
    statusEl.textContent = '00:00';

    callTimerIntervalId = window.setInterval(function () {
      if (callState !== 'active') return;
      var elapsedSeconds = Math.floor((Date.now() - callStartTimestamp) / 1000);
      statusEl.textContent = formatDuration(elapsedSeconds);
    }, 500);
  }

  function stopCallTimer() {
    if (callTimerIntervalId !== null) {
      window.clearInterval(callTimerIntervalId);
      callTimerIntervalId = null;
    }
  }

  function resetMuteUI() {
    isMuted = false;
    btnMute.classList.remove('is-active');
    btnMute.setAttribute('aria-pressed', 'false');
    labelMute.textContent = 'mute';
  }

  function closeOverlays() {
    if (keypadOverlay) keypadOverlay.hidden = true;
    if (contactsOverlay) contactsOverlay.hidden = true;
    if (btnKeypad) {
      btnKeypad.classList.remove('is-active');
      btnKeypad.setAttribute('aria-pressed', 'false');
    }
    if (btnContacts) {
      btnContacts.classList.remove('is-active');
      btnContacts.setAttribute('aria-pressed', 'false');
    }
    if (keypadDisplay) keypadDisplay.innerHTML = '&nbsp;';
  }

  /* ========================================================================
     PCM Audio Encoding, Downsampling, Decoding & Gapless Playback
     ======================================================================== */

  function downsampleFloat32ToInt16(float32Input, inputRate, targetRate) {
    if (inputRate === targetRate) {
      var directOut = new Int16Array(float32Input.length);
      for (var i = 0; i < float32Input.length; i++) {
        var s = Math.max(-1, Math.min(1, float32Input[i]));
        directOut[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return directOut;
    }

    var ratio = inputRate / targetRate;
    var newLength = Math.floor(float32Input.length / ratio);
    var result = new Int16Array(newLength);
    var offsetResult = 0;
    var offsetBuffer = 0;

    while (offsetResult < newLength) {
      var nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
      if (nextOffsetBuffer > float32Input.length) {
        nextOffsetBuffer = float32Input.length;
      }

      var accum = 0;
      var count = 0;
      for (var j = offsetBuffer; j < nextOffsetBuffer; j++) {
        accum += float32Input[j];
        count++;
      }

      var sample = count > 0 ? accum / count : 0;
      var clamped = Math.max(-1, Math.min(1, sample));
      result[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      offsetResult++;
      offsetBuffer = nextOffsetBuffer;
    }

    return result;
  }

  function uint8ToBase64(bytes) {
    var CHUNK_SIZE = 0x8000;
    var binary = '';
    for (var i = 0; i < bytes.length; i += CHUNK_SIZE) {
      var slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
      binary += String.fromCharCode.apply(null, slice);
    }
    return window.btoa(binary);
  }

  function base64ToUint8(base64) {
    var binaryStr = window.atob(base64);
    var len = binaryStr.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    return bytes;
  }

  // G.711 mu-law decoder (fallback if agent output is configured as ulaw_8000)
  function decodeUlawByte(uVal) {
    uVal = ~uVal & 0xff;
    var sign = uVal & 0x80;
    var exponent = (uVal >> 4) & 0x07;
    var mantissa = uVal & 0x0f;
    var sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    if (sign !== 0) sample = -sample;
    return sample / 32768.0;
  }

  function decodeAudioBytesToFloat32(bytes) {
    if (outputEncoding === 'ulaw') {
      var ulawOut = new Float32Array(bytes.length);
      for (var u = 0; u < bytes.length; u++) {
        ulawOut[u] = decodeUlawByte(bytes[u]);
      }
      return ulawOut;
    }

    // 16-bit signed little-endian PCM
    var sampleCount = Math.floor(bytes.length / 2);
    var view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    var pcmOut = new Float32Array(sampleCount);
    for (var i = 0; i < sampleCount; i++) {
      pcmOut[i] = view.getInt16(i * 2, true) / 32768.0;
    }
    return pcmOut;
  }

  function parseAudioFormat(formatStr) {
    if (!formatStr || typeof formatStr !== 'string') {
      outputEncoding = 'pcm';
      outputSampleRate = 16000;
      return;
    }

    var normalized = formatStr.toLowerCase().trim();
    if (normalized.indexOf('ulaw') === 0) {
      outputEncoding = 'ulaw';
      var ulawRate = parseInt(normalized.split('_')[1], 10);
      outputSampleRate = isNaN(ulawRate) ? 8000 : ulawRate;
      return;
    }

    outputEncoding = 'pcm';
    var parts = normalized.split('_');
    var parsedRate = parseInt(parts[parts.length - 1], 10);
    outputSampleRate = isNaN(parsedRate) ? 16000 : parsedRate;
  }

  function enqueueAudioChunk(base64Audio) {
    if (!base64Audio || callState !== 'active') return;

    var ctx = ensureAudioContext();
    if (!ctx) return;

    if (ctx.state === 'suspended') {
      ctx.resume().catch(function () {});
    }

    var bytes;
    try {
      bytes = base64ToUint8(base64Audio);
    } catch (err) {
      return;
    }

    if (!bytes.length) return;

    var float32 = decodeAudioBytesToFloat32(bytes);
    if (!float32.length) return;

    var audioBuffer = ctx.createBuffer(1, float32.length, outputSampleRate);
    if (typeof audioBuffer.copyToChannel === 'function') {
      audioBuffer.copyToChannel(float32, 0);
    } else {
      audioBuffer.getChannelData(0).set(float32);
    }

    var source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(playbackGain);

    var now = ctx.currentTime;
    // Small lead-in margin when starting from silence prevents iOS click/underrun
    if (nextPlayTime < now) {
      nextPlayTime = now + 0.025;
    }

    var scheduledStart = nextPlayTime;
    nextPlayTime += audioBuffer.duration;

    activeSources.add(source);
    setSantaSpeaking(true);

    source.onended = function () {
      activeSources.delete(source);
      if (activeSources.size === 0) {
        setSantaSpeaking(false);
      }
    };

    try {
      source.start(scheduledStart);
    } catch (err) {
      activeSources.delete(source);
      if (activeSources.size === 0) {
        setSantaSpeaking(false);
      }
    }
  }

  function stopAllPlayback() {
    // Stop and disconnect all active/queued BufferSource nodes immediately
    activeSources.forEach(function (source) {
      source.onended = null;
      try {
        source.stop(0);
      } catch (err) {
        // Already stopped
      }
      try {
        source.disconnect();
      } catch (err) {
        // Already disconnected
      }
    });
    activeSources.clear();
    nextPlayTime = 0;

    // Recreate playbackGain node for instantaneous zero-latency cut on iOS Safari
    if (audioCtx && playbackGain) {
      try {
        playbackGain.disconnect();
      } catch (err) {
        // Ignore
      }
      playbackGain = audioCtx.createGain();
      playbackGain.gain.value = isSpeakerOn ? 1.0 : 0.45;
      playbackGain.connect(audioCtx.destination);
    }

    setSantaSpeaking(false);
  }

  /* ========================================================================
     Microphone Capture Pipeline
     ======================================================================== */

  function startMicCapture() {
    if (!mediaStream) return;
    var ctx = ensureAudioContext();
    if (!ctx) return;

    stopMicCaptureNodes();

    if (ctx.state === 'suspended') {
      ctx.resume().catch(function () {});
    }

    micSource = ctx.createMediaStreamSource(mediaStream);
    // ScriptProcessorNode works reliably across all iOS Safari versions without external worklet/blob issues
    scriptProcessor = ctx.createScriptProcessor(4096, 1, 1);

    // Connect through a zero-gain node so Safari keeps processing without mic feedback
    silentMicGain = ctx.createGain();
    silentMicGain.gain.value = 0;

    scriptProcessor.onaudioprocess = function (audioEvent) {
      if (callState !== 'active' || isMuted) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;

      var inputChannel = audioEvent.inputBuffer.getChannelData(0);
      var pcm16 = downsampleFloat32ToInt16(
        inputChannel,
        ctx.sampleRate,
        INPUT_TARGET_SAMPLE_RATE
      );

      if (!pcm16.length) return;

      var byteView = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
      var base64Chunk = uint8ToBase64(byteView);

      try {
        ws.send(JSON.stringify({ user_audio_chunk: base64Chunk }));
      } catch (err) {
        // Ignore transient send errors; onclose will handle disconnect
      }
    };

    micSource.connect(scriptProcessor);
    scriptProcessor.connect(silentMicGain);
    silentMicGain.connect(ctx.destination);
  }

  function stopMicCaptureNodes() {
    if (scriptProcessor) {
      scriptProcessor.onaudioprocess = null;
      try {
        scriptProcessor.disconnect();
      } catch (err) {}
      scriptProcessor = null;
    }

    if (micSource) {
      try {
        micSource.disconnect();
      } catch (err) {}
      micSource = null;
    }

    if (silentMicGain) {
      try {
        silentMicGain.disconnect();
      } catch (err) {}
      silentMicGain = null;
    }
  }

  function releaseMicrophoneTracks() {
    stopMicCaptureNodes();
    if (mediaStream) {
      var tracks = mediaStream.getTracks();
      for (var i = 0; i < tracks.length; i++) {
        try {
          tracks[i].stop();
        } catch (err) {}
      }
      mediaStream = null;
    }
  }

  /* ========================================================================
     ElevenLabs WebSocket Lifecycle
     ======================================================================== */

  function isSessionCurrent(sessionId) {
    return sessionId === currentSessionId;
  }

  function openElevenLabsWebSocket(sessionId) {
    if (!isSessionCurrent(sessionId)) return;

    stopRingtone();
    setUIState('connecting');
    lastInterruptionEventId = null;
    outputSampleRate = 16000;
    outputEncoding = 'pcm';
    nextPlayTime = 0;

    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(function () {});
    }

    var socket;
    try {
      socket = new WebSocket(WS_URL);
    } catch (err) {
      endCall('Unable to connect to the North Pole.');
      return;
    }

    ws = socket;
    var opened = false;

    socket.onopen = function () {
      if (!isSessionCurrent(sessionId)) {
        try {
          socket.close();
        } catch (err) {}
        return;
      }

      opened = true;
      setUIState('active');
      startCallTimer();
      startMicCapture();
    };

    socket.onmessage = function (event) {
      if (!isSessionCurrent(sessionId)) return;
      if (typeof event.data !== 'string') return;

      var msg;
      try {
        msg = JSON.parse(event.data);
      } catch (err) {
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'conversation_initiation_metadata': {
          var meta = msg.conversation_initiation_metadata_event;
          if (meta && meta.agent_output_audio_format) {
            parseAudioFormat(meta.agent_output_audio_format);
          }
          break;
        }

        case 'audio': {
          var audioEvt = msg.audio_event;
          if (!audioEvt || !audioEvt.audio_base_64) break;
          if (
            typeof audioEvt.event_id === 'number' &&
            lastInterruptionEventId !== null &&
            audioEvt.event_id <= lastInterruptionEventId
          ) {
            break;
          }
          enqueueAudioChunk(audioEvt.audio_base_64);
          break;
        }

        case 'interruption': {
          var intEvt = msg.interruption_event;
          if (intEvt && typeof intEvt.event_id === 'number') {
            lastInterruptionEventId = intEvt.event_id;
          }
          stopAllPlayback();
          break;
        }

        case 'ping': {
          var pingEvt = msg.ping_event;
          if (pingEvt && pingEvt.event_id !== undefined && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(
                JSON.stringify({
                  type: 'pong',
                  event_id: pingEvt.event_id
                })
              );
            } catch (err) {
              // Ignore send error
            }
          }
          break;
        }

        default:
          break;
      }
    };

    socket.onerror = function () {
      if (!isSessionCurrent(sessionId)) return;
      // onclose will run immediately after onerror and handle reset
    };

    socket.onclose = function () {
      if (!isSessionCurrent(sessionId)) return;
      if (callState !== 'ready') {
        var reason = opened
          ? 'Santa hung up. Merry Christmas!'
          : 'Could not reach the North Pole. Please try again.';
        endCall(reason);
      }
    };
  }

  /* ========================================================================
     Call Flow (Ready -> 5s Calling -> Active -> End)
     ======================================================================== */

  function startCall() {
    if (callState !== 'ready') return;

    clearToast();
    var sessionId = ++currentSessionId;

    // 1. Synchronously unlock AudioContext & start ringtone.wav inside tap gesture
    setUIState('calling');
    unlockAudioSynchronously();

    // 2. Verify microphone API availability
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      endCall('Microphone access requires HTTPS (such as GitHub Pages).');
      return;
    }

    var callingTimerDone = false;
    var micReady = false;

    function maybeConnect() {
      if (!isSessionCurrent(sessionId)) return;
      if (callingTimerDone && micReady && callState === 'calling') {
        openElevenLabsWebSocket(sessionId);
      }
    }

    // 3. Enforce exact 5-second calling state before connecting
    callingTimeoutId = window.setTimeout(function () {
      callingTimeoutId = null;
      if (!isSessionCurrent(sessionId)) return;
      callingTimerDone = true;
      maybeConnect();
    }, CALLING_DURATION_MS);

    // 4. Request microphone permission with hardware echo cancellation for iPhone speaker use
    navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      })
      .then(function (stream) {
        if (!isSessionCurrent(sessionId) || callState === 'ready') {
          var staleTracks = stream.getTracks();
          for (var i = 0; i < staleTracks.length; i++) {
            staleTracks[i].stop();
          }
          return;
        }

        mediaStream = stream;

        // Re-ensure AudioContext and ringtone stay active after iOS mic permission prompt
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume().catch(function () {});
        }
        if (callState === 'calling' && ringtoneEl && !ringtoneMissing && ringtoneEl.paused) {
          var resumePromise = ringtoneEl.play();
          if (resumePromise && typeof resumePromise.catch === 'function') {
            resumePromise.catch(function () {});
          }
        }

        micReady = true;
        maybeConnect();
      })
      .catch(function () {
        if (!isSessionCurrent(sessionId)) return;
        endCall('Microphone permission is required to talk to Santa.');
      });
  }

  function endCall(toastMessage) {
    // Advance session ID immediately to invalidate any pending callbacks
    currentSessionId++;

    if (callingTimeoutId !== null) {
      window.clearTimeout(callingTimeoutId);
      callingTimeoutId = null;
    }

    stopCallTimer();
    stopRingtone();
    stopAllPlayback();

    if (ws) {
      var closingSocket = ws;
      ws = null;
      closingSocket.onopen = null;
      closingSocket.onmessage = null;
      closingSocket.onerror = null;
      closingSocket.onclose = null;
      try {
        if (
          closingSocket.readyState === WebSocket.OPEN ||
          closingSocket.readyState === WebSocket.CONNECTING
        ) {
          closingSocket.close(1000, 'Call ended by user');
        }
      } catch (err) {
        // Ignore close errors
      }
    }

    releaseMicrophoneTracks();
    setUIState('ready');

    if (toastMessage) {
      showToast(toastMessage);
    }
  }

  /* ========================================================================
     In-Call Button Handlers (Mute, Speaker, Keypad, Contacts)
     ======================================================================== */

  function toggleMute() {
    if (callState !== 'active') return;
    isMuted = !isMuted;
    btnMute.classList.toggle('is-active', isMuted);
    btnMute.setAttribute('aria-pressed', String(isMuted));
    labelMute.textContent = isMuted ? 'unmute' : 'mute';
    updateLiveBadge();
  }

  function toggleSpeaker() {
    isSpeakerOn = !isSpeakerOn;
    btnSpeaker.classList.toggle('is-active', isSpeakerOn);
    btnSpeaker.setAttribute('aria-pressed', String(isSpeakerOn));
    if (playbackGain && audioCtx) {
      playbackGain.gain.setTargetAtTime(isSpeakerOn ? 1.0 : 0.45, audioCtx.currentTime, 0.02);
    }
  }

  function playDtmfTone(digit) {
    var freqs = DTMF_FREQS[digit];
    if (!freqs || !audioCtx) return;

    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(function () {});
    }

    var now = audioCtx.currentTime;
    try {
      var gain = audioCtx.createGain();
      var osc1 = audioCtx.createOscillator();
      var osc2 = audioCtx.createOscillator();
      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(freqs[0], now);
      osc2.frequency.setValueAtTime(freqs[1], now);

      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(audioCtx.destination);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.15);
      osc2.stop(now + 0.15);
    } catch (err) {
      // Ignore tone errors
    }
  }

  function openKeypad() {
    if (callState !== 'active') return;
    contactsOverlay.hidden = true;
    btnContacts.classList.remove('is-active');
    btnContacts.setAttribute('aria-pressed', 'false');

    keypadOverlay.hidden = false;
    btnKeypad.classList.add('is-active');
    btnKeypad.setAttribute('aria-pressed', 'true');
  }

  function closeKeypad() {
    keypadOverlay.hidden = true;
    btnKeypad.classList.remove('is-active');
    btnKeypad.setAttribute('aria-pressed', 'false');
  }

  function openContacts() {
    if (callState !== 'active') return;
    keypadOverlay.hidden = true;
    btnKeypad.classList.remove('is-active');
    btnKeypad.setAttribute('aria-pressed', 'false');

    contactsOverlay.hidden = false;
    btnContacts.classList.add('is-active');
    btnContacts.setAttribute('aria-pressed', 'true');
  }

  function closeContacts() {
    contactsOverlay.hidden = true;
    btnContacts.classList.remove('is-active');
    btnContacts.setAttribute('aria-pressed', 'false');
  }

  /* ========================================================================
     Event Binding & Initialization
     ======================================================================== */

  function init() {
    setupAvatarFallback();
    setupRingtoneFallbackListener();
    setUIState('ready');

    btnCall.addEventListener('click', startCall);
    btnEnd.addEventListener('click', function () {
      endCall();
    });
    btnEndFromKeypad.addEventListener('click', function () {
      endCall();
    });

    btnMute.addEventListener('click', toggleMute);
    btnSpeaker.addEventListener('click', toggleSpeaker);
    btnKeypad.addEventListener('click', openKeypad);
    btnHideKeypad.addEventListener('click', closeKeypad);

    btnContacts.addEventListener('click', openContacts);
    btnCloseContacts.addEventListener('click', closeContacts);

    contactsOverlay.addEventListener('click', function (e) {
      if (e.target === contactsOverlay) {
        closeContacts();
      }
    });

    keypadGrid.addEventListener('click', function (e) {
      var keyBtn = e.target.closest('.kp-key');
      if (!keyBtn) return;
      var digit = keyBtn.getAttribute('data-digit');
      if (!digit) return;
      playDtmfTone(digit);
      var current = keypadDisplay.textContent.trim();
      keypadDisplay.textContent = (current + digit).slice(-14);
    });

    // Cleanly close WebSocket & mic tracks if user leaves page
    window.addEventListener('pagehide', function () {
      if (callState !== 'ready') {
        endCall();
      }
    });
  }

  init();
})();
