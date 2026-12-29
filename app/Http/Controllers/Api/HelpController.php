<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\AdminHelpRequest;
use App\Services\ApiListing;
use App\Services\Attendance\HelpRequestDecision;
use Exception;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Validator;
use Illuminate\Validation\ValidationException;

class HelpController extends Controller
{
    public function index(Request $request)
    {
        try {
            $user = $request->user();
            $query = AdminHelpRequest::query();

            if ($user->role !== 'admin') {
                $query->where('user_id', $user->id);
            }

            $requests = ApiListing::get($query->orderBy('created_at', 'desc'), $request);

            return response()->json([
                'ok' => true,
                'message' => 'Berhasil mengambil data bantuan.',
                ...$requests,
            ]);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal mengambil data bantuan.',
            ], 500);
        }
    }

    public function show(Request $request, $id)
    {
        try {
            $helpRequest = AdminHelpRequest::find($id);

            if (! $helpRequest) {
                return response()->json(['ok' => false, 'message' => 'Data bantuan tidak ditemukan.'], 404);
            }

            if ($request->user()->role !== 'admin' && $helpRequest->user_id !== $request->user()->id) {
                return response()->json(['ok' => false, 'message' => 'Anda tidak memiliki akses (Unauthorized).'], 403);
            }

            return response()->json([
                'ok' => true,
                'message' => 'Berhasil mengambil detail data bantuan.',
                'data' => $helpRequest,
            ]);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal mengambil detail data bantuan.',
            ], 500);
        }
    }

    public function store(Request $request)
    {
        try {
            $rules = [
                'request_type' => 'required|in:past_attendance,late_attendance,bug_report',
            ];

            // Validation based on type
            if ($request->request_type === 'past_attendance') {
                $rules['tanggal'] = 'required|date';
                $rules['jenis_izin'] = 'required|in:izin,sakit';
                $rules['alasan_izin'] = 'required|string';
                $rules['bukti_izin'] = 'required|string'; // Base64
            } elseif ($request->request_type === 'late_attendance') {
                $rules['tanggal'] = 'required|date';
                $rules['jam_masuk'] = 'required';
                $rules['attendance_type'] = 'required|in:wfo,wfa,overtime';
                $rules['bukti_presensi'] = 'required|string'; // Base64 or screenshot
            } elseif ($request->request_type === 'bug_report') {
                $rules['bug_description'] = 'required|string';
            }

            $validator = Validator::make($request->all(), $rules, [
                'request_type.required' => 'Tipe request wajib diisi.',
                'tanggal.required' => 'Tanggal wajib diisi.',
                'jenis_izin.required' => 'Jenis izin wajib diisi.',
                'alasan_izin.required' => 'Alasan izin wajib diisi.',
                'bukti_izin.required' => 'Bukti izin wajib dilampirkan.',
                'jam_masuk.required' => 'Jam masuk wajib diisi.',
                'attendance_type.required' => 'Tipe presensi wajib diisi.',
                'bukti_presensi.required' => 'Bukti presensi wajib dilampirkan.',
                'bug_description.required' => 'Deskripsi bug wajib diisi.',
            ]);

            if ($validator->fails()) {
                return response()->json([
                    'ok' => false,
                    'message' => 'Validasi gagal. Silakan lengkapi data Anda.',
                    'errors' => $validator->errors(),
                ], 400);
            }

            $user = $request->user();
            $data = $request->all();
            $data['user_id'] = $user->id;
            $data['status'] = 'pending';

            $helpRequest = AdminHelpRequest::create($data);

            return response()->json([
                'ok' => true,
                'message' => 'Permintaan bantuan berhasil dikirim.',
                'data' => $helpRequest,
            ], 201);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal mengirim permintaan bantuan.',
            ], 500);
        }
    }

    public function update(Request $request, $id)
    {
        try {
            $helpRequest = AdminHelpRequest::find($id);

            if (! $helpRequest) {
                return response()->json(['ok' => false, 'message' => 'Data bantuan tidak ditemukan.'], 404);
            }

            if ($request->user()->role !== 'admin' && $helpRequest->user_id !== $request->user()->id) {
                return response()->json(['ok' => false, 'message' => 'Anda tidak memiliki akses (Unauthorized).'], 403);
            }

            if ($helpRequest->status !== 'pending' && $request->user()->role !== 'admin') {
                return response()->json(['ok' => false, 'message' => 'Request yang sudah diproses tidak dapat diubah.'], 400);
            }

            // Status hanya lewat updateStatus() agar persetujuan selalu tercatat ke presensi.
            $helpRequest->update($request->except(['status', 'admin_note', 'user_id']));

            return response()->json([
                'ok' => true,
                'message' => 'Permintaan bantuan berhasil diperbarui.',
                'data' => $helpRequest,
            ]);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal memperbarui permintaan bantuan.',
            ], 500);
        }
    }

    public function destroy(Request $request, $id)
    {
        try {
            $helpRequest = AdminHelpRequest::find($id);

            if (! $helpRequest) {
                return response()->json(['ok' => false, 'message' => 'Data bantuan tidak ditemukan.'], 404);
            }

            if ($request->user()->role !== 'admin' && $helpRequest->user_id !== $request->user()->id) {
                return response()->json(['ok' => false, 'message' => 'Anda tidak memiliki akses (Unauthorized).'], 403);
            }

            $helpRequest->delete();

            return response()->json([
                'ok' => true,
                'message' => 'Data bantuan berhasil dihapus.',
            ]);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal menghapus data bantuan.',
            ], 500);
        }
    }

    public function updateStatus(Request $request, $id)
    {
        try {
            if ($request->user()->role !== 'admin') {
                return response()->json(['ok' => false, 'message' => 'Hanya admin yang dapat memperbarui status bantuan.'], 403);
            }

            $validator = Validator::make($request->all(), [
                'status' => 'required|in:pending,solved,disapproved,approved',
                'admin_note' => 'nullable|string',
            ]);

            if ($validator->fails()) {
                return response()->json([
                    'ok' => false,
                    'message' => 'Validasi gagal.',
                    'errors' => $validator->errors(),
                ], 400);
            }

            if (! app(HelpRequestDecision::class)->decide((int) $id, $request->status, $request->admin_note)) {
                return response()->json(['ok' => false, 'message' => 'Permintaan tidak ditemukan.'], 404);
            }

            return response()->json([
                'ok' => true,
                'message' => 'Status bantuan berhasil diperbarui.',
                'data' => AdminHelpRequest::find($id),
            ]);
        } catch (Exception $e) {
            if ($e instanceof ValidationException) {
                throw $e;
            }
            report($e);

            return response()->json([
                'ok' => false,
                'message' => 'Gagal memperbarui status bantuan.',
            ], 500);
        }
    }
}
