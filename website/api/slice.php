<?php
// Browser -> idhu -> Bambu Studio slicer server (key browser-ku theriyaadhu)
require __DIR__ . '/../lib.php'; start();
header('Content-Type: application/json');
function fail(string $m, int $c = 400): void { http_response_code($c); echo json_encode(['error' => $m]); exit; }
if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail('POST only', 405);
$cfg = require __DIR__ . '/../config.php';
if (empty($cfg['slicer_url']) || empty($cfg['slicer_key'])) fail('Slicer not configured', 503);
if (limited('slice', 200, 3600)) fail('Too many requests.', 429);
session_write_close();
set_time_limit(600);
$data = file_get_contents('php://input');
if ($data === '' || strlen($data) > 100 * 1024 * 1024) fail('Bad file size');
$qs = http_build_query(array_intersect_key($_GET, array_flip(['ext', 'quality', 'material', 'infill', 'support'])));
$ch = curl_init(rtrim($cfg['slicer_url'], '/') . '/slice?' . $qs);
curl_setopt_array($ch, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $data, CURLOPT_RETURNTRANSFER => true,
    CURLOPT_CONNECTTIMEOUT => 90, CURLOPT_TIMEOUT => 590,
    CURLOPT_HTTPHEADER => ['X-Key: ' . $cfg['slicer_key'], 'Content-Type: application/octet-stream', 'Expect:']]);
$res = curl_exec($ch);
$code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
if ($res === false || $code !== 200) { error_log("slicer $code " . curl_error($ch)); fail('Slicer unavailable', 502); }
echo $res;
