// ─────────────────────────────────────────────────────────────────────────────
// NOTE — this file is currently not connected to the interview flow.
//
// app.js drives speech recognition directly in the browser using the Azure
// Cognitive Services Speech SDK (SpeechSDK). The EnhancedVoiceHandler class
// below sets up a Socket.IO connection and streams audio chunks to the Python
// backend (websocket_handler.py + voice_handler.py), but initWebSocket() is
// never called from app.js, so the whole path is dormant.
//
// To activate it:
//   1. Call  voiceHandler.initWebSocket()  after DOMContentLoaded in app.js.
//   2. Wire  window.onInterimTranscript / window.onFinalTranscript  callbacks
//      so the socket events update appState and trigger processResponse().
//   3. Replace the SpeechSDK.SpeechRecognizer block in startListening() with
//      calls to voiceHandler.streamAudioChunk() instead.
//
// Until that wiring is done, this file has no effect and can be removed from
// the <script> tags in index.html without breaking anything.
// ─────────────────────────────────────────────────────────────────────────────

// Enhanced Voice Handler with WebSocket, Error Handling, and Performance Optimization
class EnhancedVoiceHandler {
    constructor() {
        this.socket = null;
        this.isConnected = false;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
        this.audioChunkSize = 4096; // Optimized chunk size
        this.performanceMetrics = {
            startTime: null,
            endTime: null,
            latency: 0
        };
    }

    // Initialize WebSocket connection
    async initWebSocket() {
        try {
            // Load Socket.IO library if not already loaded
            if (typeof io === 'undefined') {
                await this.loadSocketIO();
            }

            this.socket = io({
                transports: ['websocket', 'polling'],
                reconnection: true,
                reconnectionAttempts: this.maxReconnectAttempts,
                reconnectionDelay: 1000
            });

            this.setupSocketListeners();
            return true;
        } catch (error) {
            console.error('WebSocket initialization error:', error);
            this.showError('Failed to establish real-time connection', 'connection');
            return false;
        }
    }

    // Load Socket.IO library dynamically
    loadSocketIO() {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = 'https://cdn.socket.io/4.5.4/socket.io.min.js';
            script.onload = resolve;
            script.onerror = reject;
            document.head.appendChild(script);
        });
    }

    // Setup WebSocket event listeners
    setupSocketListeners() {
        this.socket.on('connect', () => {
            console.log('✅ WebSocket connected');
            this.isConnected = true;
            this.reconnectAttempts = 0;
            this.hideError('connection');
        });

        this.socket.on('disconnect', () => {
            console.log('❌ WebSocket disconnected');
            this.isConnected = false;
            this.showError('Connection lost. Reconnecting...', 'connection');
        });

        this.socket.on('reconnect_attempt', (attempt) => {
            console.log(`🔄 Reconnection attempt ${attempt}`);
            this.reconnectAttempts = attempt;
        });

        this.socket.on('reconnect_failed', () => {
            console.error('❌ Reconnection failed');
            this.showError('Unable to reconnect. Please refresh the page.', 'connection');
        });

        this.socket.on('error', (error) => {
            console.error('WebSocket error:', error);
            this.handleSocketError(error);
        });

        this.socket.on('chunk_received', (data) => {
            console.log(`Audio chunk processed in ${data.latency}ms`);
        });

        // FIX: Handle transcript events emitted by the fixed backend.
        // 'interim_transcript' fires while the user is still speaking (live text).
        // 'final_transcript'   fires once silence is detected (triggers AI evaluation).
        this.socket.on('interim_transcript', (data) => {
            console.log(`[Interim] ${data.text}`);
            if (typeof window.onInterimTranscript === 'function') {
                window.onInterimTranscript(data.text);
            }
        });

        this.socket.on('final_transcript', (data) => {
            console.log(`[Final] ${data.text}`);
            if (typeof window.onFinalTranscript === 'function') {
                window.onFinalTranscript(data.text);
            }
        });

        this.socket.on('recognition_error', (data) => {
            console.error(`[Recognition error] ${data.message}`);
            this.handleSocketError(data);
        });
    }

    // Check microphone permissions
    async checkMicrophonePermissions() {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            stream.getTracks().forEach(track => track.stop());
            return true;
        } catch (error) {
            console.error('Microphone permission error:', error);
            
            if (error.name === 'NotAllowedError') {
                this.showError('Microphone access denied. Please allow microphone permissions.', 'microphone');
            } else if (error.name === 'NotFoundError') {
                this.showError('No microphone detected. Please connect a microphone.', 'microphone');
            } else {
                this.showError('Microphone error: ' + error.message, 'microphone');
            }
            return false;
        }
    }

    // Get speech token with retry logic
    async getSpeechTokenWithRetry() {
        const maxRetries = 3;
        let lastError = null;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                console.log(`🔑 Fetching speech token (attempt ${attempt}/${maxRetries})`);
                
                const response = await fetch('/api/speech-token-retry', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' }
                });

                if (!response.ok) {
                    const errorData = await response.json();
                    throw new Error(errorData.error || 'Token fetch failed');
                }

                const data = await response.json();
                if (data.success) {
                    console.log(`✅ Speech token obtained (attempt ${data.attempt})`);
                    return data;
                }
            } catch (error) {
                console.error(`❌ Token fetch attempt ${attempt} failed:`, error);
                lastError = error;
                
                if (attempt < maxRetries) {
                    await this.delay(1000 * attempt); // Exponential backoff
                }
            }
        }

        this.showError('Failed to initialize speech service. Please try again.', 'token');
        throw lastError;
    }

    // Stream audio chunks via WebSocket
    streamAudioChunk(audioData) {
        if (!this.isConnected) {
            console.warn('WebSocket not connected, buffering audio...');
            return;
        }

        try {
            this.socket.emit('audio_chunk', {
                audio: audioData,
                timestamp: Date.now()
            });
        } catch (error) {
            console.error('Audio streaming error:', error);
            this.handleSocketError(error);
        }
    }

    // Start performance tracking
    startPerformanceTracking() {
        this.performanceMetrics.startTime = performance.now();
    }

    // End performance tracking and log metrics
    endPerformanceTracking(audioDuration) {
        this.performanceMetrics.endTime = performance.now();
        this.performanceMetrics.latency = this.performanceMetrics.endTime - this.performanceMetrics.startTime;

        const metrics = {
            latency: this.performanceMetrics.latency,
            audio_duration: audioDuration,
            processing_time: this.performanceMetrics.latency - audioDuration,
            session_id: this.getSessionId()
        };

        // Log metrics to backend
        fetch('/api/performance-metrics', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(metrics)
        }).catch(err => console.error('Metrics logging failed:', err));

        // Check if latency is within acceptable range (< 3 seconds)
        if (this.performanceMetrics.latency > 3000) {
            console.warn(`⚠️ High latency detected: ${this.performanceMetrics.latency}ms`);
        } else {
            console.log(`✅ Latency: ${this.performanceMetrics.latency}ms`);
        }

        return metrics;
    }

    // Handle socket errors
    handleSocketError(error) {
        if (error.type === 'audio_processing') {
            this.showError('Audio processing error. Please try again.', 'processing');
        } else if (error.type === 'recognition_start') {
            this.showError('Failed to start speech recognition.', 'recognition');
        } else {
            this.showError('An error occurred. Please try again.', 'general');
        }
    }

    // Show error message to user
    showError(message, type) {
        const errorContainer = document.getElementById('voiceErrorContainer') || this.createErrorContainer();
        errorContainer.innerHTML = `
            <div class="voice-error voice-error-${type}">
                <i class="fas fa-exclamation-triangle"></i>
                <span>${message}</span>
                <button onclick="voiceHandler.hideError('${type}')" class="error-close">
                    <i class="fas fa-times"></i>
                </button>
            </div>
        `;
        errorContainer.style.display = 'block';
    }

    // Hide error message
    hideError(type) {
        const errorContainer = document.getElementById('voiceErrorContainer');
        if (errorContainer) {
            const errorElement = errorContainer.querySelector(`.voice-error-${type}`);
            if (errorElement) {
                errorElement.remove();
            }
            if (errorContainer.children.length === 0) {
                errorContainer.style.display = 'none';
            }
        }
    }

    // Create error container if it doesn't exist
    createErrorContainer() {
        let container = document.getElementById('voiceErrorContainer');
        if (!container) {
            container = document.createElement('div');
            container.id = 'voiceErrorContainer';
            container.style.cssText = 'position: fixed; top: 20px; right: 20px; z-index: 9999; max-width: 400px;';
            document.body.appendChild(container);
        }
        return container;
    }

    // Utility: delay function
    delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Get or create session ID
    getSessionId() {
        let sessionId = sessionStorage.getItem('interview_session_id');
        if (!sessionId) {
            sessionId = 'session_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
            sessionStorage.setItem('interview_session_id', sessionId);
        }
        return sessionId;
    }

    // Cleanup
    disconnect() {
        if (this.socket) {
            this.socket.disconnect();
            this.isConnected = false;
        }
    }
}

// Global instance
const voiceHandler = new EnhancedVoiceHandler();

// Add CSS for error messages
const style = document.createElement('style');
style.textContent = `
    .voice-error {
        background: #fee;
        border: 2px solid #f88;
        border-radius: 8px;
        padding: 12px 16px;
        margin-bottom: 10px;
        display: flex;
        align-items: center;
        gap: 10px;
        box-shadow: 0 4px 6px rgba(0,0,0,0.1);
        animation: slideIn 0.3s ease-out;
    }
    .voice-error i.fa-exclamation-triangle {
        color: #d33;
        font-size: 20px;
    }
    .voice-error span {
        flex: 1;
        color: #333;
        font-size: 14px;
    }
    .error-close {
        background: none;
        border: none;
        color: #999;
        cursor: pointer;
        font-size: 16px;
        padding: 0;
    }
    .error-close:hover {
        color: #333;
    }
    @keyframes slideIn {
        from {
            transform: translateX(100%);
            opacity: 0;
        }
        to {
            transform: translateX(0);
            opacity: 1;
        }
    }
`;
document.head.appendChild(style);
