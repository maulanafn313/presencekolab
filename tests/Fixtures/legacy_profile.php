<?php

// Isolated fixture for update_my_profile: argv = role, json-encoded POST.
require dirname(__DIR__, 2).'/vendor/autoload.php';
require dirname(__DIR__, 2).'/app/Legacy/image_helper.php';

$_SESSION = ['user' => ['id' => 1, 'role' => $argv[1]]];
$_REQUEST = ['ajax' => 'update_my_profile'];
$_GET = [];
$_SERVER['REQUEST_METHOD'] = 'POST';
$_POST = json_decode($argv[2], true);
$pdo = new PDO('sqlite::memory:');
$pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
$pdo->exec('CREATE TABLE users (id INTEGER, role TEXT, nim TEXT, nama TEXT, prodi TEXT, email TEXT, foto_base64 TEXT, face_embedding_128 TEXT, face_landmarks TEXT)');
$pdo->exec("INSERT INTO users VALUES (1, 'pegawai', '111', 'Lama', 'TI', 'a@x.id', 'old.jpg', 'original', NULL), (2, 'pegawai', '222', 'B', 'SI', 'b@x.id', NULL, NULL, NULL)");

function isAdmin(): bool
{
    return ($_SESSION['user']['role'] ?? null) === 'admin';
}

function jsonResponse($data, $status = 200): never
{
    global $pdo;
    echo json_encode([
        'status' => $status,
        'body' => $data,
        'user' => $pdo->query('SELECT nim, nama, email, foto_base64, face_embedding_128 FROM users WHERE id=1')->fetch(),
    ], JSON_THROW_ON_ERROR);
    exit;
}

require dirname(__DIR__, 2).'/app/Legacy/ajax_handler.php';
