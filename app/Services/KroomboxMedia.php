<?php

namespace App\Services;

use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\RequestException;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use RuntimeException;
use Throwable;

/**
 * Foto disimpan di CDN Kroombox; kolom DB berisi "kb:<fileId>".
 * Nilai lama (data URL / path) tetap dilewatkan apa adanya.
 */
final class KroomboxMedia
{
    public const PREFIX = 'kb:';

    public const PENDING_DIR = 'kroombox-pending';

    // Signed URL berlaku 2 jam, di-cache 1 jam: URL yang dikirim ke browser selalu masih hidup >= 1 jam
    // dan endpoint /sign tidak dipanggil per baris per request (kuota 600 RPM).
    private const SIGN_TTL = 7200;

    private const CACHE_TTL = 3600;

    public static function isRef(mixed $value): bool
    {
        return is_string($value) && str_starts_with($value, self::PREFIX);
    }

    /** Upload data URL base64, kembalikan referensi "kb:<id>". */
    public function upload(string $dataUrl, string $fileName, bool $fast = false): string
    {
        if (! preg_match('#^data:(image/[a-z0-9.+-]+);base64,(.+)$#is', $dataUrl, $m)) {
            throw new RuntimeException('Bukan data URL gambar.');
        }
        $res = $this->client($fast)->post('/api/bridge/upload', [
            'fileContent' => $m[2],
            'fileName' => $fileName,
            'mimeType' => strtolower($m[1]),
            'projectId' => config('services.kroombox.project'),
        ])->throw()->json();
        $id = $res['fileId'] ?? null;
        if (empty($res['success']) || ! is_string($id) || ! preg_match('/^[A-Za-z0-9_-]+$/', $id)) {
            throw new RuntimeException('Respons upload Kroombox tidak valid.');
        }

        return self::PREFIX.$id;
    }

    /**
     * Upload foto baru saat disimpan. Null jika offload nonaktif atau CDN gagal (pemanggil simpan lokal,
     * nanti dipindah media:offload-kroombox). CDN memproses async (~5-10 detik) dan bisa gagal, jadi salinan
     * non-publik disimpan di storage/app sampai command memastikan aset "ready".
     */
    public function store(string $dataUrl, string $name): ?string
    {
        if (! config('services.kroombox.enabled')) {
            return null;
        }
        try {
            // Dipanggil saat absen: gagal cepat, fallback lokal + scheduler yang menyelesaikan.
            $ref = $this->upload($dataUrl, $name, fast: true);
            Storage::put(self::PENDING_DIR.'/'.substr($ref, strlen(self::PREFIX)), base64_decode(explode(',', $dataUrl, 2)[1]));

            return $ref;
        } catch (Throwable $e) {
            report($e);

            return null;
        }
    }

    /** Status pemrosesan aset: processing / ready / failed. */
    public function status(string $ref): string
    {
        $id = substr($ref, strlen(self::PREFIX));

        return (string) $this->client()->get('/api/bridge/files/'.rawurlencode($id))->throw()->json('status');
    }

    /** URL yang aman dipakai sebagai <img src>. Referensi CDN diubah jadi signed URL; null jika CDN gagal. */
    public function url(?string $value): ?string
    {
        if (! self::isRef($value)) {
            return $value;
        }
        $id = substr($value, strlen(self::PREFIX));
        try {
            return Cache::remember('kroombox_sign:'.$id, self::CACHE_TTL, function () use ($id) {
                $path = $this->client()->post('/api/bridge/sign/'.rawurlencode($id), ['expiresIn' => self::SIGN_TTL])
                    ->throw()->json('url');
                if (! is_string($path) || ! str_starts_with($path, '/api/bridge/view/')) {
                    throw new RuntimeException('Respons sign Kroombox tidak valid.');
                }

                return rtrim(config('services.kroombox.url'), '/').$path;
            });
        } catch (Throwable $e) {
            report($e);

            return null;
        }
    }

    /** $fast: timeout pendek tanpa retry, untuk request yang ditunggu pengguna dan punya fallback. */
    private function client(bool $fast = false): PendingRequest
    {
        $key = config('services.kroombox.key');
        if (! $key) {
            throw new RuntimeException('KROOMBOX_API_KEY belum diatur.');
        }

        $http = Http::baseUrl(config('services.kroombox.url'))
            ->withHeaders(['x-api-key' => $key])
            ->acceptJson()->asJson();
        if ($fast) {
            return $http->connectTimeout(3)->timeout(5);
        }

        return $http->timeout(30)
            // 429 (kuota RPM) & 5xx dicoba ulang; error lain langsung gagal. Retry-After (maks 60 dtk) dihormati.
            ->retry(3, fn (int $attempt, $e) => 1000 * max($attempt * 2, min(60, (int) (($e->response ?? null)?->header('Retry-After') ?: 0))),
                fn ($e) => $e instanceof RequestException
                    && ($e->response->status() === 429 || $e->response->serverError()), throw: false);
    }
}
