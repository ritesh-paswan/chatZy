import { useEffect, useRef } from 'react';
import { Alert, Badge, getButtonClasses } from '../components/ui/index.js';

const CALL_STATUS_LABELS = Object.freeze({
  IDLE: 'Ready',
  OUTGOING: 'Ringing…',
  INCOMING: 'Incoming call',
  CONNECTING: 'Connecting…',
  CONNECTED: 'Live',
  ENDING: 'Ending…',
  ENDED: 'Call ended',
  FAILED: 'Unavailable'
});

/**
 * Pure presentation helper for live 1:1 WebRTC audio/video controls inside a matched workspace.
 * Never claims guaranteed cross-network traversal without TURN and exposes zero PII or signaling keys.
 */
export function renderCallPanelView({
  call = null,
  connected = false,
  isRecovering = false,
  isDraining = false,
  isLoggingOut = false,
  localVideoRef = null,
  remoteVideoRef = null,
  remoteAudioRef = null
} = {}) {
  if (!call) return null;

  const status = call.status || 'IDLE';
  const statusLabel = CALL_STATUS_LABELS[status] || 'Call update';
  const busyStarting = isLoggingOut || !connected || isRecovering || isDraining || !call.supported;
  const inActiveCall = ['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(status);
  const isVideo = call.mediaType === 'video';
  const showStreams = inActiveCall;
  const incomingAnnouncement = status === 'INCOMING'
    ? `Incoming ${isVideo ? 'video' : 'audio'} call from partner.`
    : '';

  return (
    <section className="matchmaking-call" aria-label="Voice and video calling" data-call-status={status}>
      <p className="matchmaking-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {incomingAnnouncement}
      </p>
      <div className="matchmaking-call-header">
        <div>
          <strong className="matchmaking-call-title">Voice &amp; video call</strong>
          <span className="matchmaking-call-subtitle">
            Camera and microphone stay off until you start or answer a call
          </span>
        </div>
        <Badge className={`matchmaking-call-badge is-${status.toLowerCase()}`}>
          {statusLabel}
        </Badge>
      </div>

      {!call.supported && call.unsupportedReason && (
        <Alert as="p" variant="notice" tone="warning">
          {call.unsupportedReason}
        </Alert>
      )}

      {status === 'IDLE' && (
        <div className="matchmaking-call-controls">
          <button
            type="button"
            className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
            disabled={busyStarting}
            onClick={() => call.startCall?.('audio')}
            aria-label="Start audio call"
          >
            Audio call
          </button>
          <button
            type="button"
            className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
            disabled={busyStarting}
            onClick={() => call.startCall?.('video')}
            aria-label="Start video call"
          >
            Video call
          </button>
        </div>
      )}

      {status === 'INCOMING' && (
        <div className="matchmaking-call-incoming" role="region" aria-label="Incoming call">
          <p className="matchmaking-call-status-text">
            {call.statusText || `Incoming ${isVideo ? 'video' : 'audio'} call from partner`}
          </p>
          <div className="matchmaking-call-controls">
            <button
              type="button"
              className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
              disabled={isLoggingOut || !connected || !call.supported}
              onClick={() => call.acceptCall?.()}
              aria-label="Accept incoming call"
            >
              Accept call
            </button>
            <button
              type="button"
              className={getButtonClasses({ variant: 'danger', size: 'compact', className: 'matchmaking-btn matchmaking-btn-danger matchmaking-btn-compact' })}
              disabled={isLoggingOut}
              onClick={() => call.rejectCall?.('declined')}
              aria-label="Decline incoming call"
            >
              Decline
            </button>
          </div>
        </div>
      )}

      {(inActiveCall || status === 'ENDING') && (
        <div className="matchmaking-call-active">
          <p className="matchmaking-call-status-text" role="status">
            {call.statusText || (status === 'OUTGOING' ? 'Ringing…' : status === 'CONNECTING' ? 'Connecting…' : status === 'ENDING' ? 'Ending call…' : 'Call connected')}
          </p>

          {showStreams && (
            <div className="matchmaking-call-media-stage">
              {isVideo ? (
                <div className="matchmaking-call-videos">
                  <div className="matchmaking-call-video-card">
                    <div className="matchmaking-call-video-header">
                      <span className="matchmaking-call-video-label">Partner video</span>
                    </div>
                    <video
                      ref={remoteVideoRef}
                      className="matchmaking-call-video"
                      autoPlay
                      playsInline
                      aria-label="Remote partner video"
                    />
                  </div>
                  <div className="matchmaking-call-video-card is-local">
                    <div className="matchmaking-call-video-header">
                      <span className="matchmaking-call-video-label">Your camera</span>
                      <span className={`matchmaking-call-camera-pill ${call.cameraEnabled ? '' : 'is-off'}`}>
                        {call.cameraEnabled ? 'Camera on' : 'Camera off'}
                      </span>
                    </div>
                    <video
                      ref={localVideoRef}
                      className="matchmaking-call-video"
                      autoPlay
                      playsInline
                      muted
                      aria-label="Local camera preview"
                    />
                  </div>
                </div>
              ) : (
                <div className="matchmaking-call-audio-stage">
                  <span>Voice call {status === 'CONNECTED' ? 'live' : 'connecting'}</span>
                  <span className={`matchmaking-call-audio-pill ${call.micMuted ? 'is-muted' : ''}`}>
                    {call.micMuted ? 'Mic muted' : 'Mic active'}
                  </span>
                  <audio ref={remoteAudioRef} autoPlay playsInline aria-label="Remote audio stream" />
                </div>
              )}
            </div>
          )}

          {inActiveCall && (
            <div className="matchmaking-call-controls">
              <button
                type="button"
                className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                disabled={isLoggingOut || !call.localStream}
                aria-pressed={Boolean(call.micMuted)}
                onClick={() => call.toggleMic?.()}
                aria-label={call.micMuted ? 'Unmute microphone' : 'Mute microphone'}
              >
                {call.micMuted ? 'Unmute mic' : 'Mute mic'}
              </button>
              {isVideo && (
                <button
                  type="button"
                  className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                  disabled={isLoggingOut || !call.localStream}
                  aria-pressed={!call.cameraEnabled}
                  onClick={() => call.toggleCamera?.()}
                  aria-label={call.cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
                >
                  {call.cameraEnabled ? 'Camera off' : 'Camera on'}
                </button>
              )}
              <button
                type="button"
                className={getButtonClasses({ variant: 'danger', size: 'compact', className: 'matchmaking-btn matchmaking-btn-danger matchmaking-btn-compact' })}
                disabled={isLoggingOut}
                onClick={() => call.endCall?.()}
                aria-label="End active call"
              >
                End call
              </button>
            </div>
          )}
        </div>
      )}

      {(status === 'ENDED' || status === 'FAILED') && (
        <div className="matchmaking-call-ended">
          {call.error ? (
            <Alert variant="notice" tone="error">
              {call.error}
            </Alert>
          ) : (
            <Alert variant="notice" tone="info">
              {call.statusText || 'Call ended.'}
            </Alert>
          )}
          <div className="matchmaking-call-controls">
            <button
              type="button"
              className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
              disabled={busyStarting}
              onClick={() => call.retryCall?.()}
              aria-label="Retry call"
            >
              Retry {call.lastMediaType === 'video' ? 'video' : 'audio'} call
            </button>
            <button
              type="button"
              className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
              disabled={busyStarting}
              onClick={() => call.startCall?.(call.lastMediaType === 'video' ? 'audio' : 'video')}
            >
              Switch to {call.lastMediaType === 'video' ? 'audio' : 'video'}
            </button>
            <button
              type="button"
              className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
              onClick={() => call.dismissCall?.()}
              aria-label="Dismiss call notice"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <p className="matchmaking-call-note">
        Peer-to-peer call · audio and video are never recorded or stored. Restrictive campus networks may occasionally prevent direct calls from connecting.
      </p>
    </section>
  );
}

/** React wrapper binding local and remote MediaStreams to DOM media elements cleanly on update/unmount. */
export default function CallPanel({
  call = null,
  connected = false,
  isRecovering = false,
  isDraining = false,
  isLoggingOut = false
}) {
  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);
  const remoteAudioRef = useRef(null);

  useEffect(() => {
    const localEl = localVideoRef.current;
    if (localEl) {
      localEl.srcObject = call?.localStream ?? null;
      if (localEl.srcObject && typeof localEl.play === 'function') {
        Promise.resolve(localEl.play()).catch(() => {});
      }
    }
    return () => {
      if (localEl) localEl.srcObject = null;
    };
  }, [call?.localStream, call?.mediaType, call?.status]);

  useEffect(() => {
    const vidEl = remoteVideoRef.current;
    const audEl = remoteAudioRef.current;
    if (vidEl) {
      vidEl.srcObject = call?.remoteStream ?? null;
      if (vidEl.srcObject && typeof vidEl.play === 'function') {
        Promise.resolve(vidEl.play()).catch(() => {});
      }
    }
    if (audEl) {
      audEl.srcObject = call?.remoteStream ?? null;
      if (audEl.srcObject && typeof audEl.play === 'function') {
        Promise.resolve(audEl.play()).catch(() => {});
      }
    }
    return () => {
      if (vidEl) vidEl.srcObject = null;
      if (audEl) audEl.srcObject = null;
    };
  }, [call?.remoteStream, call?.remoteStreamVersion, call?.mediaType, call?.status]);

  return renderCallPanelView({
    call,
    connected,
    isRecovering,
    isDraining,
    isLoggingOut,
    localVideoRef,
    remoteVideoRef,
    remoteAudioRef
  });
}
