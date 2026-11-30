<?php

namespace Tests\Feature;

use App\Services\KroomboxMedia;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Tests\TestCase;

class KroomboxOffloadTest extends TestCase
{
    protected function setUp(): void
    {
        parent::setUp();
        config([
            'database.default' => 'kb_test',
            'database.connections.kb_test' => ['driver' => 'sqlite', 'database' => ':memory:', 'prefix' => ''],
            'cache.default' => 'array',
            'services.kroombox' => ['url' => 'https://cdn.test', 'key' => 'kb_x', 'project' => 'p1', 'enabled' => true],
        ]);
        DB::connection()->getPdo()->sqliteCreateFunction('MD5', 'md5', 1);
        DB::statement('CREATE TABLE attendance (id INTEGER PRIMARY KEY, foto_masuk TEXT, foto_pulang TEXT, screenshot_masuk TEXT, screenshot_pulang TEXT, bukti_izin_sakit TEXT)');
        DB::statement('CREATE TABLE attendance_notes (id INTEGER PRIMARY KEY, bukti TEXT)');
        DB::statement('CREATE TABLE admin_help_requests (id INTEGER PRIMARY KEY, bukti_izin TEXT, bukti_presensi TEXT)');
        Storage::fake();
    }

    public function test_new_photo_goes_straight_to_cdn_and_failed_processing_is_reuploaded(): void
    {
        require_once app_path('Legacy/image_helper.php');
        $img = 'data:image/jpeg;base64,'.base64_encode('jpegbytes');
        $n = 0;
        Http::fake([
            'cdn.test/api/bridge/upload' => function () use (&$n) {
                return Http::response(['success' => true, 'fileId' => 'n'.++$n]);
            },
            'cdn.test/api/bridge/files/n1' => Http::response(['status' => 'failed']),
            'cdn.test/api/bridge/files/n2' => Http::response(['status' => 'ready']),
        ]);

        $ref = saveBase64Image($img, 'attendance/2026-11-30');
        $this->assertSame('kb:n1', $ref);
        $this->assertSame('jpegbytes', Storage::get('kroombox-pending/n1'));
        $profile = saveBase64Image($img, 'users'); // foto profil tetap lokal
        @unlink(public_path($profile));
        $this->assertStringStartsWith('storage/users/', $profile);

        // Bukti izin disalin ke dua tabel saat request disetujui.
        DB::table('admin_help_requests')->insert(['id' => 1, 'bukti_izin' => $ref]);
        DB::table('attendance_notes')->insert(['id' => 1, 'bukti' => $ref]);

        $this->artisan('media:offload-kroombox', ['--table' => 'none'])->assertSuccessful(); // n1 failed -> n2
        $this->assertSame('kb:n2', DB::table('admin_help_requests')->value('bukti_izin'));
        $this->assertSame('kb:n2', DB::table('attendance_notes')->value('bukti'));
        $this->assertSame(['kroombox-pending/n2'], Storage::files('kroombox-pending'));

        $this->artisan('media:offload-kroombox', ['--table' => 'none'])->assertSuccessful(); // n2 ready -> cadangan dihapus
        $this->assertSame([], Storage::files('kroombox-pending'));
    }

    public function test_store_returns_null_when_disabled_or_cdn_down(): void
    {
        Http::fake(['cdn.test/*' => Http::response('', 500)]);
        $media = app(KroomboxMedia::class);
        $this->assertNull($media->store('data:image/jpeg;base64,eA==', 'x.jpg'));
        config(['services.kroombox.enabled' => false]);
        $this->assertNull($media->store('data:image/jpeg;base64,eA==', 'x.jpg'));
        $this->assertSame([], Storage::files('kroombox-pending'));
    }

    public function test_offload_replaces_only_ready_uploads_and_url_signs_refs(): void
    {
        $img = 'data:image/jpeg;base64,'.str_repeat('A', 600);
        DB::table('attendance')->insert([
            ['id' => 1, 'foto_masuk' => $img],          // ready -> diganti
            ['id' => 2, 'foto_masuk' => $img],          // failed -> tetap base64
            ['id' => 3, 'foto_masuk' => 'data:image/jpeg;base64,xx'], // korup -> dilewati
        ]);
        $n = 0;
        Http::fake([
            'cdn.test/api/bridge/upload' => function () use (&$n) {
                return Http::response(['success' => true, 'fileId' => 'f'.++$n, 'status' => 'processing']);
            },
            'cdn.test/api/bridge/files/f1' => Http::response(['status' => 'ready']),
            'cdn.test/api/bridge/files/f2' => Http::response(['status' => 'failed']),
            'cdn.test/api/bridge/sign/f1' => Http::response(['success' => true, 'url' => '/api/bridge/view/f1?sig=s&exp=1']),
        ]);

        $this->artisan('media:offload-kroombox', ['--table' => 'attendance'])->assertFailed();

        $rows = DB::table('attendance')->pluck('foto_masuk', 'id');
        $this->assertSame('kb:f1', $rows[1]);
        $this->assertSame($img, $rows[2]);
        $this->assertSame('data:image/jpeg;base64,xx', $rows[3]);
        $this->assertSame(2, $n);

        $media = app(KroomboxMedia::class);
        $this->assertSame('https://cdn.test/api/bridge/view/f1?sig=s&exp=1', $media->url('kb:f1'));
        $this->assertSame($img, $media->url($img));
        $media->url('kb:f1'); // cache: /sign dipanggil sekali
        Http::assertSentCount(2 + 2 + 1);
    }

    public function test_offload_moves_local_attendance_file_and_deletes_it(): void
    {
        $rel = 'storage/attendance/zz-test/'.uniqid().'.jpg';
        @mkdir(dirname(public_path($rel)), 0755, true);
        $im = imagecreatetruecolor(4, 4);
        imagejpeg($im, public_path($rel));
        $bytes = file_get_contents(public_path($rel));
        DB::table('attendance')->insert(['id' => 1, 'foto_pulang' => $rel]);
        Http::fake([
            'cdn.test/api/bridge/upload' => Http::response(['success' => true, 'fileId' => 'f9']),
            'cdn.test/api/bridge/files/f9' => Http::response(['status' => 'ready']),
        ]);

        try {
            $this->artisan('media:offload-kroombox', ['--table' => 'attendance'])->assertSuccessful();
            $this->assertSame('kb:f9', DB::table('attendance')->value('foto_pulang'));
            $this->assertFileDoesNotExist(public_path($rel));
            Http::assertSent(fn ($r) => str_ends_with($r->url(), '/upload') && $r['fileContent'] === base64_encode($bytes) && $r['mimeType'] === 'image/jpeg');
        } finally {
            @unlink(public_path($rel));
            @rmdir(dirname(public_path($rel)));
        }
    }

    public function test_guest_may_only_use_kiosk_actions(): void
    {
        $pdo = new \PDO('sqlite::memory:');
        foreach (['get_members', 'get_clockin_location', 'save_attendance', 'get_today_attendance'] as $a) {
            $this->assertSame(200, \App\Services\LegacyAuthorization::status($pdo, [], $a, []), $a);
        }
        foreach (['get_attendance_evidence', 'update_my_profile', 'admin_get_startups', 'save_face_embedding'] as $a) {
            $this->assertSame(401, \App\Services\LegacyAuthorization::status($pdo, [], $a, []), $a);
        }
        // Pegawai login tetap hanya boleh presensi untuk NIM sendiri.
        $pegawai = ['user' => ['id' => 5, 'role' => 'pegawai', 'nim' => '111']];
        $this->assertSame(403, \App\Services\LegacyAuthorization::status($pdo, $pegawai, 'save_attendance', ['nim' => '222']));
    }

    public function test_offload_refuses_when_disabled(): void
    {
        config(['services.kroombox.enabled' => false]);
        Http::fake();
        $this->artisan('media:offload-kroombox')->assertFailed();
        $this->artisan('media:offload-kroombox', ['--dry-run' => true])->assertSuccessful();
        Http::assertNothingSent();
    }
}
