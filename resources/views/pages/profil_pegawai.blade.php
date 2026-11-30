<?php
$profilStmt = $pdo->prepare('SELECT nim, nama, prodi, email, startup, foto_base64, face_embedding_128 FROM users WHERE id = :id');
$profilStmt->execute([':id' => (int) $_SESSION['user']['id']]);
$profil = $profilStmt->fetch(PDO::FETCH_ASSOC) ?: [];
$esc = fn ($v) => htmlspecialchars((string) ($v ?? ''), ENT_QUOTES, 'UTF-8');
?>
<div id="page-profil" class="hidden animate-fade-in-up">
    <div class="bg-white p-6 md:p-8 rounded-3xl shadow-sm border border-gray-100">
        <h2 class="text-2xl font-bold text-gray-800 tracking-tight mb-6">Edit Profil</h2>

        <form id="profil-form" class="grid gap-8 lg:grid-cols-2">
            <div class="space-y-4">
                <label class="block">
                    <span class="text-sm font-semibold text-gray-700">NIM</span>
                    <input type="text" value="<?php echo $esc($profil['nim'] ?? ''); ?>" readonly class="mt-1 w-full rounded-xl border-gray-200 bg-gray-100 p-2.5 text-gray-500">
                </label>
                <label class="block">
                    <span class="text-sm font-semibold text-gray-700">Nama</span>
                    <input id="profil-nama" type="text" required maxlength="100" value="<?php echo $esc($profil['nama'] ?? ''); ?>" class="mt-1 w-full rounded-xl border border-gray-200 p-2.5">
                </label>
                <label class="block">
                    <span class="text-sm font-semibold text-gray-700">Email</span>
                    <input id="profil-email" type="email" required maxlength="150" value="<?php echo $esc($profil['email'] ?? ''); ?>" class="mt-1 w-full rounded-xl border border-gray-200 p-2.5">
                </label>
                <label class="block">
                    <span class="text-sm font-semibold text-gray-700">Prodi</span>
                    <input id="profil-prodi" type="text" required maxlength="100" value="<?php echo $esc($profil['prodi'] ?? ''); ?>" class="mt-1 w-full rounded-xl border border-gray-200 p-2.5">
                </label>
                <label class="block">
                    <span class="text-sm font-semibold text-gray-700">Startup</span>
                    <input type="text" value="<?php echo $esc($profil['startup'] ?? '-'); ?>" readonly class="mt-1 w-full rounded-xl border-gray-200 bg-gray-100 p-2.5 text-gray-500">
                    <span class="text-xs text-gray-400">NIM dan startup hanya dapat diubah admin.</span>
                </label>
            </div>

            <div class="space-y-3">
                <span class="text-sm font-semibold text-gray-700">Foto Wajah</span>
                <p class="text-xs text-gray-500">
                    Status: <?php echo empty($profil['face_embedding_128']) ? '<b class="text-red-600">belum terdaftar</b>' : '<b class="text-green-600">terdaftar</b>'; ?>.
                    Jika presensi sulit mengenali wajah, rekam ulang di tempat terang, wajah menghadap kamera, tanpa masker/kacamata gelap.
                </p>
                <div class="relative aspect-[4/3] w-full max-w-md overflow-hidden rounded-2xl bg-gray-900">
                    <img id="profil-foto-preview" src="<?php echo $esc(getAvatarUrl($profil['foto_base64'] ?? '', $profil['nama'] ?? 'A')); ?>" class="h-full w-full object-cover" alt="Foto wajah">
                    <video id="profil-video" class="absolute inset-0 hidden h-full w-full object-cover -scale-x-100" autoplay muted playsinline></video>
                </div>
                <p id="profil-face-status" class="text-sm text-gray-600" aria-live="polite"></p>
                <div class="flex flex-wrap gap-2">
                    <button type="button" id="profil-btn-camera" class="rounded-xl bg-gray-100 px-4 py-2 font-semibold text-gray-700 hover:bg-gray-200">Buka Kamera</button>
                    <button type="button" id="profil-btn-capture" class="hidden rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700">Rekam Wajah</button>
                </div>
            </div>

            <div class="lg:col-span-2">
                <button type="submit" id="profil-btn-save" class="rounded-xl bg-blue-600 px-6 py-2.5 font-bold text-white hover:bg-blue-700 disabled:opacity-50">Simpan Profil</button>
            </div>
        </form>
    </div>
</div>

<script>
(() => {
    const $ = (id) => document.getElementById(id);
    const video = $('profil-video'), preview = $('profil-foto-preview'), status = $('profil-face-status');
    const btnCamera = $('profil-btn-camera'), btnCapture = $('profil-btn-capture'), btnSave = $('profil-btn-save');
    const SAMPLES = 5;      // frame yang dirata-rata menjadi satu descriptor
    const MAX_TRIES = 30;
    let stream = null, face = null; // face = { foto, embedding, landmarks }

    const setStatus = (msg, cls = 'text-gray-600') => { status.textContent = msg; status.className = 'text-sm ' + cls; };

    function stopCamera() {
        stream?.getTracks().forEach((t) => t.stop());
        stream = null;
        video.classList.add('hidden');
        btnCapture.classList.add('hidden');
    }
    window.stopProfilCamera = stopCamera;

    async function loadModels() {
        if (window.faceApiModelsLoaded) return;
        const url = window.FACEAPI_MODEL_URL || 'assets/face-models';
        await Promise.all([
            faceapi.nets.tinyFaceDetector.loadFromUri(url),
            faceapi.nets.faceLandmark68Net.loadFromUri(url),
            faceapi.nets.faceRecognitionNet.loadFromUri(url),
        ]);
        window.faceApiModelsLoaded = true;
    }

    btnCamera.addEventListener('click', async () => {
        try {
            setStatus('Membuka kamera...');
            stopCamera();
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
            video.srcObject = stream;
            await video.play();
            video.classList.remove('hidden');
            btnCapture.classList.remove('hidden');
            btnCamera.textContent = 'Buka Ulang Kamera';
            setStatus('Posisikan wajah di tengah, lalu tekan "Rekam Wajah".');
            loadModels().catch(() => setStatus('Gagal memuat model wajah. Muat ulang halaman.', 'text-red-600'));
        } catch (err) {
            setStatus('Kamera tidak dapat dibuka. Periksa izin kamera browser.', 'text-red-600');
        }
    });

    btnCapture.addEventListener('click', async () => {
        btnCapture.disabled = true;
        try {
            await loadModels();
            const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 });
            const samples = [];
            let best = null, bestFrame = null;
            for (let i = 0; i < MAX_TRIES && samples.length < SAMPLES; i++) {
                setStatus(`Merekam wajah... ${samples.length}/${SAMPLES} (diam sebentar, sedikit gerakkan kepala)`);
                const det = await faceapi.detectSingleFace(video, opts).withFaceLandmarks().withFaceDescriptor();
                // Tolak wajah kecil/buram agar descriptor tidak menurunkan akurasi.
                if (det && det.detection.score >= 0.7 && det.detection.box.width >= 120) {
                    samples.push(det.descriptor);
                    if (!best || det.detection.score > best.detection.score) {
                        best = det;
                        bestFrame = document.createElement('canvas');
                        bestFrame.width = video.videoWidth;
                        bestFrame.height = video.videoHeight;
                        bestFrame.getContext('2d').drawImage(video, 0, 0);
                    }
                }
                await new Promise((r) => setTimeout(r, 200));
            }
            if (samples.length < SAMPLES) {
                setStatus('Wajah kurang jelas. Cari tempat lebih terang, dekatkan wajah, lalu coba lagi.', 'text-red-600');
                return;
            }
            // Rata-rata beberapa frame -> descriptor lebih stabil dibanding satu foto.
            const mean = new Array(128).fill(0);
            samples.forEach((d) => d.forEach((v, k) => { mean[k] += v / samples.length; }));
            const spread = Math.max(...samples.map((d) => faceapi.euclideanDistance(d, mean)));
            if (spread > 0.4) {
                setStatus('Frame tidak konsisten (lebih dari satu wajah / gerakan berlebih). Coba lagi.', 'text-red-600');
                return;
            }
            const box = best.detection.box;
            face = {
                foto: bestFrame.toDataURL('image/jpeg', 0.85),
                embedding: JSON.stringify(mean.map((v) => +v.toFixed(6))),
                landmarks: JSON.stringify(best.landmarks.positions.map((p) => ({
                    x: +((p.x - box.x) / box.width).toFixed(4),
                    y: +((p.y - box.y) / box.height).toFixed(4),
                }))),
            };
            preview.src = face.foto;
            stopCamera();
            setStatus('Wajah berhasil direkam. Tekan "Simpan Profil" untuk menyimpan.', 'text-green-600');
        } catch (err) {
            console.error(err);
            setStatus('Gagal memproses wajah. Coba lagi.', 'text-red-600');
        } finally {
            btnCapture.disabled = false;
        }
    });

    $('profil-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        btnSave.disabled = true;
        try {
            const payload = { nama: $('profil-nama').value, email: $('profil-email').value, prodi: $('profil-prodi').value };
            if (face) Object.assign(payload, face);
            const r = await api('?ajax=update_my_profile', payload);
            if (r.ok && payload.foto) {
                face = null;
                document.querySelectorAll('img.avatar').forEach((img) => { img.src = r.avatar; });
            }
        } finally {
            btnSave.disabled = false;
        }
    });
})();
</script>
