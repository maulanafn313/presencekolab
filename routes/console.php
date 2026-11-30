<?php

use App\Jobs\CreateDatabaseBackup;
use Illuminate\Foundation\Inspiring;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Schedule;

Schedule::job(new CreateDatabaseBackup)->dailyAt('02:00')
    ->timezone('Asia/Jakarta')->withoutOverlapping()
    ->when(fn () => config('backup.auto_enabled'));

// Foto presensi baru disimpan base64 dulu (presensi tidak bergantung CDN), lalu dipindah ke Kroombox.
Schedule::command('media:offload-kroombox --limit=200')->everyFiveMinutes()
    ->withoutOverlapping()->when(fn () => config('services.kroombox.enabled'));

Artisan::command('inspire', function () {
    $this->comment(Inspiring::quote());
})->purpose('Display an inspiring quote');
