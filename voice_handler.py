import logging
import time
import os
import base64
from typing import Optional, Dict, Any, Callable
import azure.cognitiveservices.speech as speechsdk

logger = logging.getLogger(__name__)


class VoiceErrorHandler:
    """Handle voice processing errors with retry logic"""

    @staticmethod
    def handle_error(error: Exception, context: str = "") -> Dict[str, Any]:
        """Return user-friendly error messages"""
        # FIX: error_type is now included in every returned dict instead of being discarded
        error_type = type(error).__name__

        if "timeout" in str(error).lower():
            return {
                'type': 'timeout',
                'error_class': error_type,
                'message': 'Request timed out. Please check your connection and try again.',
                'retryable': True
            }
        elif "network" in str(error).lower() or "connection" in str(error).lower():
            return {
                'type': 'network',
                'error_class': error_type,
                'message': 'Network error. Please check your internet connection.',
                'retryable': True
            }
        elif "rate" in str(error).lower() or "429" in str(error):
            return {
                'type': 'rate_limit',
                'error_class': error_type,
                'message': 'Too many requests. Please wait a moment and try again.',
                'retryable': True
            }
        elif "microphone" in str(error).lower() or "audio" in str(error).lower():
            return {
                'type': 'microphone',
                'error_class': error_type,
                'message': 'Microphone not detected. Please check your microphone permissions.',
                'retryable': False
            }
        else:
            return {
                'type': 'unknown',
                'error_class': error_type,
                'message': f'An error occurred: {str(error)}',
                'retryable': False
            }


class StreamingVoiceProcessor:
    """
    Process streaming audio from WebSocket clients using Azure Speech SDK.

    Architecture:
        Browser mic --> WebSocket chunks --> PushAudioInputStream --> Azure Speech SDK
                                                                             |
                                               interim transcript (while user is speaking)
                                               final transcript  (after silence detected)

    Each WebSocket session gets its own PushAudioInputStream + SpeechRecognizer pair,
    stored in self._sessions keyed by the session ID (sid).

    IMPORTANT — Audio format:
        The client must send raw PCM audio at 16 kHz, 16-bit, mono.
        If your frontend uses a different format, set these env vars:
            AUDIO_SAMPLE_RATE, AUDIO_BITS, AUDIO_CHANNELS
    """

    AUDIO_SAMPLE_RATE = int(os.getenv('AUDIO_SAMPLE_RATE', '16000'))
    AUDIO_BITS        = int(os.getenv('AUDIO_BITS', '16'))
    AUDIO_CHANNELS    = int(os.getenv('AUDIO_CHANNELS', '1'))

    def __init__(self, speech_key: str, speech_region: str):
        self.speech_key    = speech_key
        self.speech_region = speech_region
        self.speech_config: Optional[speechsdk.SpeechConfig] = None

        # Per-session state: sid -> { push_stream, recognizer, started_at }
        self._sessions: Dict[str, Dict] = {}

        self._setup_speech_config()

    # ------------------------------------------------------------------
    # Initialisation
    # ------------------------------------------------------------------

    def _setup_speech_config(self):
        """
        Initialise Azure Speech configuration.

        FIX 1: Removed the dead `if speech_config is None` check.
               SpeechConfig raises on failure — it never returns None.

        FIX 2: Silence timeout reduced from 5000 ms to 1200 ms.
               The agent now reacts within ~1 second of the user
               stopping speech instead of waiting 5 full seconds.
               Still configurable via the SILENCE_TIMEOUT_MS env var.
        """
        try:
            speech_config = speechsdk.SpeechConfig(
                subscription=self.speech_key,
                region=self.speech_region
            )
            speech_config.speech_recognition_language = "en-US"

            # How long the SDK waits after silence before emitting a final result.
            # Lower = faster agent reaction time.
            silence_timeout = int(os.getenv('SILENCE_TIMEOUT_MS', '1200'))
            speech_config.set_property(
                speechsdk.PropertyId.Speech_SegmentationSilenceTimeoutMs,
                str(silence_timeout)
            )

            # How long the SDK waits for the first word before giving up.
            speech_config.set_property(
                speechsdk.PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs,
                str(int(os.getenv('INITIAL_SILENCE_TIMEOUT_MS', '5000')))
            )

            self.speech_config = speech_config
            logger.info(
                f"Speech config ready  silence_timeout={silence_timeout}ms  "
                f"audio={self.AUDIO_SAMPLE_RATE}Hz/{self.AUDIO_BITS}bit/{self.AUDIO_CHANNELS}ch"
            )
        except Exception as e:
            logger.error(f"Speech config setup error: {e}")
            raise

    # ------------------------------------------------------------------
    # Session lifecycle
    # ------------------------------------------------------------------

    def setup_session(
        self,
        sid: str,
        on_interim: Callable[[str], None],
        on_final:   Callable[[str], None],
        on_error:   Callable[[str], None],
    ) -> None:
        """
        Create a PushAudioInputStream + SpeechRecognizer for one WebSocket session.

        ROOT CAUSE FIX:
            The old code used AudioConfig(use_default_microphone=True), which
            tries to read from the SERVER's microphone — that doesn't exist.
            Audio chunks sent from the browser were completely ignored.

            Now each session gets its own PushAudioInputStream. Browser chunks
            are written into it via write_audio_chunk(), and Azure Speech
            immediately begins recognising them.

        Callbacks run on Azure SDK background threads. The caller
        (WebSocketVoiceHandler) is responsible for emitting results back to
        the client using socketio.emit(room=sid).

        Parameters
        ----------
        sid        : WebSocket session ID
        on_interim : fired with partial text while the user is still speaking
        on_final   : fired with final text once silence is detected
        on_error   : fired with error detail string on cancellation/error
        """
        if sid in self._sessions:
            logger.warning(f"[{sid}] Session already exists — stopping old one first")
            self.stop_session(sid)

        try:
            # Describe the PCM format the browser will send
            audio_format = speechsdk.audio.AudioStreamFormat(
                samples_per_second=self.AUDIO_SAMPLE_RATE,
                bits_per_sample=self.AUDIO_BITS,
                channels=self.AUDIO_CHANNELS
            )
            push_stream = speechsdk.audio.PushAudioInputStream(stream_format=audio_format)
            audio_config = speechsdk.audio.AudioConfig(stream=push_stream)

            recognizer = speechsdk.SpeechRecognizer(
                speech_config=self.speech_config,
                audio_config=audio_config
            )

            # ── Interim results ─────────────────────────────────────────────
            # Fires while the user is still talking — gives a live "typing"
            # feel and lets the UI show text before the user has even finished.
            def _on_recognizing(evt):
                text = evt.result.text.strip()
                if text:
                    logger.debug(f"[{sid}] Interim: {text}")
                    try:
                        on_interim(text)
                    except Exception as cb_err:
                        logger.error(f"[{sid}] on_interim callback error: {cb_err}")

            # ── Final results ────────────────────────────────────────────────
            # Fires once silence_timeout ms of silence is detected.
            def _on_recognized(evt):
                text = evt.result.text.strip()
                if text:
                    logger.info(f"[{sid}] Final: {text}")
                    try:
                        on_final(text)
                    except Exception as cb_err:
                        logger.error(f"[{sid}] on_final callback error: {cb_err}")

            # ── Errors / cancellation ────────────────────────────────────────
            def _on_canceled(evt):
                if evt.reason == speechsdk.CancellationReason.Error:
                    logger.error(f"[{sid}] Recognition error: {evt.error_details}")
                    try:
                        on_error(evt.error_details or str(evt.reason))
                    except Exception as cb_err:
                        logger.error(f"[{sid}] on_error callback error: {cb_err}")
                else:
                    logger.info(f"[{sid}] Recognition cancelled: {evt.reason}")

            recognizer.recognizing.connect(_on_recognizing)
            recognizer.recognized.connect(_on_recognized)
            recognizer.canceled.connect(_on_canceled)

            # Non-blocking start — does not hold up the WebSocket thread
            recognizer.start_continuous_recognition_async()

            self._sessions[sid] = {
                'push_stream': push_stream,
                'recognizer':  recognizer,
                'started_at':  time.time(),
            }
            logger.info(f"[{sid}] Push-stream recognizer started")

        except Exception as e:
            logger.error(f"[{sid}] setup_session error: {e}")
            raise

    def write_audio_chunk(self, sid: str, audio_data) -> None:
        """
        Feed one audio chunk into the session's push stream.

        ROOT CAUSE FIX:
            process_audio_chunk() always returned None and never wrote
            any data to Azure. This method actually pushes bytes into the
            SDK so recognition can happen in real time.

        Accepts raw bytes OR a base64-encoded string — the browser often
        sends base64 when using JSON WebSocket messages.
        """
        session = self._sessions.get(sid)
        if not session:
            logger.warning(f"[{sid}] write_audio_chunk called but no session is set up")
            return

        try:
            if isinstance(audio_data, str):
                # Browser sent base64-encoded audio inside a JSON message
                audio_bytes = base64.b64decode(audio_data)
            elif isinstance(audio_data, (bytes, bytearray)):
                audio_bytes = bytes(audio_data)
            else:
                logger.warning(f"[{sid}] Unexpected audio_data type: {type(audio_data)}")
                return

            session['push_stream'].write(audio_bytes)

        except Exception as e:
            logger.error(f"[{sid}] write_audio_chunk error: {e}")

    def stop_session(self, sid: str) -> None:
        """
        Stop recognition and release resources for a session.

        FIX: The old stop_continuous_recognition() re-raised exceptions,
             risking resource leaks. This is best-effort with graceful cleanup.
        """
        session = self._sessions.pop(sid, None)
        if not session:
            return

        # Close push stream first — tells the SDK no more audio is coming
        try:
            session['push_stream'].close()
        except Exception as e:
            logger.error(f"[{sid}] push_stream.close() error: {e}")

        try:
            session['recognizer'].stop_continuous_recognition_async()
            logger.info(f"[{sid}] Recognizer stopped")
        except Exception as e:
            logger.error(f"[{sid}] stop_continuous_recognition error: {e}")
            # Intentionally not re-raising — best-effort cleanup only

    def stop_all_sessions(self) -> None:
        """Stop every active session. Call this on server shutdown."""
        for sid in list(self._sessions.keys()):
            self.stop_session(sid)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def is_session_active(self, sid: str) -> bool:
        return sid in self._sessions

    def get_session_info(self, sid: str) -> Optional[Dict]:
        session = self._sessions.get(sid)
        if not session:
            return None
        return {
            'sid':       sid,
            'started_at': session['started_at'],
            'uptime_s':  round(time.time() - session['started_at'], 2),
        }
