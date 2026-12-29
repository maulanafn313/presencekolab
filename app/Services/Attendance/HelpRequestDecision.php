<?php

namespace App\Services\Attendance;

use Illuminate\Support\Facades\DB;
use stdClass;

/** Keputusan admin atas request mahasiswa beserta pencatatannya ke presensi; dipakai halaman admin dan API. */
class HelpRequestDecision
{
    private const ACCEPTED = ['approved', 'solved'];

    /** @return stdClass|null data request sebelum diputuskan, null bila tidak ditemukan */
    public function decide(int $id, string $status, ?string $note): ?stdClass
    {
        require_once app_path('Legacy/core.php');

        return DB::transaction(function () use ($id, $status, $note) {
            $req = DB::table('admin_help_requests')->where('id', $id)->lockForUpdate()->first();
            if (! $req) {
                return null;
            }

            // Admin boleh mengubah keputusan, tetapi presensi yang sudah tercatat tidak ditulis dua kali.
            if (in_array($status, self::ACCEPTED, true) && ! in_array($req->status, self::ACCEPTED, true)) {
                match ($req->request_type) {
                    'past_attendance' => $this->recordLeave($req),
                    'diff_location_checkout' => $this->recordCheckout($req),
                    'late_attendance' => $this->recordAttendance($req),
                    default => null,
                };
                clearKpiCache(getPdo(), $req->user_id, $req->tanggal);
            }

            DB::table('admin_help_requests')->where('id', $id)->update(['status' => $status, 'admin_note' => $note ?? $req->admin_note]);

            return $req;
        });
    }

    /** Satu catatan per tanggal. attendance_notes.type hanya izin/sakit, jadi cuti dicatat sebagai izin berketerangan "Cuti: ...". */
    private function recordLeave(stdClass $req): void
    {
        $isCuti = $req->jenis_izin === 'cuti';
        $start = new \DateTime($req->tanggal);
        $end = new \DateTime(($req->tanggal_selesai ?? null) ?: $req->tanggal);
        for ($d = clone $start; $d <= $end; $d->modify('+1 day')) {
            if ($start != $end && (int) $d->format('N') >= 6) {
                continue; // rentang: Sabtu/Minggu bukan hari kerja
            }
            DB::table('attendance_notes')->updateOrInsert(['user_id' => $req->user_id, 'date' => $d->format('Y-m-d')], [
                'type' => $isCuti ? 'izin' : $req->jenis_izin,
                'keterangan' => $isCuti ? 'Cuti: '.$req->alasan_izin : $req->alasan_izin,
                'bukti' => $req->bukti_izin,
            ]);
        }
    }

    private function recordCheckout(stdClass $req): void
    {
        $updated = $this->attendanceOn($req)->whereNull('jam_pulang')->update([
            'jam_pulang' => substr($req->jam_pulang, 0, 5),
            'jam_pulang_iso' => $req->tanggal.' '.$req->jam_pulang,
            'ekspresi_pulang' => $req->ekspresi_pulang ?? null,
            'foto_pulang' => $req->bukti_presensi,
            'lokasi_pulang' => $req->lokasi_presensi,
            'lat_pulang' => $req->lat_pulang ?? null,
            'lng_pulang' => $req->lng_pulang ?? null,
            'alasan_lokasi_berbeda' => preg_replace('/^diff_location\|/', '', $req->attendance_reason ?? ''),
        ]);
        if ($updated) {
            triggerDatabaseBackup();
        }
    }

    /** WFA, overtime, lupa presensi, atau pulang lebih awal. */
    private function recordAttendance(stdClass $req): void
    {
        $ket = $req->attendance_type ?? 'wfo';
        $isEarlyLeave = str_starts_with($req->attendance_reason ?? '', 'pulang_lebih_awal|');
        $reason = $isEarlyLeave ? substr($req->attendance_reason, strlen('pulang_lebih_awal|')) : $req->attendance_reason;
        $kind = [
            'ket' => $ket,
            'alasan_wfa' => $ket === 'wfa' ? $reason : null,
            'alasan_overtime' => $ket === 'overtime' ? $reason : null,
        ];
        $checkout = $req->jam_pulang ? [
            'jam_pulang' => substr($req->jam_pulang, 0, 5),
            'jam_pulang_iso' => $req->tanggal.' '.$req->jam_pulang,
            'foto_pulang' => $req->bukti_presensi,
            'lokasi_pulang' => $req->lokasi_presensi,
        ] : [];
        $exitReason = $isEarlyLeave || ! in_array($ket, ['wfa', 'overtime'], true) ? ['alasan_pulang_awal' => $reason] : [];

        $existing = $this->attendanceOn($req)->value('id');
        if ($existing) {
            // Pulang lebih awal dan lupa jam pulang (WFO) hanya melengkapi jam pulang; WFA yang sudah tercatat tidak berubah.
            $keepKind = $isEarlyLeave || ($checkout && $ket === 'wfo');
            DB::table('attendance')->where('id', $existing)->update(
                ($keepKind ? [] : $kind) + $checkout + ($checkout ? $exitReason : [])
            );
        } else {
            $existing = DB::table('attendance')->insertGetId([
                'user_id' => $req->user_id,
                'jam_masuk' => substr($req->jam_masuk, 0, 5),
                'jam_masuk_iso' => $req->tanggal.' '.$req->jam_masuk,
                'foto_masuk' => $req->bukti_presensi,
                'lokasi_masuk' => $req->lokasi_presensi,
                'status' => $this->punctuality($req, $ket),
            ] + $kind + $checkout + $exitReason);
        }

        // Kalender dan KPI mendahulukan izin/sakit, jadi catatan hari itu dipindah ke baris presensi (seperti AttendanceBulkUpdate).
        $note = $isEarlyLeave ? null : DB::table('attendance_notes')->where('user_id', $req->user_id)->whereDate('date', $req->tanggal)->first();
        if ($note) {
            DB::table('attendance')->where('id', $existing)->update(['alasan_izin_sakit' => $note->keterangan, 'bukti_izin_sakit' => $note->bukti]);
            DB::table('attendance_notes')->where('id', $note->id)->delete();
        }
    }

    private function punctuality(stdClass $req, string $ket): string
    {
        if ($ket === 'overtime') {
            return 'ontime';
        }
        $latest = getSetting(getPdo(), 'max_ontime_hour', '08:00');
        if (! str_contains($latest, ':')) {
            $latest = sprintf('%02d:00', (int) $latest);
        }

        return substr($req->jam_masuk, 0, 5) > WorkHours::latestOnTime($req->tanggal, $latest) ? 'terlambat' : 'ontime';
    }

    private function attendanceOn(stdClass $req)
    {
        return DB::table('attendance')->where('user_id', $req->user_id)->whereDate('jam_masuk_iso', $req->tanggal);
    }
}
