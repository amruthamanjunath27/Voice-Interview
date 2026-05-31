import logging
from typing import Dict, Any
import time
import os

logger = logging.getLogger(__name__)


class WebSocketVoiceHandler:
    """
    Handle WebSocket connections for real-time voice streaming.

    Key fixes vs the original:
      - handle_start_recognition now calls voice_processor.setup_session(),
        which creates a real PushAudioInputStream + SpeechRecognizer per session.
      - handle_audio_chunk feeds audio into the push stream instead of
        calling the old process_audio_chunk() stub that always returned None.
      - handle_stop_recognition actually stops the recognizer and cleans up.
      - Interim transcripts are emitted back to the client via socketio so
        the UI shows live "typing" text while the user is speaking.

    The socketio instance must be passed in on construction so that
    recognition callbacks (which run on Azure SDK background threads)
    can emit events back to the correct client room.
    """

    def __init__(self, voice_processor, socketio):
        """
        Parameters
        ----------
        voice_processor : StreamingVoiceProcessor
        socketio        : Flask-SocketIO instance  (needed for thread-safe emit)
        """
        self.voice_processor = voice_processor
        self.socketio         = socketio
        self.active_sessions: Dict[str, Dict] = {}
        self.answer_timeout   = int(os.getenv('ANSWER_TIME_LIMIT', '300'))   # seconds
        self.silence_timeout  = int(os.getenv('SILENCE_TIMEOUT_MS', '1200')) / 1000

    # ------------------------------------------------------------------
    # Connection lifecycle
    # ------------------------------------------------------------------

    def handle_connect(self, sid: str) -> Dict[str, Any]:
        """Register a new WebSocket session."""
        logger.info(f'Client connected: {sid}')
        self.active_sessions[sid] = {
            'connected_at':        time.time(),
            'recording_started_at': None,
            'chunks_received':     0,
            'last_chunk_time':     time.time(),
            'timeout_exceeded':    False,
        }
        return {
            'status':         'success',
            'message':        'WebSocket connected',
            'answer_timeout': self.answer_timeout,
        }

    def handle_disconnect(self, sid: str):
        """Clean up on disconnect — stop the recognizer if it is still running."""
        logger.info(f'Client disconnected: {sid}')
        # FIX: stop the Azure recognizer when the client drops
        if self.voice_processor.is_session_active(sid):
            self.voice_processor.stop_session(sid)
        if sid in self.active_sessions:
            del self.active_sessions[sid]

    # ------------------------------------------------------------------
    # Recognition control
    # ------------------------------------------------------------------

    def handle_start_recognition(self, sid: str) -> Dict[str, Any]:
        """
        Start speech recognition for this session.

        ROOT CAUSE FIX:
            The original method only updated a timestamp and returned 'success'.
            It never started any Azure recognizer.

            Now it calls voice_processor.setup_session() which creates a
            PushAudioInputStream + SpeechRecognizer pair wired to three
            callbacks that emit WebSocket events back to the client.
        """
        try:
            logger.info(f'[{sid}] Starting recognition')

            # ── Callback: interim result (user still speaking) ───────────
            def on_interim(text: str):
                """Emit partial transcript while the user is still talking."""
                self.socketio.emit(
                    'interim_transcript',
                    {'text': text, 'is_final': False},
                    room=sid
                )

            # ── Callback: final result (silence detected) ────────────────
            def on_final(text: str):
                """Emit final transcript — this is what triggers the AI response."""
                self.socketio.emit(
                    'final_transcript',
                    {'text': text, 'is_final': True},
                    room=sid
                )

            # ── Callback: error / cancellation ──────────────────────────
            def on_error(detail: str):
                self.socketio.emit(
                    'recognition_error',
                    {'type': 'recognition', 'message': detail},
                    room=sid
                )

            self.voice_processor.setup_session(sid, on_interim, on_final, on_error)

            if sid in self.active_sessions:
                self.active_sessions[sid]['recording_started_at'] = time.time()

            return {
                'status':  'success',
                'message': 'Recognition started',
                'timeout': self.answer_timeout,
            }
        except Exception as e:
            logger.error(f'[{sid}] Recognition start error: {e}')
            return {'status': 'error', 'message': str(e)}

    def handle_stop_recognition(self, sid: str) -> Dict[str, Any]:
        """
        Stop speech recognition for this session.

        ROOT CAUSE FIX:
            The original method returned 'success' without calling anything.
            Now it actually stops the Azure recognizer and cleans up the
            push stream so Azure does not keep billing for an open connection.
        """
        try:
            logger.info(f'[{sid}] Stopping recognition')
            self.voice_processor.stop_session(sid)   # best-effort, won't raise
            return {'status': 'success', 'message': 'Recognition stopped'}
        except Exception as e:
            logger.error(f'[{sid}] Recognition stop error: {e}')
            return {'status': 'error', 'message': str(e)}

    # ------------------------------------------------------------------
    # Audio streaming
    # ------------------------------------------------------------------

    def handle_audio_chunk(self, sid: str, data: Dict[str, Any]) -> Dict[str, Any]:
        """
        Receive one audio chunk from the browser and feed it to Azure.

        ROOT CAUSE FIX:
            The original called voice_processor.process_audio_chunk() which
            was a stub that always returned None — audio was silently discarded.

            Now audio_data is written into the session's PushAudioInputStream
            via voice_processor.write_audio_chunk(), and Azure immediately
            begins recognising it.
        """
        try:
            start_time = time.time()
            audio_data = data.get('audio')

            if not audio_data:
                return {'status': 'error', 'message': 'No audio data in chunk'}

            if sid not in self.active_sessions:
                return {'status': 'error', 'message': 'Session not found'}

            session = self.active_sessions[sid]

            # ── Answer time-limit guard ──────────────────────────────────
            if session['recording_started_at']:
                elapsed = time.time() - session['recording_started_at']
                if elapsed > self.answer_timeout:
                    session['timeout_exceeded'] = True
                    logger.warning(
                        f'[{sid}] Answer timeout: {elapsed:.1f}s > {self.answer_timeout}s'
                    )
                    return {
                        'status':  'timeout',
                        'message': f'Answer time limit ({self.answer_timeout}s) exceeded',
                        'elapsed': elapsed,
                    }
            else:
                session['recording_started_at'] = time.time()

            session['chunks_received']  += 1
            session['last_chunk_time']   = time.time()

            # ── Push audio into Azure SDK ────────────────────────────────
            # Recognition results are returned asynchronously via the callbacks
            # registered in handle_start_recognition, not as a return value here.
            if self.voice_processor.is_session_active(sid):
                self.voice_processor.write_audio_chunk(sid, audio_data)
            else:
                logger.warning(f'[{sid}] Audio chunk received but recognizer not started')

            latency = (time.time() - start_time) * 1000
            return {
                'status':  'success',
                'latency': round(latency, 2),
            }

        except Exception as e:
            logger.error(f'[{sid}] Audio chunk error: {e}')
            return {
                'status':  'error',
                'type':    'audio_processing',
                'message': str(e),
            }

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    def get_session_stats(self, sid: str) -> Dict[str, Any]:
        if sid not in self.active_sessions:
            return {}

        session = self.active_sessions[sid]
        elapsed = time.time() - session['connected_at']
        recording_duration = (
            time.time() - session['recording_started_at']
            if session['recording_started_at'] else 0
        )
        return {
            'chunks_received':    session['chunks_received'],
            'duration':           elapsed,
            'recording_duration': recording_duration,
            'timeout_exceeded':   session['timeout_exceeded'],
            'answer_timeout':     self.answer_timeout,
            'time_remaining':     max(0, self.answer_timeout - recording_duration),
            'recognizer_active':  self.voice_processor.is_session_active(sid),
        }
