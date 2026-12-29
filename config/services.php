<?php

return [
    'observability' => [
        'url' => env('OBSERVABILITY_PORTAL_URL'),
        'key' => env('OBSERVABILITY_INGEST_KEY'),
    ],

    /*
    |--------------------------------------------------------------------------
    | Third Party Services
    |--------------------------------------------------------------------------
    |
    | This file is for storing the credentials for third party services such
    | as Mailgun, Postmark, AWS and more. This file provides the de facto
    | location for this type of information, allowing packages to have
    | a conventional file to locate the various service credentials.
    |
    */

    'postmark' => [
        'token' => env('POSTMARK_TOKEN'),
    ],

    'ses' => [
        'key' => env('AWS_ACCESS_KEY_ID'),
        'secret' => env('AWS_SECRET_ACCESS_KEY'),
        'region' => env('AWS_DEFAULT_REGION', 'us-east-1'),
    ],

    'resend' => [
        'key' => env('RESEND_KEY'),
    ],

    // Kunci untuk aplikasi Social Credit (header X-Integration-Key). Kosong = integrasi nonaktif.
    'socialcredit' => [
        'key' => env('INTEGRATION_API_KEY'),
    ],

    // Sumber daftar startup untuk menu Kelola Startup.
    'portal' => [
        'url' => env('PORTAL_URL', 'https://portal.kolab.top'),
    ],

    // CDN Kroombox untuk foto presensi & bukti izin. `enabled` baru dinyalakan
    // setelah hotlink protection terbukti menolak akses tanpa signature.
    'kroombox' => [
        'url' => env('KROOMBOX_URL', 'https://api-cdn.kroombox.com'),
        'key' => env('KROOMBOX_API_KEY'),
        'project' => env('KROOMBOX_PROJECT_ID'),
        'enabled' => (bool) env('KROOMBOX_OFFLOAD_ENABLED', false),
        // Jeda antar request media:offload-kroombox. 1000 ms = 60 RPM; kuota nyata < 600 RPM (sering 429).
        'delay_ms' => (int) env('KROOMBOX_DELAY_MS', 1000),
    ],

    'slack' => [
        'notifications' => [
            'bot_user_oauth_token' => env('SLACK_BOT_USER_OAUTH_TOKEN'),
            'channel' => env('SLACK_BOT_USER_DEFAULT_CHANNEL'),
        ],
    ],

];
