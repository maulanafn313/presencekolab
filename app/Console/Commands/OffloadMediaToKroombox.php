<?php

namespace App\Console\Commands;

use App\Services\KroomboxMedia;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Throwable;

/**
 * Memindahkan foto base64 di DB ke CDN Kroombox, lalu mengganti kolom menjadi "kb:<id>".
 * Dipakai untuk migrasi data lama sekaligus dijadwalkan rutin untuk foto baru,
 * sehingga alur presensi tidak bergantung pada CDN saat menyimpan.
 */
class OffloadMediaToKroombox extends Command
{
    protected $signature = 'media:offload-kroombox
        {--table= : Hanya tabel ini (attendance / attendance_notes)}
        {--limit=100 : Maksimal foto per kolom per run}
        {--dry-run : Hanya hitung, tidak upload/mengubah DB}';

    protected $description = 'Pindahkan foto base64 presensi & bukti izin dari DB ke CDN Kroombox';

    private const COLUMNS = [
        'attendance' => ['foto_masuk', 'foto_pulang', 'screenshot_masuk', 'screenshot_pulang', 'bukti_izin_sakit'],
        'attendance_notes' => ['bukti'],
        'admin_help_requests' => ['bukti_izin', 'bukti_presensi'],
    ];

    /** Folder lokal (di public/) yang berisi foto presensi / bukti izin. */
    private const LOCAL_DIRS = ['storage/attendance/', 'storage/help_requests/'];

    public function handle(KroomboxMedia $media): int
    {
        $dry = (bool) $this->option('dry-run');
        if (! $dry && ! config('services.kroombox.enabled')) {
            $this->error('KROOMBOX_OFFLOAD_ENABLED=false. Aktifkan setelah hotlink protection terverifikasi.');

            return self::FAILURE;
        }
        $limit = max(1, (int) $this->option('limit'));
        $only = $this->option('table');
        $failed = $dry ? 0 : $this->verifyPending($media);

        foreach (self::COLUMNS as $table => $columns) {
            if ($only && $only !== $table) {
                continue;
            }
            foreach ($columns as $col) {
                // < 500 karakter = data korup lama (ditampilkan placeholder), biarkan.
                // Foto presensi baru disimpan save_attendance sebagai file public/storage/attendance/...
                $pending = fn () => DB::table($table)->where(fn ($q) => $q
                    ->where(fn ($q) => $q->where($col, 'like', 'data:image/%')->whereRaw("LENGTH($col) >= 500"))
                    ->orWhere($col, 'like', self::LOCAL_DIRS[0].'%')
                    ->orWhere($col, 'like', self::LOCAL_DIRS[1].'%'));
                $total = $pending()->count();
                $this->line("$table.$col: $total foto (base64/file lokal) tersisa");
                if ($dry || $total === 0) {
                    continue;
                }
                // Fase 1: upload satu batch. CDN memproses secara async.
                $uploaded = [];
                foreach ($pending()->orderBy('id')->limit($limit)->get(['id', $col]) as $row) {
                    try {
                        $file = str_starts_with($row->$col, 'storage/') ? $this->localFile($row->$col) : null;
                        $dataUrl = $file ? 'data:'.(mime_content_type($file) ?: 'image/jpeg').';base64,'.base64_encode(file_get_contents($file)) : $row->$col;
                        $ref = $media->upload($dataUrl, "$table-{$row->id}-$col.".$this->ext($dataUrl));
                        $uploaded[] = [$row->id, $row->$col, $ref, $file];
                        $this->throttle();
                    } catch (Throwable $e) {
                        $failed++;
                        $this->warn("Gagal upload $table#{$row->id}.$col: ".$e->getMessage());
                        report($e);
                    }
                }
                // Fase 2: kolom DB diganti hanya setelah aset "ready", jadi base64 tidak hilang bila proses CDN gagal.
                $deadline = time() + 180;
                while ($uploaded && time() < $deadline) {
                    foreach ($uploaded as $i => [$id, $old, $ref, $file]) {
                        try {
                            $status = $media->status($ref);
                        } catch (Throwable $e) {
                            continue; // coba lagi di putaran berikutnya
                        }
                        if ($status === 'ready') {
                            if ($file) {
                                // Satu file bisa dirujuk beberapa tabel (mis. bukti izin disalin saat request disetujui);
                                // ganti semua rujukan dulu, baru hapus file lokal yang bisa dibuka publik.
                                $this->replaceEverywhere($old, $ref);
                                if (! @unlink($file)) {
                                    // DB sudah merujuk kb:, file ini tidak akan dicoba lagi: harus dihapus manual.
                                    $msg = "Gagal hapus file lokal $file: ".(error_get_last()['message'] ?? 'unknown');
                                    $this->warn($msg);
                                    Log::warning('[kroombox] '.$msg);
                                }
                            } else {
                                // Ganti hanya jika foto belum diubah orang lain sejak dibaca.
                                DB::table($table)->where('id', $id)->whereRaw("MD5($col) = ?", [md5($old)])->update([$col => $ref]);
                            }
                        } elseif ($status !== 'processing') {
                            $failed++;
                            $this->warn("CDN gagal memproses $table#$id.$col ($status)");
                        } else {
                            continue;
                        }
                        unset($uploaded[$i]);
                        $this->throttle();
                    }
                    if ($uploaded) {
                        sleep(3);
                    }
                }
                foreach ($uploaded as [$id]) {
                    $failed++;
                    $this->warn("Timeout menunggu CDN untuk $table#$id.$col; dicoba ulang run berikutnya.");
                }
                $this->line("  dipindahkan: ".DB::table($table)->where($col, 'like', KroomboxMedia::PREFIX.'%')->count().' total');
            }
        }

        if ($failed) {
            $this->error("$failed foto gagal; isi lama tetap utuh, akan dicoba lagi pada run berikutnya.");

            return self::FAILURE;
        }

        return self::SUCCESS;
    }

    /**
     * Foto yang diupload langsung saat disimpan (KroomboxMedia::store) punya salinan cadangan.
     * ready = hapus cadangan; failed = upload ulang dari cadangan dan ganti rujukannya.
     */
    private function verifyPending(KroomboxMedia $media): int
    {
        $failed = 0;
        foreach (Storage::files(KroomboxMedia::PENDING_DIR) as $path) {
            $ref = KroomboxMedia::PREFIX.basename($path);
            try {
                $status = $media->status($ref);
                if ($status === 'ready') {
                    Storage::delete($path);
                } elseif ($status !== 'processing') {
                    $bytes = Storage::get($path);
                    $mime = (new \finfo(FILEINFO_MIME_TYPE))->buffer($bytes);
                    $mime = str_starts_with((string) $mime, 'image/') ? $mime : 'image/jpeg';
                    $new = $media->upload("data:$mime;base64,".base64_encode($bytes), basename($path).'.'.$this->ext("data:$mime"));
                    $this->replaceEverywhere($ref, $new);
                    Storage::move($path, KroomboxMedia::PENDING_DIR.'/'.substr($new, strlen(KroomboxMedia::PREFIX)));
                    $this->warn("CDN gagal memproses $ref ($status); diupload ulang sebagai $new");
                }
            } catch (Throwable $e) {
                $failed++;
                $this->warn("Gagal cek cadangan $ref: ".$e->getMessage());
                report($e);
            }
        }

        return $failed;
    }

    /** Jeda antar request ke CDN (KROOMBOX_DELAY_MS) agar di bawah kuota RPM. */
    private function throttle(): void
    {
        usleep(max(0, (int) config('services.kroombox.delay_ms')) * 1000);
    }

    private function replaceEverywhere(string $old, string $new): void
    {
        foreach (self::COLUMNS as $table => $columns) {
            foreach ($columns as $col) {
                DB::table($table)->where($col, $old)->update([$col => $new]);
            }
        }
    }

    /** Path file di public/storage/attendance|help_requests, atau exception jika tidak ada / keluar folder. */
    private function localFile(string $path): string
    {
        $file = realpath(public_path($path));
        foreach (self::LOCAL_DIRS as $dir) {
            $root = realpath(public_path($dir));
            if ($root && $file && str_starts_with($file, $root.DIRECTORY_SEPARATOR) && is_file($file)) {
                return $file;
            }
        }
        throw new \RuntimeException("File tidak ditemukan: $path");
    }

    private function ext(string $dataUrl): string
    {
        return preg_match('#^data:image/(png|webp|gif)#i', $dataUrl, $m) ? strtolower($m[1]) : 'jpg';
    }
}
