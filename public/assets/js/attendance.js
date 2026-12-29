/**
 * Attendance System Logic
 * Consolidated and Optimized
 */

// Global variables
let video = document.getElementById('video');
let canvas = document.getElementById('overlay'); // Ensure ID matches HTML
let videoInterval;
let labeledFaceDescriptors = [];
let faceMatcher = null; // Built once after descriptors load, NOT every detection cycle
let members = [];
let scanMode = null; // 'masuk' or 'pulang'
let isCameraActive = false;
let isPresensiSuccess = false;
// Global for speech synthesis
window.lastSpokenMessage = null;
let isDetectionPaused = false;
let isDetectionStopped = false;
let isProcessingRecognition = false;
let processedLabels = new Map();
let recognitionCompleted = false;
let logMasukData = [];
let logPulangData = [];
let currentRecognitionData = null;

// UI Elements (Lazy bound)
let loadingOverlay = document.getElementById('loading-overlay');
let presensiStatus = document.getElementById('presensi-status');
let scanButtonsContainer = document.getElementById('scan-buttons');
let videoContainer = document.getElementById('video-container');
let btnBackScan = document.getElementById('btn-back-scan');
let btnScanMasuk = document.getElementById('btn-scan-masuk');
let btnScanPulang = document.getElementById('btn-scan-pulang');

// Configuration
window.detectionConfig = window.detectionConfig || {};
const detectionConfig = window.detectionConfig;
// Merge default values if not already defined from settings
const defaultDetectionConfig = {
    faceMatcherThreshold: 0.4,
    recognitionThreshold: 0.4,
    qualityThreshold: 0.25,
    scoreThreshold: 0.5,
    inputSize: 320,
    minFaceSize: 50,
    maxFaces: 1,
    detectionThrottle: 100,
    strictMode: true,
    multiAttemptValidation: true,
    genderValidation: true,
    minConfidencePercent: 65 // Minimum confidence % required to accept (loaded from settings)
};
for (const key in defaultDetectionConfig) {
    if (detectionConfig[key] === undefined) {
        detectionConfig[key] = defaultDetectionConfig[key];
    }
}

// ---- Liveness Detection State ----
const livenessState = {
    blinkCount: 0,
    earHistory: [],
    baselineEar: null,
    blinkThreshold: 0.75,     // Ratio: blink if earAvg < baseline * 0.75
    absoluteThreshold: 0.22,  // Used BEFORE calibration is done
    minBlinksRequired: 1,
    isBlinking: false,
    consecutiveBlinkFrames: 0,
    minBlinkFrames: 1,
    livenessConfirmed: false,
    totalFrames: 0,
    consecutiveRecognitionFrames: 0,
    lastMatchLabel: null,      // consecutive frames must agree on the same person
    autoConfirmAfterFrames: 3, // Only 3 recognition frames needed (~1-2s max)
    nullFramesDuringBlink: 0,
    calibrationFrames: 3       // Only 3 frames to calibrate EAR baseline
};

const performanceStats = {
    detectionCount: 0,
    totalDetectionTime: 0,
    averageDetectionTime: 0,
    lastDetectionTime: 0
};

// ---- Helpers ----
function qs(selector) { return document.querySelector(selector); }
function qsa(selector) { return document.querySelectorAll(selector); }

// Notification Wrapper
function statusMessage(msg, classes) {
    if (presensiStatus) {
        presensiStatus.textContent = msg;
        presensiStatus.className = `fixed bottom-10 left-1/2 -translate-x-1/2 bg-white text-gray-800 px-6 py-3 rounded-full font-medium shadow-xl z-70 animate-fade-in-up ${classes || ''}`;
        presensiStatus.classList.remove('hidden');
        
        // Speak if critical
        if (classes && (classes.includes('red') || classes.includes('green'))) {
             if (typeof speak === 'function') speak(msg);
        }
        
        // Auto hide after 5s
        setTimeout(() => {
            if (presensiStatus) presensiStatus.classList.add('hidden');
        }, 5000);
    } else {
        // Fallback
        if (typeof showNotif === 'function') showNotif(msg, classes.includes('green'));
    }
}

// Device Detection
function isMobileDevice() {
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
}

// Fetch public IP or use cached one
async function getPublicIp() {
    if (window.__publicIp) return window.__publicIp;
    const cached = sessionStorage.getItem('cached_public_ip');
    if (cached) return cached;
    try {
        const resp = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(500) });
        if (resp.ok) {
            const data = await resp.json();
            if (data.ip) {
                sessionStorage.setItem('cached_public_ip', data.ip);
                window.__publicIp = data.ip;
                return data.ip;
            }
        }
    } catch (e) {
        console.warn('Failed to fetch public IP:', e);
    }
    return '';
}

// Get WiFi SSID (if supported by browser/wrapper)
async function getWifiSsid() {
    let wifiSSID = '';
    try {
        if (navigator.connection) {
            const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (connection && connection.type === 'wifi' && connection.wifiSSID) {
                wifiSSID = connection.wifiSSID;
            }
        }
        if (!wifiSSID && navigator.connection && 'getNetworkInformation' in navigator.connection) {
            const networkInfo = await navigator.connection.getNetworkInformation();
            if (networkInfo && networkInfo.wifiSSID) {
                wifiSSID = networkInfo.wifiSSID;
            }
        }
    } catch (e) {}
    return wifiSSID;
}

function detectDevicePerformance() {
    const cores = navigator.hardwareConcurrency || 4;
    const memory = navigator.deviceMemory || 4;
    if (cores <= 4 && memory <= 4) return 'low';
    if (cores <= 8 && memory <= 8) return 'medium';
    return 'high';
}

function getAdjustedRecognitionThreshold() {
    // Strictly enforce threshold to prevent false positives (matching wrong person).
    // Do not increase threshold for mobile/low perf devices.
    return detectionConfig.recognitionThreshold;
}

function getAdjustedQualityThreshold() {
    const perf = detectDevicePerformance();
    const isMobile = isMobileDevice();
    let threshold = detectionConfig.qualityThreshold;
    if (isMobile) threshold -= 0.05;
    if (perf === 'low') threshold -= 0.05;
    return Math.max(0.1, threshold);
}

function getAdjustedFaceMatcherThreshold() { return detectionConfig.faceMatcherThreshold; }

// Distance threshold from settings (was hardcoded 0.5 = accepts 50% similarity,
// too loose: different people often land at 0.4-0.5 with face-api descriptors).
function buildFaceMatcher() {
    const t = parseFloat(detectionConfig.faceMatcherThreshold);
    return new faceapi.FaceMatcher(labeledFaceDescriptors, t > 0 && t < 1 ? t : 0.4);
}

// Min gap between best and runner-up person. Below it the face is ambiguous
// (looks like two employees) and must not be auto-accepted.
const MIN_MATCH_MARGIN = 0.06;

// Distance to the closest *other* person; Infinity when gallery holds one person.
function secondBestDistance(descriptor, bestLabel) {
    let min = Infinity;
    for (const ld of faceMatcher.labeledDescriptors) {
        if (ld.label === bestLabel) continue;
        for (const d of ld.descriptors) min = Math.min(min, faceapi.euclideanDistance(descriptor, d));
    }
    return min;
}

// One frame is noisy (light, blur, pose), so matching uses the mean of recent frames.
const DESCRIPTOR_WINDOW = 5;
// Measured on registered photos: same person stays below 0.44, others are mostly above.
const NEW_PERSON_DISTANCE = 0.45;
let descriptorWindow = [];

function averageDescriptors(list) {
    return list[0].map((_, i) => list.reduce((sum, d) => sum + d[i], 0) / list.length);
}

function smoothDescriptor(descriptor) {
    if (descriptorWindow.length && faceapi.euclideanDistance(descriptor, averageDescriptors(descriptorWindow)) > NEW_PERSON_DISTANCE) {
        descriptorWindow = []; // someone else stepped in: never blend two people
        livenessState.consecutiveRecognitionFrames = 0;
    }
    descriptorWindow = [...descriptorWindow, descriptor].slice(-DESCRIPTOR_WINDOW);
    return averageDescriptors(descriptorWindow);
}

// Small or turned faces give unreliable descriptors. Nose-to-eye-corner ratio is ~1 when frontal.
function isUsableFace(detection) {
    const p = detection.landmarks.positions;
    const left = p[30].x - p[36].x;
    const right = p[45].x - p[30].x;
    return detection.detection.box.width >= detectionConfig.minFaceSize
        && Math.min(left, right) / Math.max(left, right) >= 0.4;
}

// Detector input size for the recognition pass. 160 gave coarse boxes/landmarks,
// so the aligned face crop (and its descriptor) was noisy -> wrong matches.
function getRecognitionInputSize() {
    const wanted = parseInt(detectionConfig.inputSize, 10) || 320;
    const cap = detectDevicePerformance() === 'low' ? 224 : 416;
    return Math.max(224, Math.round(Math.min(wanted, cap) / 32) * 32);
}

// ---- Face Recognition Setup ----

async function initializeFaceRecognition() {
    try {
        // Try WebGL for maximum performance
        try {
            await faceapi.tf.setBackend('webgl');
            await faceapi.tf.ready();
            console.log('Using WebGL backend for face recognition');
        } catch (e) {
            console.warn('WebGL failed, using CPU:', e);
            await faceapi.tf.setBackend('cpu');
            await faceapi.tf.ready();
        }

        // Initialize listeners once
        initAttendanceListeners();
        
        // Load models then immediately preload descriptors in background
        // so when user clicks scan button, everything is already ready
        loadFaceApiModels()
            .then(() => {
                // After models ready, preload face descriptors silently in background
                if (labeledFaceDescriptors.length === 0) {
                    console.log('📋 Preloading face descriptors in background...');
                    return loadLabeledFaceDescriptors();
                }
            })
            .then(() => {
                // Build faceMatcher immediately after descriptors load
                if (labeledFaceDescriptors.length > 0 && !faceMatcher) {
                    faceMatcher = buildFaceMatcher();
                    console.log(`✅ FaceMatcher prebuilt with ${labeledFaceDescriptors.length} members — scan will be instant!`);
                }
            })
            .catch(e => console.error('Background preload failed:', e));
        
        console.log('Face recognition system initialized');
    } catch (error) {
        console.error('Failed to initialize face recognition:', error);
    }
}

function initAttendanceListeners() {
    // Listeners are now managed globally or in layout_footer.php for better reliability
}

async function loadFaceApiModels() {
    if (window.faceApiModelsLoaded) return;
    if (window.loadingFaceApiModels) {
        // Wait if already loading
        while (window.loadingFaceApiModels) {
            await new Promise(r => setTimeout(r, 100));
            if (window.faceApiModelsLoaded) return;
        }
    }
    
    window.loadingFaceApiModels = true;
    
    const MODEL_URL = window.FACEAPI_MODEL_URL || 'assets/face-models';
    
    try {
        console.log('🚀 Loading face recognition models...');
        updateLoadingProgress(5, 'Menginisialisasi backend AI...');
        
        // Ensure backend is ready
        await faceapi.tf.ready();
        updateLoadingProgress(15, 'Memuat model deteksi wajah...');
        
        // Load models sequentially with progress updates
        await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
        updateLoadingProgress(50, 'Memuat model landmark wajah...');
        await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
        updateLoadingProgress(80, 'Memuat model pengenalan wajah...');
        await faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL);
        updateLoadingProgress(100, 'Model AI siap!');
        window.faceApiModelsLoaded = true;
    } catch (e) {
        console.error('Error loading models', e);
        updateLoadingProgress(0, 'Gagal memuat model. Coba muat ulang halaman.');
        throw e;
    } finally {
        window.loadingFaceApiModels = false;
    }
}

/**
 * Update loading progress bar and status text in the loading overlay.
 * @param {number} percent - 0 to 100
 * @param {string} message - Status message to display
 */
function updateLoadingProgress(percent, message) {
    const progressEl = document.getElementById('loading-progress');
    const progressBar = document.getElementById('loading-progress-bar');
    const progressPct = document.getElementById('loading-progress-pct');
    if (progressEl) progressEl.textContent = message || '';
    if (progressBar) progressBar.style.width = Math.min(100, Math.max(0, percent)) + '%';
    if (progressPct) progressPct.textContent = Math.round(percent) + '%';
}

async function loadLabeledFaceDescriptors() {
    if (typeof api !== 'function') return;
    
    // Guard: prevent concurrent calls
    if (window._loadingDescriptors) {
        console.log('⏳ Descriptor load already in progress, waiting...');
        while (window._loadingDescriptors) {
            await new Promise(r => setTimeout(r, 100));
        }
        return; // Already loaded by the concurrent call
    }
    if (labeledFaceDescriptors.length > 0 && faceMatcher) {
        return; // Already fully loaded
    }
    
    window._loadingDescriptors = true;
    
    const urlParams = new URLSearchParams(window.location.search);
    const mode = urlParams.get('mode');
    const isLateReq = mode === 'late_req';
    
    try {
        const startTime = performance.now();
        let membersToProcess = [];
        const currentUserId = window.currentUserId || (typeof _currentUser !== 'undefined' ? _currentUser.id : null);
        
        if (isLateReq) {
            const res = await api('?ajax=get_current_user_descriptor', {}, { cache: true });
            if (res.ok && res.data) {
                membersToProcess = [res.data];
                members = [res.data];
            }
        } else {
            const res = await api('?ajax=get_members&light=1');
            members = res.data || [];
            
            // PRIORITY: Sort currently logged-in user to the front of the list
            if (currentUserId) {
                members.sort((a, b) => {
                    const idA = a.id || a[0];
                    const idB = b.id || b[0];
                    if (idA == currentUserId) return -1;
                    if (idB == currentUserId) return 1;
                    return 0;
                });
            }
            membersToProcess = members;
        }

        const totalMembers = membersToProcess.length;
        if (totalMembers === 0) {
            window._loadingDescriptors = false;
            return;
        }

        let processedCount = 0;
        const updateProgress = (pct, msg) => {
            if (typeof updateLoadingProgress === 'function') {
                updateLoadingProgress(pct, msg);
            } else {
                const el = document.getElementById('loading-progress');
                if (el) el.textContent = msg;
                const bar = document.getElementById('loading-progress-bar');
                if (bar) bar.style.width = pct + '%';
                const pctText = document.getElementById('loading-progress-pct');
                if (pctText) pctText.textContent = pct + '%';
            }
        };

        // --- Fast path: Use IndexedDB cache if available ---
        const versionKey = typeof computeMembersVersionKey === 'function' ? await computeMembersVersionKey(membersToProcess) : null;
        if (versionKey && typeof idbGetDescriptors === 'function') {
            const cached = await idbGetDescriptors(versionKey);

            if (cached && Array.isArray(cached) && cached.length > 0) {
                labeledFaceDescriptors = cached.map(item => new faceapi.LabeledFaceDescriptors(
                    item.label,
                    item.descriptors.map(d => new Float32Array(d))
                ));
                console.log('✅ Loaded face descriptors from IDB cache:', labeledFaceDescriptors.length, '| members:', membersToProcess.length);
                updateProgress(100, `✅ Sistem siap! ${labeledFaceDescriptors.length} wajah dimuat dari cache.`);
                window._loadingDescriptors = false;
                
                if (labeledFaceDescriptors.length > 0) {
                    faceMatcher = buildFaceMatcher();
                }
                return;
            }
        }

        // --- Medium path: Use pre-computed face_embedding from server DB (fast, no image loading) ---
        labeledFaceDescriptors = [];
        const membersWithValidEmbedding = membersToProcess.filter(m => {
            const embedding = m.face_embedding || m[8];
            if (!embedding) return false;
            try {
                const emb = JSON.parse(embedding);
                return Array.isArray(emb) && emb.length === 128;
            } catch (e) { return false; }
        });
        
        const membersNeedingCompute = membersToProcess.filter(m => {
            const embedding = m.face_embedding || m[8];
            let hasCompatibleEmbedding = false;
            if (embedding) {
                try {
                    hasCompatibleEmbedding = JSON.parse(embedding).length === 128;
                } catch(e) {}
            }
            const foto = m.foto_base64 || m[7];
            const hasFoto = m.has_foto || (foto && foto.length > 0);
            return !hasCompatibleEmbedding && hasFoto;
        });

        if (membersWithValidEmbedding.length > 0) {
            console.log(`⚡ Loading ${membersWithValidEmbedding.length} pre-computed 128-dim embeddings from server...`);
            for (const m of membersWithValidEmbedding) {
                try {
                    const embedding = m.face_embedding || m[8];
                    const desc = new Float32Array(JSON.parse(embedding));
                    const label = String(m.nim || m[3] || m.nama || m[4] || m.id || m[0]);
                    labeledFaceDescriptors.push(new faceapi.LabeledFaceDescriptors(label, [desc]));
                    
                    processedCount++;
                    if (totalMembers > 0) {
                        const pct = Math.round((processedCount / totalMembers) * 100);
                        updateProgress(pct, `Memuat data wajah: ${processedCount}/${totalMembers} (${pct}%)`);
                    }
                } catch (e) { console.warn('Failed to parse embedding for', m.nama || m[4]); }
            }
            console.log(`✅ Loaded ${labeledFaceDescriptors.length} embeddings instantly from server.`);
        }

        // --- Slow path: Only compute from image for members missing an embedding ---
        if (membersNeedingCompute.length > 0) {
            console.log(`🐢 Computing ${membersNeedingCompute.length} missing embeddings from photos (fallback)...`);
            for (const m of membersNeedingCompute) {
                processedCount++;
                let pct = 0;
                if (totalMembers > 0) {
                    pct = Math.round((processedCount / totalMembers) * 100);
                }
                const name = m.nama || m[4] || 'Pegawai';
                updateProgress(pct, `Menghitung vektor wajah: ${name} (${processedCount}/${totalMembers} - ${pct}%)`);
                
                try {
                    let photo = m.foto_base64 || m[7];
                    const memberId = m.id || m[0];
                    if (!photo && (m.has_foto || m[10]) && typeof api === 'function') {
                        const photoRes = await api(`?ajax=get_member_photo&id=${memberId}`);
                        if (photoRes && photoRes.ok) photo = photoRes.image;
                    }
                    
                    if (!photo) continue;
                    
                    const img = await faceapi.fetchImage(photo);
                    const det = await faceapi.detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.3 }))
                        .withFaceLandmarks().withFaceDescriptor();
                    if (det) {
                        const label = String(m.nim || m[3] || m.nama || m[4] || memberId);
                        labeledFaceDescriptors.push(new faceapi.LabeledFaceDescriptors(label, [det.descriptor]));
                        
                        // Save to server database so next time is instant for everyone
                        const formData = new FormData();
                        formData.append('ajax', 'save_face_embedding');
                        formData.append('id', memberId);
                        formData.append('embedding', JSON.stringify(Array.from(det.descriptor)));
                        formData.append('landmarks', JSON.stringify(det.landmarks.positions));
                        
                        if (window.USER_ROLE === 'admin') {
                            api('?ajax=save_face_embedding', formData).catch(err => {
                                console.error('Failed to save embedding for', name, err);
                            });
                        }
                    }
                } catch (err) { console.warn('Detection failed for', name, err); }
            }
        }

        if (labeledFaceDescriptors.length > 0) {
            faceMatcher = buildFaceMatcher();
        }
        
        // Save to IDB for next time
        if (versionKey && typeof idbSetDescriptors === 'function' && labeledFaceDescriptors.length > 0) {
            const toStore = labeledFaceDescriptors.map(ld => ({
                label: ld.label,
                descriptors: ld.descriptors.map(arr => Array.from(arr))
            }));
            idbSetDescriptors(versionKey, toStore).catch(() => {});
        }

        updateProgress(100, `✅ Sistem siap! ${labeledFaceDescriptors.length} wajah dimuat.`);
        console.log(`Loaded ${labeledFaceDescriptors.length} descriptors in ${(performance.now() - startTime).toFixed(2)}ms`);
    } catch (e) {
        console.error('Descriptor load failed:', e);
        updateProgress(0, '⚠️ Gagal memuat data wajah.');
    } finally {
        window._loadingDescriptors = false;
    }
}




// ---- Camera & Recognition Logic ----

async function startScan(mode) {
    scanMode = mode;
    isPresensiSuccess = false;
    isDetectionStopped = false;
    isDetectionPaused = false;
    isProcessingRecognition = false;
    currentRecognitionData = null;
    resetLiveness(); // Reset blink counter for each new scan
    // NOTE: Do NOT null faceMatcher here — keep it if descriptors already loaded
    
    // Show UI immediately
    if (scanButtonsContainer) scanButtonsContainer.classList.add('hidden');
    if (videoContainer) videoContainer.classList.remove('hidden');
    if (btnBackScan) btnBackScan.classList.remove('hidden');
    const stopBtn = qs('#btn-stop-detection');
    if (stopBtn) stopBtn.classList.remove('hidden');

    // Show appropriate log table
    const logMasuk = qs('#log-masuk-container');
    const logPulang = qs('#log-pulang-container');
    if (mode === 'masuk') {
        if (logMasuk) logMasuk.classList.remove('hidden');
        if (logPulang) logPulang.classList.add('hidden');
        loadLogMasuk();
    } else {
        if (logPulang) logPulang.classList.remove('hidden');
        if (logMasuk) logMasuk.classList.add('hidden');
        loadLogPulang();
    }

    // FAST PATH: If faceMatcher already ready from previous session, start immediately
    if (faceMatcher && labeledFaceDescriptors.length > 0) {
        if (!(await startVideo())) return; // startVideo already showed the reason
        statusMessage('Sistem siap! Arahkan wajah ke kamera.', 'bg-green-100 text-green-700');
        startVideoInterval();
        return;
    }


    statusMessage('Menginisialisasi sistem...', 'bg-blue-100 text-blue-700');
    
    // Show loading overlay with progress bar
    if (loadingOverlay) {
        loadingOverlay.classList.remove('hidden');
        updateLoadingProgress(0, 'Mempersiapkan sistem...');
    }

    // Start camera immediately (parallel with everything else)
    const cameraPromise = startVideo();

    try {
        // Ensure models are loaded
        if (!window.faceApiModelsLoaded) {
            await loadFaceApiModels();
        } else {
            updateLoadingProgress(80, 'Model AI sudah siap!');
        }

        // Load descriptors if needed
        if (labeledFaceDescriptors.length === 0) {
            await loadLabeledFaceDescriptors();
        } else {
            updateLoadingProgress(100, `✅ Sistem siap! ${labeledFaceDescriptors.length} wajah dimuat.`);
        }
    } catch (e) {
        console.error('System init failed:', e);
        if (loadingOverlay) loadingOverlay.classList.add('hidden');
        statusMessage('Gagal memuat sistem pengenalan wajah. Periksa koneksi lalu muat ulang halaman.', 'bg-red-100 text-red-700');
        return;
    }

    // Build faceMatcher if not yet built
    if (!faceMatcher && labeledFaceDescriptors.length > 0) {
        faceMatcher = buildFaceMatcher();
        console.log(`✅ FaceMatcher built with ${labeledFaceDescriptors.length} descriptors`);
    }

    // Hide loading overlay
    if (loadingOverlay) loadingOverlay.classList.add('hidden');

    // Wait for camera; startVideo already showed the reason if it failed
    if (!(await cameraPromise)) return;

    if (!faceMatcher) {
        statusMessage('Data wajah belum terdaftar. Hubungi admin untuk registrasi wajah.', 'bg-red-100 text-red-700');
        return;
    }

    statusMessage('Sistem siap! Arahkan wajah ke kamera.', 'bg-green-100 text-green-700');
    startVideoInterval();
}

// Returns true when the camera is streaming, false (with a visible reason) otherwise.
async function startVideo() {
    if (!video) return false;
    // Tell the user something is happening; on mobile the permission prompt or a
    // busy camera can keep getUserMedia pending with no feedback at all.
    const slowHint = setTimeout(() => statusMessage('Menunggu kamera... Izinkan akses kamera bila diminta, atau tutup aplikasi lain yang memakai kamera.', 'bg-yellow-100 text-yellow-700'), 6000);
    try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            const e = new Error('mediaDevices unavailable');
            e.name = 'InsecureContextError';
            throw e;
        }
        // Same resolution on every device: detector cost depends on inputSize, not on the camera,
        // and 320x240 left too few face pixels for a reliable match.
        const constraints = {
            audio: false,
            video: {
                facingMode: 'user',
                width:  { ideal: 640 },
                height: { ideal: 480 }
            }
        };

        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia(constraints);
        } catch (firstErr) {
            if (firstErr.name === 'NotAllowedError') throw firstErr; // retrying won't help
            console.warn('Camera with ideal constraints failed, trying fallback:', firstErr.message);
            // Fallback: try front camera with basic constraints
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
            } catch (secondErr) {
                console.warn('Front camera fallback failed, trying any camera:', secondErr.message);
                // Last resort: any available video
                stream = await navigator.mediaDevices.getUserMedia({ video: true });
            }
        }
        
        video.muted = true;               // required for autoplay on Android/iOS
        video.setAttribute('playsinline', '');
        video.srcObject = stream;
        isCameraActive = true;

        // Wait for metadata (may already be loaded, so check readyState first)
        await new Promise((resolve) => {
            if (video.readyState >= 1) return resolve();
            video.onloadedmetadata = () => resolve();
            setTimeout(resolve, 5000);
        });
        // Explicit play(): autoplay alone leaves the video black on some mobile browsers
        try { await video.play(); } catch (e) { console.warn('video.play() failed:', e); }

        console.log('✅ Camera ready:', video.videoWidth, 'x', video.videoHeight);
        return true;
    } catch (err) {
        console.error('Camera error:', err);
        let errMsg = 'Gagal mengakses kamera.';
        if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
            errMsg = 'Izin kamera ditolak. Harap aktifkan izin kamera di pengaturan browser Anda.';
        } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
            errMsg = 'Kamera tidak ditemukan. Pastikan perangkat Anda memiliki kamera.';
        } else if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
            errMsg = 'Kamera sedang digunakan oleh aplikasi lain. Tutup aplikasi lain yang menggunakan kamera.';
        } else if (err.name === 'OverconstrainedError') {
            errMsg = 'Kamera tidak mendukung konfigurasi yang diperlukan. Coba gunakan perangkat lain.';
        } else if (err.name === 'InsecureContextError') {
            errMsg = 'Browser tidak mengizinkan kamera. Buka aplikasi lewat https:// di Chrome/Safari (bukan browser bawaan aplikasi lain).';
        }
        statusMessage(errMsg, 'bg-red-100 text-red-700');
        return false;
    } finally {
        clearTimeout(slowHint);
    }
}

function stopVideo() {
    if (video && video.srcObject) {
        video.srcObject.getTracks().forEach(t => t.stop());
        video.srcObject = null;
    }
    isCameraActive = false;
    // Clear timeout-based loop (not setInterval)
    if (videoInterval) { clearTimeout(videoInterval); videoInterval = null; }
    _detectionRunning = false;
    if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
}

function resetPresensiPage() {
    stopVideo();
    isPresensiSuccess = false;
    if (scanButtonsContainer) scanButtonsContainer.classList.remove('hidden');
    if (videoContainer) videoContainer.classList.add('hidden');
    if (btnBackScan) btnBackScan.classList.add('hidden');
    const stopBtn = qs('#btn-stop-detection');
    if (stopBtn) stopBtn.classList.add('hidden');
    
    // Hide next scan button
    const nextBtn = qs('#next-scan-container');
    if (nextBtn) nextBtn.classList.add('hidden');
    
    // Hide confirmation modal
    const confirmModal = qs('#confirm-presensi-modal');
    if (confirmModal) confirmModal.classList.add('hidden');
    
    // Go back logic
    if (window.history.length > 1) {
       // window.history.back(); // Optional: depend on UX
    }
}

let _detectionRunning = false; // Prevent concurrent async detection calls
let lastRecognitionLabel = 'Posisikan wajah...';
let lastRecognitionColor = '#3b82f6';
let _frameCount = 0; // For throttling descriptor computation

let _lastRecognitionMatch = null; // Cached recognition result

function startVideoInterval() {
    if (!isCameraActive || videoInterval || !video) return;

    const detectionDelay = 80; // ms — fast enough to catch blinks
    const recognitionInputSize = getRecognitionInputSize();

    async function detectionLoop() {
        if (isDetectionStopped || !isCameraActive) return;
        if (videoInterval === null) return;

        // Strict guard: do not process frames if models or faceMatcher are not loaded/ready
        if (!window.faceApiModelsLoaded || !faceMatcher) {
            videoInterval = setTimeout(detectionLoop, detectionDelay);
            return;
        }

        if (!isPresensiSuccess && !isProcessingRecognition && !isDetectionPaused && !_detectionRunning) {
            _detectionRunning = true;
            _frameCount++;
            try {
                if (video.readyState < 2) {
                    _detectionRunning = false;
                    videoInterval = setTimeout(detectionLoop, detectionDelay);
                    return;
                }

                const displaySize = { width: video.clientWidth || 640, height: video.clientHeight || 480 };
                if (displaySize.width === 0) {
                    _detectionRunning = false;
                    videoInterval = setTimeout(detectionLoop, detectionDelay);
                    return;
                }

                faceapi.matchDimensions(canvas, displaySize);

                // ===================================================================
                // FAST PATH: Detect face + landmarks ONLY (no descriptor)
                // ~2x faster than full detection — used for liveness + bounding box
                // ===================================================================
                const runFullRecognition = faceMatcher && (
                    !livenessState.livenessConfirmed
                        ? (_frameCount % 3 === 0)   // Every 3rd frame before liveness
                        : true                       // Every frame after liveness confirmed (to trigger handleRecognition fast)
                );

                let detection;
                if (runFullRecognition) {
                    // Full pass: detector + landmarks + descriptor (slower, for recognition)
                    // Large input sizes miss faces close to the camera; 224 still finds them.
                    for (const inputSize of new Set([recognitionInputSize, 224])) {
                        detection = await faceapi.detectSingleFace(
                            video,
                            new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: 0.4 })
                        ).withFaceLandmarks().withFaceDescriptor();
                        if (detection) break;
                    }
                    if (!detection) {
                        descriptorWindow = [];
                        livenessState.consecutiveRecognitionFrames = 0;
                    }
                } else {
                    // Lightweight pass: detector + landmarks ONLY (for liveness + drawing)
                    const lightDetection = await faceapi.detectSingleFace(
                        video,
                        new faceapi.TinyFaceDetectorOptions({ inputSize: 128, scoreThreshold: 0.4 })
                    ).withFaceLandmarks();

                    // No descriptor: matching only runs on fresh descriptors, otherwise
                    // one stale descriptor would be counted as several "consistent" frames.
                    detection = lightDetection ? { ...lightDetection, descriptor: null } : null;
                }

                const ctx = canvas.getContext('2d');
                ctx.clearRect(0, 0, canvas.width, canvas.height);

                if (detection) {
                    window.lastDetectionForLandmark = detection;
                    const resized = faceapi.resizeResults(
                        { detection: detection.detection, landmarks: detection.landmarks },
                        displaySize
                    );
                    const box = resized.detection.box;
                    const mirroredX = displaySize.width - box.x - box.width;

                    // Resolve null-frame blink when face reappears
                    if (livenessState.nullFramesDuringBlink > 0) {
                        if (livenessState.isBlinking) {
                            livenessState.isBlinking = false;
                            livenessState.blinkCount++;
                            if (livenessState.blinkCount >= livenessState.minBlinksRequired) {
                                livenessState.livenessConfirmed = true;
                                console.log(`✅ Liveness confirmed (null-frame blink)`);
                            }
                        }
                        livenessState.nullFramesDuringBlink = 0;
                    }

                    // === LIVENESS CHECK (EAR) — runs every frame ===
                    if (!livenessState.livenessConfirmed && detection.landmarks) {
                        const lm = detection.landmarks.positions;
                        if (lm && lm.length >= 48) {
                            const earLeft = calcEAR(lm.slice(36, 42));
                            const earRight = calcEAR(lm.slice(42, 48));
                            const earAvg = (earLeft + earRight) / 2;

                            // Fast calibration: 3 frames
                            if (livenessState.earHistory.length < livenessState.calibrationFrames) {
                                if (earAvg > 0.15) livenessState.earHistory.push(earAvg);
                            } else if (!livenessState.baselineEar && livenessState.earHistory.length > 0) {
                                const sorted = [...livenessState.earHistory].sort((a,b) => a-b);
                                livenessState.baselineEar = sorted[Math.floor(sorted.length / 2)];
                                console.log(`👁️ EAR baseline: ${livenessState.baselineEar.toFixed(3)}`);
                            }

                            const dynamicThresh = livenessState.baselineEar
                                ? Math.max(livenessState.baselineEar * 0.75, 0.18)
                                : livenessState.absoluteThreshold;

                            const isEyesClosed = earAvg < dynamicThresh;
                            livenessState.totalFrames++;

                            if (isEyesClosed) {
                                livenessState.consecutiveBlinkFrames++;
                                if (!livenessState.isBlinking) livenessState.isBlinking = true;
                            } else {
                                if (livenessState.isBlinking) {
                                    livenessState.isBlinking = false;
                                    livenessState.blinkCount++;
                                    if (livenessState.blinkCount >= livenessState.minBlinksRequired) {
                                        livenessState.livenessConfirmed = true;
                                        console.log(`✅ Liveness via EAR blink!`);
                                    }
                                }
                                livenessState.consecutiveBlinkFrames = 0;
                            }
                        }
                    }
                    // === END LIVENESS ===

                    // RECOGNITION — only runs when we have a descriptor
                    if (faceMatcher && !isDetectionPaused && detection.descriptor && !isUsableFace(detection)) {
                        lastRecognitionLabel = 'Dekatkan wajah & hadap lurus ke kamera';
                        lastRecognitionColor = '#f97316';
                    } else if (faceMatcher && !isDetectionPaused && detection.descriptor) {
                        const descriptor = smoothDescriptor(detection.descriptor);
                        const bestMatch = faceMatcher.findBestMatch(descriptor);
                        const confidencePercent = Math.round((1 - bestMatch.distance) * 100);
                        const minConf = detectionConfig.minConfidencePercent || 65;
                        const isKnown = bestMatch.label !== 'unknown';
                        const ambiguous = isKnown &&
                            secondBestDistance(descriptor, bestMatch.label) - bestMatch.distance < MIN_MATCH_MARGIN;

                        if (isKnown && confidencePercent >= minConf && !ambiguous) {
                            const matchedMember = members.find(m =>
                                String(m.nim || '') === String(bestMatch.label) ||
                                String(m.nama || '') === String(bestMatch.label) ||
                                String(m.id || '') === String(bestMatch.label)
                            );
                            const memberName = matchedMember ? matchedMember.nama : bestMatch.label;

                            // Count only consecutive fresh frames that agree on the SAME person
                            if (livenessState.lastMatchLabel !== bestMatch.label) {
                                livenessState.lastMatchLabel = bestMatch.label;
                                livenessState.consecutiveRecognitionFrames = 0;
                            }
                            livenessState.consecutiveRecognitionFrames++;
                            const stable = livenessState.consecutiveRecognitionFrames >= livenessState.autoConfirmAfterFrames;

                            if (!livenessState.livenessConfirmed && stable) {
                                livenessState.livenessConfirmed = true;
                                console.log(`✅ Liveness auto-confirmed (${livenessState.consecutiveRecognitionFrames} frames)`);
                            }

                            if (!livenessState.livenessConfirmed || !stable) {
                                lastRecognitionLabel = `${memberName} (${confidencePercent}%) - Kedipkan mata!`;
                                lastRecognitionColor = '#f59e0b';
                            } else {
                                lastRecognitionLabel = `${memberName} (${confidencePercent}%)`;
                                lastRecognitionColor = '#22c55e';
                                handleRecognition(matchedMember ? (matchedMember.id || matchedMember[0]) : bestMatch.label, 'neutral');
                            }
                        } else if (ambiguous && confidencePercent >= minConf) {
                            livenessState.consecutiveRecognitionFrames = 0;
                            lastRecognitionLabel = 'Wajah mirip beberapa pegawai - dekatkan & hadap lurus';
                            lastRecognitionColor = '#f97316';
                        } else if (isKnown && confidencePercent < minConf) {
                            livenessState.consecutiveRecognitionFrames = 0;
                            lastRecognitionLabel = `Kemiripan terlalu rendah: ${confidencePercent}% (min: ${minConf}%)`;
                            lastRecognitionColor = '#f97316';
                        } else {
                            livenessState.consecutiveRecognitionFrames = 0;
                            lastRecognitionLabel = 'Wajah tidak dikenal';
                            lastRecognitionColor = '#ef4444';
                        }
                    } else if (!faceMatcher) {
                        if (labeledFaceDescriptors.length > 0) {
                            faceMatcher = buildFaceMatcher();
                            lastRecognitionLabel = 'Sistem siap...';
                        } else {
                            lastRecognitionLabel = 'Mempersiapkan sistem...';
                        }
                    } else if (!detection.descriptor) {
                        // Lightweight frame — show last known label
                        // (label from previous recognition frame remains visible)
                    }

                    // DRAWING
                    ctx.strokeStyle = lastRecognitionColor;
                    ctx.lineWidth = 3;
                    ctx.strokeRect(mirroredX, box.y, box.width, box.height);
                    ctx.font = 'bold 14px Inter, sans-serif';
                    const textWidth = ctx.measureText(lastRecognitionLabel).width;
                    ctx.fillStyle = lastRecognitionColor;
                    ctx.fillRect(mirroredX, box.y - 26, textWidth + 10, 26);
                    ctx.fillStyle = 'white';
                    ctx.fillText(lastRecognitionLabel, mirroredX + 5, box.y - 7);

                } else {
                    // NULL DETECTION: possible blink in progress
                    if (!livenessState.livenessConfirmed && livenessState.isBlinking) {
                        livenessState.nullFramesDuringBlink++;
                        if (livenessState.nullFramesDuringBlink >= 2) {
                            livenessState.isBlinking = false;
                            livenessState.blinkCount++;
                            livenessState.nullFramesDuringBlink = 0;
                            if (livenessState.blinkCount >= livenessState.minBlinksRequired) {
                                livenessState.livenessConfirmed = true;
                                console.log(`✅ Liveness confirmed (face lost = eye closed)`);
                            }
                        }
                    }
                    lastRecognitionLabel = 'Posisikan wajah...';
                    lastRecognitionColor = '#3b82f6';
                }

            } catch (e) {
                if (!e.message?.includes('disposed')) console.error('Detection error:', e);
            } finally {
                _detectionRunning = false;
            }
        }

        if (!isDetectionStopped && isCameraActive) {
            videoInterval = setTimeout(detectionLoop, detectionDelay);
        }
    }

    videoInterval = setTimeout(detectionLoop, 50);
    console.log('✅ Detection loop started');
}


function shouldAcceptDetection(match, faceData) {
    if (match.distance > getAdjustedRecognitionThreshold()) return false;
    if (assessFaceQuality(faceData) < getAdjustedQualityThreshold()) return false;
    return true;
}

/**
 * Calculate Eye Aspect Ratio (EAR) for blink detection.
 * Uses 6 landmark points from one eye.
 * EAR = (||p2-p6|| + ||p3-p5||) / (2 * ||p1-p4||)
 * When eye is open: EAR ~0.25-0.35. When closed: EAR < 0.21
 */
function calcEAR(eyePoints) {
    if (!eyePoints || eyePoints.length < 6) return 0.3; // default open
    const dist = (a, b) => Math.sqrt(Math.pow(a.x - b.x, 2) + Math.pow(a.y - b.y, 2));
    const vertical1 = dist(eyePoints[1], eyePoints[5]);
    const vertical2 = dist(eyePoints[2], eyePoints[4]);
    const horizontal = dist(eyePoints[0], eyePoints[3]);
    if (horizontal < 1) return 0.3;
    return (vertical1 + vertical2) / (2.0 * horizontal);
}

/**
 * Reset liveness state when starting a new scan session.
 */
function resetLiveness() {
    livenessState.blinkCount = 0;
    livenessState.earHistory = [];
    livenessState.baselineEar = null;
    livenessState.isBlinking = false;
    livenessState.consecutiveBlinkFrames = 0;
    livenessState.livenessConfirmed = false;
    livenessState.totalFrames = 0;
    livenessState.consecutiveRecognitionFrames = 0;
    livenessState.lastMatchLabel = null;
    livenessState.nullFramesDuringBlink = 0;
    descriptorWindow = [];
}

function assessFaceQuality(face) {
    if (!face || !face.detection) return 0;
    const box = face.detection.box;
    const area = box.width * box.height;
    let quality = 1.0;
    // Mobile devices might have smaller camera resolutions, reduce required area
    if (area < 8000) quality *= 0.5;
    const centerX = box.x + box.width / 2;
    const canvasCenterX = (canvas ? canvas.width : 640) / 2;
    const dist = Math.abs(centerX - canvasCenterX);
    // Be more lenient with distance from center
    if (dist > 200) quality *= 0.6;
    return quality;
}

function getTopExpression(expressions) {
    if (!expressions) return 'neutral';
    return Object.keys(expressions).reduce((a, b) => expressions[a] > expressions[b] ? a : b);
}

// ---- Attendance Submission ----

async function handleRecognition(nim, expression) {
    if (isProcessingRecognition || isDetectionPaused) return;
    
    // Pause detection to show confirmation
    isDetectionPaused = true;
    
    if (typeof speak === 'function') speak('Wajah dikenali. Mohon konfirmasi data Anda.');
    // GPS bisa butuh hingga ~30 detik; tampilkan progres agar tidak terlihat macet.
    statusMessage('Wajah dikenali. Mengambil lokasi Anda...', 'bg-blue-100 text-blue-700');

    try {
        // Ambil landmark wajah (ringan) DAN screenshot terkompresi (visual)
        const landmarks = window.lastDetectionForLandmark ? extractFaceLandmarks(window.lastDetectionForLandmark) : null;
        const screenshot = captureCompressedScreenshot();
        const pos = await getPosition();
        const publicIp = await getPublicIp();
        const wifiSSID = await getWifiSsid();
        
        let lokasi = 'Mencari lokasi...';
        let lat = null, lng = null;
        
        if (pos) {
            lat = pos.coords.latitude;
            lng = pos.coords.longitude;
            lokasi = `Lat: ${lat.toFixed(6)}, Lng: ${lng.toFixed(6)}`;
            
            const accuracy = pos.coords.accuracy;
            if (accuracy !== null && (accuracy < 1.0 || accuracy === 150)) {
                statusMessage('Akurasi GPS mencurigakan (' + accuracy + 'm) - terdeteksi upaya pemalsuan lokasi atau emulasi browser. Presensi diblokir!', 'bg-red-100 text-red-700');
                isDetectionPaused = false;
                return;
            }
            
            try {
                const streetName = await getStreetNameFromCoordinates(lat, lng);
                if (streetName) lokasi = streetName;
            } catch(e) {}
        }

        // VALIDATION: Reject if coordinates are 0 or placeholder name
        if (!lat || !lng || Math.abs(lat) < 0.0001) {
            // getPosition() already showed the specific reason when pos is null
            if (pos) statusMessage('Gagal mendeteksi lokasi yang valid. Silakan coba lagi.', 'bg-red-100 text-red-700');
            // Short pause so the message is readable and GPS isn't re-queried every frame
            setTimeout(() => { isDetectionPaused = false; }, 4000);
            return;
        }
        if (lokasi.includes('Mencari lokasi')) {
             statusMessage('Sedang mencari lokasi... Tunggu sebentar.', 'bg-blue-100 text-blue-700');
             isDetectionPaused = false;
             return;
        }
        
        const searchLabel = String(nim);
        const member = members.find(m => {
            const idMatch = String(m.id || m[0] || '') === searchLabel;
            const nimMatch = String(m.nim || m[3] || '') === searchLabel;
            const nameMatch = String(m.nama || m[4] || '') === searchLabel;
            return idMatch || nimMatch || nameMatch;
        });

        currentRecognitionData = {
            nim: member ? (member.nim || member[3] || member.id || member[0]) : nim,
            nama: member ? (member.nama || member[4]) : 'Unknown',
            mode: scanMode,
            ekspresi: expression,
            screenshot, // Foto terkompresi (~10-20KB)
            landmarks,  // JSON landmarks (~1-2KB)
            lat,
            lng,
            lokasi,
            gps_accuracy: pos ? pos.coords.accuracy : null, // Send GPS accuracy for server-side anti-spoofing
            public_ip: publicIp,
            wifi_ssid: wifiSSID
        };

        // NEW: Check for different clock-out location
        if (scanMode === 'pulang') {
            const clockin = await api('?ajax=get_clockin_location&nim=' + nim, {}, { suppressModal: true });
            if (clockin.ok && clockin.lat && clockin.lng) {
                const distance = calculateDistance(lat, lng, clockin.lat, clockin.lng);
                console.log('Distance from clock-in:', distance, 'meters');
                if (distance > 500) { // 500 meters threshold
                    showDiffLocationModal(currentRecognitionData);
                    return;
                }
            }
        }
        
        showConfirmationModal(currentRecognitionData);
    } catch (e) {
        console.error('Recognition handling error:', e);
        isDetectionPaused = false;
    }
}

function showConfirmationModal(data) {
    const modal = qs('#confirm-presensi-modal');
    if (!modal) return;
    
    qs('#confirm-nama').textContent = data.nama;
    qs('#confirm-nim').textContent = data.nim;
    qs('#confirm-lokasi').textContent = data.lokasi;
    
    // Tampilkan bukti visual di modal (Prioritas: Foto > Landmark)
    const screenshotSection = qs('#confirm-screenshot-section');
    if (screenshotSection) {
        const img = qs('#confirm-screenshot-img');
        let lmCanvas = screenshotSection.querySelector('canvas#confirm-landmark-canvas');
        
        if (data.screenshot) {
            // Tampilkan foto asli terkompresi
            if (lmCanvas) lmCanvas.classList.add('hidden');
            if (img) {
                img.src = data.screenshot;
                img.classList.remove('hidden');
            }
            screenshotSection.classList.remove('hidden');
        } else if (data.landmarks) {
            // Fallback ke landmark jika foto gagal
            if (img) img.classList.add('hidden');
            if (!lmCanvas) {
                lmCanvas = document.createElement('canvas');
                lmCanvas.id = 'confirm-landmark-canvas';
                lmCanvas.className = 'w-full h-48 rounded-xl border-2 border-indigo-100 shadow-sm bg-gray-900';
                screenshotSection.querySelector('.relative')?.appendChild(lmCanvas);
            }
            lmCanvas.classList.remove('hidden');
            renderLandmarkCanvas(lmCanvas, data.landmarks, { width: 300, height: 200 });
            screenshotSection.classList.remove('hidden');
        } else {
            screenshotSection.classList.add('hidden');
        }
    }
    
    modal.classList.remove('hidden');
    
    // Bind buttons
    qs('#btn-confirm-yes').onclick = async () => {
        modal.classList.add('hidden');
        await submitFinalAttendance(data);
    };
    
    qs('#btn-confirm-no').onclick = () => {
        modal.classList.add('hidden');
        resumeDetection();
    };
}

async function submitFinalAttendance(data) {
    isProcessingRecognition = true;
    statusMessage('Menyimpan data presensi...', 'bg-blue-100 text-blue-700');
    
    try {
        // Special Mode: Late Request (from Admin Help)
        const urlParams = new URLSearchParams(window.location.search);
        const mode = urlParams.get('mode');
        
        if (mode === 'late_req') {
            statusMessage('Wajah terverifikasi! Mengalihkan...', 'bg-green-100 text-green-700');
            
            // Simpan hasil verifikasi wajah di sessionStorage (landmark, bukan screenshot)
            sessionStorage.setItem('late_req_face_verified', JSON.stringify({
                landmarks: data.landmarks,
                screenshot: data.screenshot,
                lokasi: data.lokasi,
                timestamp: new Date().toISOString()
            }));
            
            // Redirect back to pegawai page where the modal will auto-open
            setTimeout(() => {
                window.location.href = '?page=pegawai';
            }, 1500);
            return;
        }

        const res = await api('?ajax=save_attendance', data, { suppressModal: true });
        
        if (res.ok) {
            statusMessage(`Berhasil: ${res.message}`, 'bg-green-100 text-green-700');
            isPresensiSuccess = true;
            if (typeof speak === 'function') speak('Presensi berhasil disimpan. Terima kasih.');
            
            // Show "Next Scan" button
            const nextScanContainer = qs('#next-scan-container');
            if (nextScanContainer) nextScanContainer.classList.remove('hidden');
            
            // Log entry
            updateLogAfterAttendance(data.nim, data.mode);
        } else {
            handleAttendanceError(res, data);
        }
    } catch (e) {
        console.error('Submit error:', e);
        statusMessage('Gagal menyimpan: ' + e.message, 'bg-red-100 text-red-700');
        isDetectionPaused = false;
    } finally {
        isProcessingRecognition = false;
    }
}

function resumeDetection() {
    resetLiveness(); // next person must not inherit the previous person's confirmed frames
    isDetectionPaused = false;
    isPresensiSuccess = false;
    currentRecognitionData = null;
    const nextScanContainer = qs('#next-scan-container');
    if (nextScanContainer) nextScanContainer.classList.add('hidden');
    statusMessage('Mencari wajah...', 'bg-blue-100 text-blue-700');
}

function handleAttendanceError(res, pendingData) {
    window.pendingAttendanceData = pendingData;
    
    if (res.need_reason) { // WFA
        showWFAModal(res.message);
    } else if (res.need_overtime_reason) {
        showOvertimeModal(res.message);
    } else if (res.need_early_leave_reason) {
        showEarlyLeaveModal(res.message);
    } else {
        statusMessage(res.message, 'bg-red-100 text-red-700');
        if (typeof speak === 'function') speak('Gagal. ' + res.message);
        isProcessingRecognition = false;
    }
}

/**
 * Ekstrak 68 titik landmark wajah dari hasil deteksi face-api.js.
 * Output: JSON string ~1.5KB (vs screenshot JPEG ~50-100KB = hemat ~40x)
 * @param {object} detection - Hasil faceapi.detectSingleFace().withFaceLandmarks()
 * @returns {string|null} JSON string array [{x, y}, ...] 68 titik, ternormalisasi 0-1
 */
function extractFaceLandmarks(detection) {
    if (!detection || !detection.landmarks) return null;
    try {
        const box = detection.detection.box;
        const positions = detection.landmarks.positions;
        // Normalisasi koordinat relatif terhadap bounding box (0-1)
        const normalized = positions.map(p => ({
            x: parseFloat(((p.x - box.x) / box.width).toFixed(4)),
            y: parseFloat(((p.y - box.y) / box.height).toFixed(4))
        }));
        return JSON.stringify(normalized);
    } catch (e) {
        console.warn('extractFaceLandmarks error:', e);
        return null;
    }
}

/**
 * Capture frame dari video dan kompres menjadi JPEG resolusi rendah.
 * @returns {string|null} DataURL image/jpeg
 */
function captureCompressedScreenshot() {
    if (!video || video.readyState < 2) return null;
    try {
        const canvas = document.createElement('canvas');
        
        // Maintain original video aspect ratio
        const videoWidth = video.videoWidth || video.clientWidth || 640;
        const videoHeight = video.videoHeight || video.clientHeight || 480;
        const aspectRatio = videoWidth / videoHeight;
        
        // Target width 320, calculate height to maintain ratio
        canvas.width = 320;
        canvas.height = 320 / aspectRatio;
        
        const ctx = canvas.getContext('2d');
        
        // Draw video frame ke canvas
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        
        // Kompresi kualitas 0.6 (60%) for better balance of size and clarity
        return canvas.toDataURL('image/jpeg', 0.6);
    } catch (e) {
        console.warn('Capture error:', e);
        return null;
    }
}

/**
 * Cek apakah sebuah tanggal masih dalam kurun waktu 10 hari kerja terakhir.
 * @param {string} dateString - Format YYYY-MM-DD atau ISO string
 * @returns {boolean}
 */
function isWithin10WorkingDays(dateString) {
    if (!dateString) return false;
    const recordDate = new Date(dateString);
    recordDate.setHours(0, 0, 0, 0);
    
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    // Jika tanggal di masa depan (tidak mungkin tapi jaga-jaga), anggap valid
    if (recordDate > today) return true;
    
    let workingDaysCount = 0;
    let tempDate = new Date(recordDate);
    
    // Hitung hari kerja dari recordDate sampai hari ini
    while (tempDate <= today) {
        const day = tempDate.getDay();
        // 0 = Sunday, 6 = Saturday. Skip weekends.
        if (day !== 0 && day !== 6) {
            workingDaysCount++;
        }
        tempDate.setDate(tempDate.getDate() + 1);
    }
    
    // "10 hari kerja kebelakang" berarti selisihnya max 10 (termasuk hari ini)
    return workingDaysCount <= 11; // 11 agar mencakup "10 hari kebelakang" + hari ini
}

function showExpiredModal() {
    if (typeof showModalNotif === 'function') {
        showModalNotif('Bukti Kadaluarsa', 'Maaf, foto bukti presensi ini sudah dihapus dari sistem karena sudah melewati batas penyimpanan 10 hari kerja.', 'info');
    } else {
        alert('Foto bukti presensi sudah expired (melebihi 10 hari kerja).');
    }
}

/**
 * Render visualisasi 68 titik landmark wajah ke elemen canvas.
 * Digunakan oleh admin sebagai "bukti presensi" pengganti foto.
 * @param {HTMLCanvasElement} canvasEl - Element canvas target
 * @param {string|Array} landmarkData - JSON string atau array [{x,y},...]
 * @param {object} opts - Opsi tampilan {width, height, dotColor, lineColor, bgColor}
 */
function renderLandmarkCanvas(canvasEl, landmarkData, opts = {}) {
    if (!canvasEl) return;
    const {
        width    = 160,
        height   = 120,
        dotColor = '#60a5fa',  // biru
        lineColor = '#1e40af', // biru tua
        bgColor  = '#0f172a'  // hitam gelap
    } = opts;

    canvasEl.width  = width;
    canvasEl.height = height;
    const ctx = canvasEl.getContext('2d');
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    let pts = null;
    try {
        pts = typeof landmarkData === 'string' ? JSON.parse(landmarkData) : landmarkData;
    } catch (e) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Data landmark tidak valid', width / 2, height / 2);
        return;
    }

    if (!Array.isArray(pts) || pts.length === 0) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Tidak ada data landmark', width / 2, height / 2);
        return;
    }

    // Segment landmark wajah (berdasarkan indeks face-api.js 68-point model)
    const segments = {
        jaw:       { range: [0,  16],  color: '#64748b' },  // abu-abu
        leftBrow:  { range: [17, 21],  color: '#fbbf24' },  // kuning
        rightBrow: { range: [22, 26],  color: '#fbbf24' },
        nose:      { range: [27, 35],  color: '#f97316' },  // oranye
        leftEye:   { range: [36, 41],  color: '#60a5fa' },  // biru
        rightEye:  { range: [42, 47],  color: '#60a5fa' },
        mouth:     { range: [48, 67],  color: '#f472b6' },  // pink
    };

    // Padding agar tidak terlalu mepet tepi
    const pad = 8;
    const scaleX = width  - pad * 2;
    const scaleY = height - pad * 2;

    function toCanvas(p) {
        return { x: pad + p.x * scaleX, y: pad + p.y * scaleY };
    }

    // Gambar garis per segmen
    for (const seg of Object.values(segments)) {
        const [start, end] = seg.range;
        ctx.strokeStyle = seg.color + '66'; // semi-transparan
        ctx.lineWidth = 1;
        ctx.beginPath();
        const first = toCanvas(pts[start]);
        ctx.moveTo(first.x, first.y);
        for (let i = start + 1; i <= end && i < pts.length; i++) {
            const p = toCanvas(pts[i]);
            ctx.lineTo(p.x, p.y);
        }
        // Tutup loop untuk mata dan mulut
        if (seg === segments.leftEye || seg === segments.rightEye || seg === segments.mouth) {
            ctx.closePath();
        }
        ctx.stroke();
    }

    // Gambar titik untuk semua landmark
    pts.forEach((pt, i) => {
        const p = toCanvas(pt);
        ctx.beginPath();
        ctx.arc(p.x, p.y, i < 17 ? 1.5 : 2, 0, Math.PI * 2);
        // Warna berbeda per area
        if (i <= 16)      ctx.fillStyle = '#64748b';
        else if (i <= 26) ctx.fillStyle = '#fbbf24';
        else if (i <= 35) ctx.fillStyle = '#f97316';
        else if (i <= 47) ctx.fillStyle = '#60a5fa';
        else              ctx.fillStyle = '#f472b6';
        ctx.fill();
    });

    // Label di pojok
    ctx.fillStyle = '#94a3b8';
    ctx.font = '9px monospace';
    ctx.textAlign = 'left';
    ctx.fillText('68-pt landmark', 3, height - 3);
}

function getPosition() {
    if (!navigator.geolocation) {
        statusMessage('Browser tidak mendukung lokasi. Gunakan Chrome/Safari versi terbaru.', 'bg-red-100 text-red-700');
        return Promise.resolve(null);
    }
    const request = (options) => new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, options));

    // High accuracy first; laptops (no GPS chip) and phones indoors often time out
    // or report POSITION_UNAVAILABLE, so retry once with network-based location.
    return request({ enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 })
        .catch((err) => {
            if (err.code === 1) throw err; // PERMISSION_DENIED: retrying won't help
            console.warn('High-accuracy location failed, retrying with network location:', err);
            return request({ enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 });
        })
        .then((pos) => {
            const accuracy = pos.coords.accuracy;
            // Reject extremely low accuracy (> 2000m)
            if (accuracy > 2000) {
                console.warn(`Location discarded due to terrible accuracy: ${accuracy}m`);
                statusMessage(`Akurasi lokasi buruk (${Math.round(accuracy)} m). Aktifkan GPS/Wi-Fi atau pindah ke area terbuka.`, 'bg-yellow-100 text-yellow-700');
                return null;
            }
            // Warn about fake GPS (suspiciously perfect accuracy)
            if (accuracy < 1) {
                console.warn(`WARNING: Suspiciously perfect accuracy (${accuracy}m) - possible fake GPS`);
                statusMessage('GPS accuracy mencurigakan. Pastikan tidak menggunakan Fake GPS.', 'bg-red-100 text-red-700');
                // Still send to server for validation (server will reject it)
            }
            console.log(`GPS Accuracy: ${accuracy}m`);
            return pos;
        })
        .catch((err) => {
            console.warn('Geolocation error:', err);
            const reasons = {
                1: 'Izin lokasi ditolak. Izinkan lokasi untuk situs ini di pengaturan browser.',
                2: 'Lokasi tidak tersedia. Aktifkan layanan lokasi di perangkat (Windows: Settings > Privacy > Location; Android: GPS).',
                3: 'Waktu mencari lokasi habis. Aktifkan GPS/Wi-Fi lalu coba lagi.'
            };
            statusMessage(reasons[err.code] || 'Gagal mendapatkan lokasi.', 'bg-red-100 text-red-700');
            return null;
        });
}

function calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // metres
    const φ1 = lat1 * Math.PI/180;
    const φ2 = lat2 * Math.PI/180;
    const Δφ = (lat2-lat1) * Math.PI/180;
    const Δλ = (lon2-lon1) * Math.PI/180;

    const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ/2) * Math.sin(Δλ/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

    return R * c; // in metres
}

function showDiffLocationModal(data) {
    const modal = qs('#diff-location-modal');
    if (!modal) return showConfirmationModal(data);
    
    modal.classList.remove('hidden');
    
    qs('#diff-location-submit').onclick = () => {
        const reason = qs('#diff-location-reason-input').value.trim();
        if (!reason) {
            statusMessage('Harap isi alasan lokasi berbeda', 'bg-red-100 text-red-700');
            return;
        }
        data.diff_location_reason = reason;
        modal.classList.add('hidden');
        showConfirmationModal(data);
    };
    
    qs('#diff-location-cancel').onclick = () => {
        modal.classList.add('hidden');
        resumeDetection();
    };
}

// ---- Additional Helpers (from footer) ----

async function getStreetNameFromCoordinates(lat, lng) {
    try {
        const result = await api('?ajax=reverse_geocode', { action: 'reverse_geocode', lat: lat, lng: lng }, { suppressModal: true });
        if (result.ok && result.data && result.data.address) {
            // Simplified for brevity, assume result logic is similar to footer
             return result.data.display_name || `Lat: ${lat}, Lng: ${lng}`;
        }
    } catch (e) {}
    return null;
}

// ---- Modals ----

function showEarlyLeaveModal(message) {
    const modal = qs('#early-leave-modal');
    if (!modal) {
        // Fallback for other pages if needed
        const reason = prompt('Masukkan alasan pulang awal:\n' + message);
        if (reason) submitAttendanceWithReason({ ...window.pendingAttendanceData, early_leave_reason: reason });
        else isProcessingRecognition = false;
        return;
    }
    
    const msgEl = modal.querySelector('p');
    if (msgEl) msgEl.textContent = message || 'Anda melakukan presensi pulang sebelum waktunya. Harap isi alasan.';
    
    const inputEl = qs('#early-leave-input');
    if (inputEl) inputEl.value = '';
    
    modal.classList.remove('hidden');
    
    const submitBtn = qs('#early-leave-submit');
    const cancelBtn = qs('#early-leave-cancel');
    
    if (submitBtn) {
        submitBtn.onclick = () => {
            const reason = qs('#early-leave-input')?.value?.trim();
            if (!reason) {
                showNotif('Alasan pulang awal wajib diisi!', false);
                return;
            }
            modal.classList.add('hidden');
            submitAttendanceWithReason({ ...window.pendingAttendanceData, early_leave_reason: reason });
        };
    }
    if (cancelBtn) {
        cancelBtn.onclick = () => {
            modal.classList.add('hidden');
            isProcessingRecognition = false;
            resumeDetection();
        };
    }
}

function showWFAModal(message) {
    // FIX: Use the proper WFA reason modal instead of browser prompt()
    // Browser prompt() doesn't work on many mobile browsers and is bad UX
    const modal = qs('#wfa-reason-modal');
    if (!modal) {
        // Fallback if modal doesn't exist
        const reason = prompt('Masukkan alasan WFA:\n' + message);
        if (reason) submitAttendanceWithReason({ ...window.pendingAttendanceData, alasan_wfa: reason });
        else isProcessingRecognition = false;
        return;
    }
    
    // Show contextual message
    const msgEl = modal.querySelector('p');
    if (msgEl) msgEl.textContent = message || 'Anda berada di luar area WFO. Silakan isi alasan bekerja di luar kantor.';
    
    // Clear input
    const inputEl = qs('#wfa-reason-input');
    if (inputEl) inputEl.value = '';
    
    modal.classList.remove('hidden');
    
    const submitBtn = qs('#wfa-reason-submit');
    const cancelBtn = qs('#wfa-reason-cancel');
    
    // Remove old listeners to avoid stacking
    const newSubmit = submitBtn ? submitBtn.cloneNode(true) : null;
    const newCancel = cancelBtn ? cancelBtn.cloneNode(true) : null;
    if (submitBtn && newSubmit) submitBtn.parentNode.replaceChild(newSubmit, submitBtn);
    if (cancelBtn && newCancel) cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
    
    if (newSubmit) {
        newSubmit.addEventListener('click', () => {
            const reason = qs('#wfa-reason-input')?.value?.trim();
            if (!reason) {
                showNotif('Alasan WFA wajib diisi!', false);
                return;
            }
            modal.classList.add('hidden');
            submitAttendanceWithReason({ ...window.pendingAttendanceData, alasan_wfa: reason });
        });
    }
    if (newCancel) {
        newCancel.addEventListener('click', () => {
            modal.classList.add('hidden');
            isProcessingRecognition = false;
            resumeDetection();
        });
    }
}

function showOvertimeModal(message) {
    const modal = qs('#overtime-modal');
    if (!modal) {
        const reason = prompt('Masukkan alasan overtime:\n' + message);
        if (reason) submitAttendanceWithReason({ ...window.pendingAttendanceData, overtime_reason: reason });
        else isProcessingRecognition = false;
        return;
    }
    
    const msgEl = modal.querySelector('p');
    if (msgEl) msgEl.textContent = message || 'Presensi di hari libur dianggap overtime. Harap isi alasan.';
    
    modal.classList.remove('hidden');
    
    const submitBtn = qs('#overtime-submit');
    const cancelBtn = qs('#overtime-cancel');
    
    if (submitBtn) {
        submitBtn.onclick = () => {
            const reason = qs('#overtime-reason-input')?.value?.trim();
            const location = qs('#overtime-location-input')?.value?.trim();
            if (!reason) {
                showNotif('Alasan overtime wajib diisi!', false);
                return;
            }
            modal.classList.add('hidden');
            submitAttendanceWithReason({ ...window.pendingAttendanceData, overtime_reason: reason, overtime_location: location });
        };
    }
    if (cancelBtn) {
        cancelBtn.onclick = () => {
            modal.classList.add('hidden');
            isProcessingRecognition = false;
            resumeDetection();
        };
    }
}

function submitAttendanceWithReason(data) {
    isProcessingRecognition = true;
    statusMessage('Menyimpan presensi...', 'bg-blue-100 text-blue-700');

    const payload = {
        nim: data.nim || window.pendingAttendanceData.nim,
        mode: data.mode || window.pendingAttendanceData.mode || scanMode || 'masuk',
        ekspresi: data.ekspresi || window.pendingAttendanceData.ekspresi,
        screenshot: data.screenshot || window.pendingAttendanceData.screenshot,
        landmarks: JSON.stringify(data.landmarks || window.pendingAttendanceData.landmarks),
        lokasi: data.lokasi || window.pendingAttendanceData.lokasi,
        lat: data.lat || window.pendingAttendanceData.lat,
        lng: data.lng || window.pendingAttendanceData.lng,
        gps_accuracy: data.gps_accuracy || window.pendingAttendanceData?.gps_accuracy || null,
        public_ip: data.public_ip || (window.pendingAttendanceData ? window.pendingAttendanceData.public_ip : null) || null,
        wifi_ssid: data.wifi_ssid || (window.pendingAttendanceData ? window.pendingAttendanceData.wifi_ssid : null) || null,
        wfa_reason: data.alasan_wfa || window.pendingAttendanceData.alasan_wfa,
        early_leave_reason: data.early_leave_reason || window.pendingAttendanceData.early_leave_reason,
        overtime_reason: data.overtime_reason || window.pendingAttendanceData.overtime_reason,
        overtime_location: data.overtime_location || window.pendingAttendanceData.overtime_location,
        diff_location_reason: data.diff_location_reason || window.pendingAttendanceData.diff_location_reason
    };

    api('?ajax=save_attendance', payload, { suppressModal: true }).then(res => {
        if (res.ok) {
            const mode = payload.mode;
            const nim  = payload.nim;

            // 1. Show success message
            statusMessage(res.message || `Presensi ${mode} berhasil disimpan!`, 'bg-green-100 text-green-700');

            // 2. Mark as success & unpause detection flags
            isPresensiSuccess  = true;
            isDetectionPaused  = false;

            // 3. Play voice
            if (typeof speak === 'function') {
                speak('Presensi berhasil disimpan. Terima kasih.');
            }

            // 4. Show "Scan Berikutnya" button (kiosk mode — multiple employees on one device)
            const nextScanContainer = document.getElementById('next-scan-container');
            if (nextScanContainer) nextScanContainer.classList.remove('hidden');

            // 5. Refresh the attendance log immediately (no page reload needed)
            if (typeof updateLogAfterAttendance === 'function') {
                updateLogAfterAttendance(nim, mode);
            }

            // Clear pending data
            window.pendingAttendanceData = null;
        } else {
            statusMessage(res.message || 'Gagal menyimpan presensi. Silakan coba lagi.', 'bg-red-100 text-red-700');
            if (typeof speak === 'function') speak('Gagal. ' + (res.message || 'Silakan coba lagi.'));
            resumeDetection(); // Allow retry
        }
    }).catch(e => {
        console.error('submitAttendanceWithReason error:', e);
        statusMessage('Terjadi kesalahan saat menyimpan presensi.', 'bg-red-100 text-red-700');
        resumeDetection();
    }).finally(() => {
        isProcessingRecognition = false;
    });
}


// ---- Log Management (from footer for presensi.php) ----

async function loadLogMasuk() {
    try {
        const result = await api('?ajax=get_today_attendance', { type: 'masuk' }, { suppressModal: true, cache: false });
        if (result.ok) {
            console.log('Result from get_today_attendance (masuk):', result);
            logMasukData = result.data || [];
            renderLogMasuk();
        }
    } catch (error) { console.error('Error loading log masuk:', error); }
}

async function loadLogPulang() {
    try {
        const result = await api('?ajax=get_today_attendance', { type: 'pulang' }, { suppressModal: true, cache: false });
        if (result.ok) {
            console.log('Result from get_today_attendance (pulang):', result);
            logPulangData = result.data || [];
            renderLogPulang();
        }
    } catch (error) { console.error('Error loading log pulang:', error); }
}

function renderLogMasuk() {
    const body = qs('#log-masuk-body');
    if (!body) return;
    body.innerHTML = '';
    if (logMasukData.length === 0) {
        body.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-gray-500">Belum ada presensi masuk hari ini</td></tr>';
        return;
    }
    logMasukData.forEach((item, index) => {
        const tr = document.createElement('tr');
        tr.className = 'border-b hover:bg-gray-50';
        const jamMasuk = item.jam_masuk ? item.jam_masuk.substring(0, 5) : '-';
        const isExpired = !isWithin10WorkingDays(item.jam_masuk_iso);
        
        // Robust photo detection: prioritize foto_masuk if not truncated, fallback to screenshot_masuk
        const photoData = (item.foto_masuk && (item.foto_masuk.startsWith('data:image/') ? item.foto_masuk.length > 500 : true) ? item.foto_masuk : item.screenshot_masuk);
        
        let buktiHtml = '<span class="text-gray-400 text-xs">-</span>';
        
        if (isExpired && (photoData || item.landmark_masuk || item.ekspresi_masuk)) {
            const label = item.ekspresi_masuk_label || item.ekspresi_masuk || 'EXP';
            buktiHtml = `<button onclick="showExpiredModal()" class="px-2 py-1 bg-gray-100 text-gray-500 rounded-lg text-[10px] font-bold uppercase hover:bg-gray-200 transition-colors mx-auto block shadow-sm border border-gray-200" title="Foto sudah expired">${label}</button>`;
        } else if (photoData) {
            let imgSrc = photoData;
            if (/^https?:/.test(imgSrc)) {
                // URL CDN (signed) dipakai apa adanya
            } else if (!imgSrc.startsWith('data:image/') && !imgSrc.startsWith('storage/') && !imgSrc.startsWith('attendance/')) {
                imgSrc = '/storage/attendance/' + photoData;
            } else if (imgSrc.startsWith('attendance/')) {
                imgSrc = '/storage/' + photoData;
            }
            
            buktiHtml = `<div class="flex justify-center">
                <img src="${imgSrc}" 
                     class="w-12 h-10 object-cover rounded-lg border border-gray-200 shadow-sm cursor-pointer hover:scale-110 transition-transform"
                     onclick="if(window.showImageModal) window.showImageModal('${imgSrc}', 'Bukti Masuk - ${item.nama}'); else if(window.showScreenshotModal) window.showScreenshotModal('${imgSrc}', 'Bukti Masuk')"
                     onerror="this.onerror=null; this.src='https://ui-avatars.com/api/?name=Err&background=fee2e2&color=ef4444';">
            </div>`;
        } else if (item.landmark_masuk) {
            const canvasId = `lm-masuk-${index}`;
            buktiHtml = `<canvas id="${canvasId}" class="rounded border border-gray-200 cursor-pointer hover:border-blue-400 transition-colors mx-auto block" width="80" height="60" title="Klik untuk lihat detail landmark" onclick="showLandmarkModal(this, 'Bukti Masuk: ${item.nama || ''}')"></canvas>`;
        } else if (item.ekspresi_masuk) {
            const label = item.ekspresi_masuk_label || item.ekspresi_masuk;
            const cls = item.ekspresi_masuk_class || 'bg-gray-100 text-gray-600';
            buktiHtml = `<span class="px-2 py-1 rounded-full text-[10px] font-bold ${cls} uppercase tracking-wider mx-auto block w-fit shadow-sm">${label}</span>`;
        }
        
        tr.innerHTML = `<td class="py-2 px-4 text-center">${index + 1}</td><td class="py-2 px-4">${item.nama || '-'}</td><td class="py-2 px-4 text-center">${jamMasuk}</td><td class="py-2 px-4 text-sm">${item.lokasi_masuk || '-'}</td><td class="py-2 px-4 text-center">${buktiHtml}</td>`;
        body.appendChild(tr);
        
        if (!photoData && item.landmark_masuk) {
            const canvas = document.getElementById(`lm-masuk-${index}`);
            if (canvas) {
                canvas._landmarkData = item.landmark_masuk;
                renderLandmarkCanvas(canvas, item.landmark_masuk, { width: 80, height: 60 });
            }
        }
    });
}

function renderLogPulang() {
    const body = qs('#log-pulang-body');
    if (!body) return;
    body.innerHTML = '';
    if (logPulangData.length === 0) {
        body.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-gray-500">Belum ada presensi pulang hari ini</td></tr>';
        return;
    }
    logPulangData.forEach((item, index) => {
        const tr = document.createElement('tr');
        tr.className = 'border-b hover:bg-gray-50';
        const jamPulang = item.jam_pulang ? item.jam_pulang.substring(0, 5) : '-';
        const isExpired = !isWithin10WorkingDays(item.jam_pulang_iso);
        
        // Robust photo detection: prioritize foto_pulang if not truncated, fallback to screenshot_pulang
        const photoData = (item.foto_pulang && (item.foto_pulang.startsWith('data:image/') ? item.foto_pulang.length > 500 : true) ? item.foto_pulang : item.screenshot_pulang);
        
        let buktiHtml = '<span class="text-gray-400 text-xs">-</span>';
        
        if (isExpired && (photoData || item.landmark_pulang || item.ekspresi_pulang)) {
            const label = item.ekspresi_pulang_label || item.ekspresi_pulang || 'EXP';
            buktiHtml = `<button onclick="showExpiredModal()" class="px-2 py-1 bg-gray-100 text-gray-500 rounded-lg text-[10px] font-bold uppercase hover:bg-gray-200 transition-colors mx-auto block shadow-sm border border-gray-200" title="Foto sudah expired">${label}</button>`;
        } else if (photoData) {
            let imgSrc = photoData;
            if (/^https?:/.test(imgSrc)) {
                // URL CDN (signed) dipakai apa adanya
            } else if (!imgSrc.startsWith('data:image/') && !imgSrc.startsWith('storage/') && !imgSrc.startsWith('attendance/')) {
                imgSrc = '/storage/attendance/' + photoData;
            } else if (imgSrc.startsWith('attendance/')) {
                imgSrc = '/storage/' + photoData;
            }
            
            buktiHtml = `<div class="flex justify-center">
                <img src="${imgSrc}" 
                     class="w-12 h-10 object-cover rounded-lg border border-gray-200 shadow-sm cursor-pointer hover:scale-110 transition-transform"
                     onclick="if(window.showImageModal) window.showImageModal('${imgSrc}', 'Bukti Pulang - ${item.nama}'); else if(window.showScreenshotModal) window.showScreenshotModal('${imgSrc}', 'Bukti Pulang')"
                     onerror="this.onerror=null; this.src='https://ui-avatars.com/api/?name=Err&background=fee2e2&color=ef4444';">
            </div>`;
        } else if (item.landmark_pulang) {
            const canvasId = `lm-pulang-${index}`;
            buktiHtml = `<canvas id="${canvasId}" class="rounded border border-gray-200 cursor-pointer hover:border-green-400 transition-colors mx-auto block" width="80" height="60" title="Klik untuk lihat detail landmark" onclick="showLandmarkModal(this, 'Bukti Pulang: ${item.nama || ''}')"></canvas>`;
        } else if (item.ekspresi_pulang) {
            const label = item.ekspresi_pulang_label || item.ekspresi_pulang;
            const cls = item.ekspresi_pulang_class || 'bg-gray-100 text-gray-600';
            buktiHtml = `<span class="px-2 py-1 rounded-full text-[10px] font-bold ${cls} uppercase tracking-wider mx-auto block w-fit shadow-sm">${label}</span>`;
        }
        
        tr.innerHTML = `<td class="py-2 px-4 text-center">${index + 1}</td><td class="py-2 px-4">${item.nama || '-'}</td><td class="py-2 px-4 text-center">${jamPulang}</td><td class="py-2 px-4 text-sm">${item.lokasi_pulang || '-'}</td><td class="py-2 px-4 text-center">${buktiHtml}</td>`;
        body.appendChild(tr);
        
        if (!photoData && item.landmark_pulang) {
            const canvas = document.getElementById(`lm-pulang-${index}`);
            if (canvas) {
                canvas._landmarkData = item.landmark_pulang;
                renderLandmarkCanvas(canvas, item.landmark_pulang, { width: 80, height: 60 });
            }
        }
    });
}

function updateLogAfterAttendance(nim, mode) {
    // Clear API Cache to force fresh logs
    if (typeof apiCache !== 'undefined' && apiCache.clear) {
        apiCache.clear();
    }
    
    if (mode === 'masuk') loadLogMasuk();
    else loadLogPulang();
}

function checkAndResetLogDaily() {
    const today = new Date().toDateString();
    const lastReset = localStorage.getItem('lastLogReset');
    if (lastReset !== today) {
        logMasukData = [];
        logPulangData = [];
        localStorage.setItem('lastLogReset', today);
    }
}

function resetRecognitionSystem() {
    detectionHistory = []; // Ensure globals exist
    recognitionCompleted = false;
    isProcessingRecognition = false;
    lastSuccessfulDetection = null;
}

function stopDetection() {
    isDetectionStopped = true;
    if(videoInterval) { clearInterval(videoInterval); videoInterval = null; }
    resetRecognitionSystem();
}

/**
 * Modal untuk melihat detail landmark wajah (bukti presensi) dalam ukuran besar.
 * Dipanggil saat admin klik canvas kecil di tabel presensi.
 * @param {HTMLCanvasElement} sourceCanvas - Canvas kecil yang diklik
 * @param {string} title - Judul modal
 */
function showLandmarkModal(sourceCanvas, title) {
    const landmarkData = sourceCanvas._landmarkData;
    if (!landmarkData) return;

    // Buat modal jika belum ada
    let modal = document.getElementById('landmark-detail-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'landmark-detail-modal';
        modal.className = 'fixed inset-0 bg-black/80 backdrop-blur-sm z-[9999] flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-white rounded-2xl p-6 max-w-md w-full shadow-2xl">
                <div class="flex justify-between items-center mb-4">
                    <h3 id="lm-modal-title" class="text-lg font-bold text-gray-800"></h3>
                    <button onclick="document.getElementById('landmark-detail-modal').classList.add('hidden')" class="text-gray-400 hover:text-gray-700 text-2xl leading-none">&times;</button>
                </div>
                <div class="bg-gray-900 rounded-xl overflow-hidden mb-4">
                    <canvas id="lm-modal-canvas" class="w-full" style="display:block"></canvas>
                </div>
                <div class="text-xs text-gray-500 space-y-1">
                    <p>&#9679; <span style="color:#64748b">Abu-abu</span>: Garis rahang (17 titik)</p>
                    <p>&#9679; <span style="color:#fbbf24">Kuning</span>: Alis kiri &amp; kanan (10 titik)</p>
                    <p>&#9679; <span style="color:#f97316">Oranye</span>: Hidung (9 titik)</p>
                    <p>&#9679; <span style="color:#60a5fa">Biru</span>: Mata kiri &amp; kanan (12 titik)</p>
                    <p>&#9679; <span style="color:#f472b6">Pink</span>: Mulut &amp; bibir (20 titik)</p>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
        // Klik luar untuk tutup
        modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.classList.add('hidden');
        });
    }

    document.getElementById('lm-modal-title').textContent = title || 'Bukti Presensi (68-pt Landmark)';
    const bigCanvas = document.getElementById('lm-modal-canvas');
    renderLandmarkCanvas(bigCanvas, landmarkData, { width: 400, height: 300 });
    modal.classList.remove('hidden');
}

// Ensure detectionHistory is declared
let detectionHistory = [];
let lastSuccessfulDetection = null;

// ---- Initialization ----

document.addEventListener('DOMContentLoaded', () => {
    // Re-bind variables
    video = document.getElementById('video');
    canvas = document.getElementById('overlay') || document.getElementById('canvas');
    loadingOverlay = document.getElementById('loading-overlay');
    presensiStatus = document.getElementById('presensi-status');
    scanButtonsContainer = document.getElementById('scan-buttons');
    videoContainer = document.getElementById('video-container');
    btnBackScan = document.getElementById('btn-back-scan');
    btnScanMasuk = document.getElementById('btn-scan-masuk');
    btnScanPulang = document.getElementById('btn-scan-pulang');
    
    // Auto hook buttons
    if (btnScanMasuk) btnScanMasuk.addEventListener('click', () => startScan('masuk'));
    if (btnScanPulang) btnScanPulang.addEventListener('click', () => startScan('pulang'));
    if (btnBackScan) btnBackScan.addEventListener('click', resetPresensiPage);
    
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('page') === 'presensi-masuk') {
        // Special case: late_req mode from admin help
        if (urlParams.get('mode') === 'late_req') {
            setTimeout(() => {
                startScan('masuk');
                statusMessage('Mode Request Terlambat: Silakan verifikasi wajah Anda', 'bg-indigo-100 text-indigo-700');
            }, 500);
        } else {
            setTimeout(() => startScan('masuk'), 500);
        }
    }
    if (urlParams.get('page') === 'presensi-pulang') {
        setTimeout(() => startScan('pulang'), 500);
    }
});

async function loadLabeledFaceDescriptorsBackground(membersToProcess) {
    console.log('🧬 Background loading face descriptors started...');
    try {
        labeledFaceDescriptors = [];
        const perfLevel = detectDevicePerformance();
        const batchSize = perfLevel === 'low' ? 3 : 10;
        
        for (let i = 0; i < membersToProcess.length; i += batchSize) {
            const batch = membersToProcess.slice(i, i + batchSize);
            const promises = batch.map(async m => {
                try {
                    const label = String(m.nim || m[3] || m.nama || m[4] || m.id || m[0]);
                    const embedding = m.face_embedding || m[8];
                    const foto = m.foto_base64 || m[7];

                    // Priority: Use pre-computed 128-dim embedding if available (Instant)
                    if (embedding) {
                        try {
                            const parsed = JSON.parse(embedding);
                            if (Array.isArray(parsed) && parsed.length === 128) {
                                const desc = new Float32Array(parsed);
                                return new faceapi.LabeledFaceDescriptors(label, [desc]);
                            }
                        } catch (e) {}
                    }
                    
                    // Fallback: Compute from photo (Slow)
                    if (!foto) return null;
                    const img = await faceapi.fetchImage(foto);
                    const det = await faceapi.detectSingleFace(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 }))
                        .withFaceLandmarks().withFaceDescriptor();
                    
                    if (det) return new faceapi.LabeledFaceDescriptors(label, [det.descriptor]);
                } catch (e) { console.warn('Background load fail', e); }
                return null;
            });
            const results = await Promise.all(promises);
            labeledFaceDescriptors.push(...results.filter(r => r !== null));
            
            // Re-build matcher incrementally
            if (labeledFaceDescriptors.length > 0) {
                faceMatcher = buildFaceMatcher();
            }
            
            await new Promise(r => setTimeout(r, 100)); // Minimal delay to keep UI smooth
        }
        console.log('✅ Background descriptor loading complete.');
    } catch (e) {
        console.error('Background descriptor loading failed', e);
    }
}
