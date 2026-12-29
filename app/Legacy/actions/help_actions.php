<?php

// Extracted from ajax_handler.php — action group: help
// Variables in scope: $pdo, $action, $archivedExcludeQuery, $archivedExcludeUsersQuery

if ($action === 'submit_help_request' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    $uid = (int) ($_SESSION['user']['id'] ?? 0);
    if (! $uid) {
        jsonResponse(['error' => 'Unauthorized'], 401);
    }

    $type = $_POST['request_type'] ?? '';

    $params = [':u' => $uid, ':t' => $type];
    $fields = ['user_id', 'request_type'];
    $values = [':u', ':t'];

    if ($type === 'past_attendance') {
        // Pengajuan izin / sakit / cuti untuk satu tanggal atau rentang, menunggu konfirmasi admin.
        $jenis = $_POST['jenis_izin'] ?? 'izin';
        $alasan = trim($_POST['alasan_izin'] ?? '');
        $mulai = DateTime::createFromFormat('!Y-m-d', $_POST['tanggal'] ?? '');
        $selesai = ($_POST['tanggal_selesai'] ?? '') !== '' ? DateTime::createFromFormat('!Y-m-d', $_POST['tanggal_selesai']) : $mulai;
        $bukti = $_POST['bukti_izin'] ?? null;
        if (! in_array($jenis, ['izin', 'sakit', 'cuti'], true)) {
            jsonResponse(['ok' => false, 'message' => 'Jenis pengajuan tidak valid'], 422);
        }
        if (! $mulai || ! $selesai || $selesai < $mulai || $mulai->diff($selesai)->days > 30) {
            jsonResponse(['ok' => false, 'message' => 'Rentang tanggal tidak valid (maksimal 31 hari).'], 422);
        }
        if ($alasan === '') {
            jsonResponse(['ok' => false, 'message' => 'Alasan wajib diisi'], 422);
        }
        if ($bukti && (strpos($bukti, 'data:image/') !== 0 || ! checkImageSize($bukti, 5)['valid'])) {
            jsonResponse(['ok' => false, 'message' => 'Bukti harus berupa gambar maksimal 5MB'], 422);
        }
        if (! $bukti && $jenis !== 'cuti') {
            jsonResponse(['ok' => false, 'message' => 'Bukti wajib diupload untuk izin/sakit'], 422);
        }
        $fields = array_merge($fields, ['alasan_izin', 'jenis_izin', 'bukti_izin', 'tanggal', 'tanggal_selesai']);
        $values = array_merge($values, [':alasan', ':jenis', ':bukti', ':tanggal', ':selesai']);
        $params[':alasan'] = $alasan;
        $params[':jenis'] = $jenis;
        $params[':bukti'] = $bukti ? saveBase64Image($bukti, 'help_requests') : null; // ke CDN Kroombox
        $params[':tanggal'] = $mulai->format('Y-m-d');
        $params[':selesai'] = $selesai->format('Y-m-d');
    } elseif ($type === 'late_attendance') {
        $fields = array_merge($fields, ['tanggal', 'jam_masuk', 'jam_pulang', 'bukti_presensi', 'lokasi_presensi', 'attendance_type', 'attendance_reason']);
        $values = array_merge($values, [':tanggal', ':jm', ':jp', ':bukti', ':lokasi', ':att_type', ':att_reason']);
        $params[':tanggal'] = $_POST['tanggal'] ?? date('Y-m-d');
        $params[':jm'] = $_POST['jam_masuk'] ?? null;
        $params[':jp'] = $_POST['jam_pulang'] ?? null;
        $bukti = $_POST['bukti_presensi'] ?? null;
        if ($bukti && strpos($bukti, 'data:image/') === 0) {
            $bukti = saveBase64Image($bukti, 'help_requests');
        }
        $params[':bukti'] = $bukti;
        $params[':lokasi'] = $_POST['lokasi_presensi'] ?? '';
        $params[':att_type'] = $_POST['attendance_type'] ?? 'wfo';
        $params[':att_reason'] = $_POST['attendance_reason'] ?? null;
    } elseif ($type === 'bug_report') {
        $fields = array_merge($fields, ['bug_description', 'bug_proof']);
        $values = array_merge($values, [':desc', ':proof']);
        $params[':desc'] = $_POST['bug_description'] ?? '';
        $proof = $_POST['bug_proof'] ?? null;
        if ($proof && strpos($proof, 'data:image/') === 0) {
            $proof = saveBase64Image($proof, 'help_requests');
        }
        $params[':proof'] = $proof;
    } else {
        jsonResponse(['ok' => false, 'message' => 'Tipe request tidak valid'], 400);
    }

    $sql = 'INSERT INTO admin_help_requests ('.implode(',', $fields).') VALUES ('.implode(',', $values).')';
    try {
        $stmt = $pdo->prepare($sql);
        if ($stmt->execute($params)) {
            jsonResponse(['ok' => true, 'message' => 'Request berhasil dikirim dan menunggu persetujuan admin.']);
        } else {
            jsonResponse(['ok' => false, 'message' => 'Gagal mengirim request.'], 500);
        }
    } catch (PDOException $e) {
        error_log('submit_help_request error: '.$e->getMessage());
        if ($e->getCode() == '22001' || strpos($e->getMessage(), '1406') !== false) {
            jsonResponse(['ok' => false, 'message' => 'Gagal mengirim request: Ukuran file bukti terlalu besar. Silakan gunakan foto dengan resolusi lebih rendah atau kompres foto Anda sebelum mengunggah.'], 400);
        }
        jsonResponse(['ok' => false, 'message' => 'Gagal memuat data: '.$e->getMessage()], 500);
    }
}

// User: Get their own help request status list

if ($action === 'get_user_help_requests') {
    $uid = (int) ($_SESSION['user']['id'] ?? 0);
    if (! $uid) {
        jsonResponse(['error' => 'Unauthorized'], 401);
    }

    try {
        $stmt = $pdo->prepare(
            'SELECT id, request_type, status, admin_note, created_at,
                        tanggal, tanggal_selesai, jenis_izin, alasan_izin,
                        jam_masuk, jam_pulang, attendance_type, attendance_reason,
                        bug_description, is_read_by_user
                 FROM admin_help_requests
                 WHERE user_id = :uid
                 ORDER BY created_at DESC
                 LIMIT 20'
        );
        $stmt->execute([':uid' => $uid]);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        jsonResponse(['ok' => true, 'data' => $rows]);
    } catch (PDOException $e) {
        // Fallback: select only guaranteed columns if some don't exist
        error_log('get_user_help_requests error: '.$e->getMessage());
        try {
            $stmt2 = $pdo->prepare(
                'SELECT id, request_type, status, admin_note, created_at,
                            tanggal, tanggal_selesai, jenis_izin, alasan_izin,
                            jam_masuk, jam_pulang, attendance_type, attendance_reason,
                            bug_description, is_read_by_user
                     FROM admin_help_requests
                     WHERE user_id = :uid
                     ORDER BY created_at DESC
                     LIMIT 20'
            );
            $stmt2->execute([':uid' => $uid]);
            $rows2 = $stmt2->fetchAll(PDO::FETCH_ASSOC);
            // Add missing attendance_type and attendance_reason as null
            foreach ($rows2 as &$row) {
                $row['attendance_type'] = $row['attendance_type'] ?? null;
                $row['attendance_reason'] = $row['attendance_reason'] ?? null;
            }
            jsonResponse(['ok' => true, 'data' => $rows2]);
        } catch (PDOException $e2) {
            error_log('get_user_help_requests fallback error: '.$e2->getMessage());
            jsonResponse(['ok' => false, 'message' => 'Gagal memuat data: '.$e2->getMessage()], 500);
        }
    }
}

if ($action === 'mark_help_requests_read') {
    $uid = (int) ($_SESSION['user']['id'] ?? 0);
    if (! $uid) {
        jsonResponse(['error' => 'Unauthorized'], 401);
    }

    try {
        // Update all reviewed requests to be 'read'
        $stmt = $pdo->prepare("UPDATE admin_help_requests SET is_read_by_user = 1 WHERE user_id = :uid AND status != 'pending'");
        $stmt->execute([':uid' => $uid]);
        jsonResponse(['ok' => true]);
    } catch (PDOException $e) {
        jsonResponse(['ok' => false, 'message' => $e->getMessage()], 500);
    }
}

if ($action === 'admin_get_help_notifications') {
    if (! isAdmin()) {
        jsonResponse(['error' => 'Forbidden'], 403);
    }

    $stmt = $pdo->query("SELECT r.id, r.user_id, r.request_type, r.tanggal, r.tanggal_selesai, r.jam_masuk, r.jam_pulang, r.alasan_izin, r.jenis_izin, r.lokasi_presensi, r.bug_description, r.status, r.admin_note, r.created_at, u.nama, u.nim FROM admin_help_requests r JOIN users u ON u.id = r.user_id WHERE r.status = 'pending' AND r.$archivedExcludeQuery ORDER BY r.created_at DESC");
    $rows = $stmt->fetchAll();
    jsonResponse(['ok' => true, 'data' => $rows]);
}

if ($action === 'admin_get_all_help_requests') {
    if (! isAdmin()) {
        jsonResponse(['error' => 'Forbidden'], 403);
    }

    $stmt = $pdo->query("SELECT r.id, r.user_id, r.request_type, r.tanggal, r.tanggal_selesai, r.jam_masuk, r.jam_pulang, r.alasan_izin, r.jenis_izin, r.lokasi_presensi, r.bug_description, r.status, r.admin_note, r.created_at, u.nama, u.nim FROM admin_help_requests r JOIN users u ON u.id = r.user_id WHERE r.$archivedExcludeQuery ORDER BY r.created_at DESC");
    $rows = $stmt->fetchAll();
    jsonResponse(['ok' => true, 'data' => $rows]);
}

if ($action === 'admin_get_help_request_detail') {
    if (! isAdmin()) {
        jsonResponse(['error' => 'Forbidden'], 403);
    }
    $id = (int) ($_GET['id'] ?? 0);
    $stmt = $pdo->prepare('SELECT r.*, u.nama, u.nim FROM admin_help_requests r JOIN users u ON u.id = r.user_id WHERE r.id = ? LIMIT 1');
    $stmt->execute([$id]);
    $row = $stmt->fetch();
    if ($row) {
        $row['bukti_izin'] = mediaUrl($row['bukti_izin'] ?? null);
        $row['bukti_presensi'] = mediaUrl($row['bukti_presensi'] ?? null);
        jsonResponse(['ok' => true, 'data' => $row]);
    } else {
        jsonResponse(['ok' => false, 'message' => 'Detail tidak ditemukan'], 404);
    }
}

if ($action === 'admin_handle_help_request' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    if (! isAdmin()) {
        jsonResponse(['error' => 'Forbidden'], 403);
    }

    $id = (int) ($_POST['id'] ?? 0);
    $status = $_POST['status'] ?? ''; // approved / disapproved / solved
    $note = $_POST['admin_note'] ?? ($_POST['note'] ?? '');

    error_log("admin_handle_help_request: ID=$id, Status='$status', Note='$note'");

    if (! in_array($status, ['approved', 'disapproved', 'solved'])) {
        error_log("admin_handle_help_request: Invalid status '$status'");
        jsonResponse(['ok' => false, 'message' => 'Status tidak valid'], 400);
    }

    try {
        $req = app(\App\Services\Attendance\HelpRequestDecision::class)->decide($id, $status, $note);
    } catch (Exception $e) {
        report($e);
        jsonResponse(['ok' => false, 'message' => 'Gagal memproses: '.$e->getMessage()], 500);
    }
    if (! $req) {
        jsonResponse(['ok' => false, 'message' => 'Request tidak ditemukan'], 404);
    }

    $msg = 'Request berhasil '.['approved' => 'disetujui', 'solved' => 'diselesaikan', 'disapproved' => 'ditolak'][$status];
    if ($status !== 'disapproved' && $req->request_type === 'late_attendance') {
        $msg .= '. Presensi '.strtoupper($req->attendance_type ?? 'wfo').' tanggal '.date('d-m-Y', strtotime($req->tanggal)).' tercatat';
    }
    jsonResponse(['ok' => true, 'message' => $msg]);
}

// Admin: Manage Manual Holidays

if ($action === 'pegawai_get_notifications') {
    $uid = (int) ($_SESSION['user']['id'] ?? 0);
    if (! $uid) {
        jsonResponse(['error' => 'Unauthorized'], 401);
    }

    $filter = $_GET['filter'] ?? 'unread'; // unread, read

    $sql = "SELECT r.* FROM admin_help_requests r WHERE r.user_id = :u AND r.status != 'pending' ";
    $params = [':u' => $uid];

    if ($filter === 'unread') {
        $sql .= ' AND r.is_read_by_user = 0 ';
    } elseif ($filter === 'read') {
        $sql .= ' AND r.is_read_by_user = 1 ';
    }

    $sql .= ' ORDER BY r.created_at DESC LIMIT 50';

    $stmt = $pdo->prepare($sql);
    $stmt->execute($params);
    $rows = array_map(function ($r) {
        $r['bukti_izin'] = mediaUrl($r['bukti_izin'] ?? null);
        $r['bukti_presensi'] = mediaUrl($r['bukti_presensi'] ?? null);

        return $r;
    }, $stmt->fetchAll());
    jsonResponse(['ok' => true, 'data' => $rows]);
}

if ($action === 'pegawai_mark_notifications_read' && $_SERVER['REQUEST_METHOD'] === 'POST') {
    $uid = (int) ($_SESSION['user']['id'] ?? 0);
    if (! $uid) {
        jsonResponse(['error' => 'Unauthorized'], 401);
    }

    $stmt = $pdo->prepare("UPDATE admin_help_requests SET is_read_by_user = 1 WHERE user_id = :u AND status != 'pending'");
    if ($stmt->execute([':u' => $uid])) {
        jsonResponse(['ok' => true]);
    } else {
        jsonResponse(['ok' => false, 'message' => 'Gagal memperbarui notifikasi'], 500);
    }
}
