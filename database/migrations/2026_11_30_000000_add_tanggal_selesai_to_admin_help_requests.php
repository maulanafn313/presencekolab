<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

// Pengajuan izin/sakit/cuti bisa mencakup rentang tanggal (tanggal .. tanggal_selesai).
return new class extends Migration
{
    public function up(): void
    {
        // Skema legacy membuat jenis_izin ENUM('izin','sakit'); cuti butuh nilai baru.
        if (DB::getDriverName() === 'mysql') {
            DB::statement('ALTER TABLE admin_help_requests MODIFY jenis_izin VARCHAR(20) NULL');
        }
        if (! Schema::hasColumn('admin_help_requests', 'tanggal_selesai')) {
            Schema::table('admin_help_requests', function (Blueprint $table) {
                $table->date('tanggal_selesai')->nullable()->after('tanggal');
            });
        }
    }

    public function down(): void
    {
        if (Schema::hasColumn('admin_help_requests', 'tanggal_selesai')) {
            Schema::table('admin_help_requests', function (Blueprint $table) {
                $table->dropColumn('tanggal_selesai');
            });
        }
    }
};
