<?php
require __DIR__ . '/../lib.php'; require __DIR__ . '/layout.php'; start(); need_admin();
$id = (int)($_GET['id'] ?? 0);
$o = q('SELECT * FROM orders WHERE id=?', [$id])->fetch();
if (!$o) { http_response_code(404); exit('Order not found'); }
function done_subject(array $o): string { return "Your Qube3D order {$o['code']} has been shipped"; }
function done_message(array $o): string {
    return "Hi " . ($o['name'] ?: 'there') . ",\n\nYour order has been shipped.\nOrder ID: {$o['code']}\n"
        . ($o['courier'] ? "\nCourier: {$o['courier']}" : '') . ($o['tracking_no'] ? "\nTracking number: {$o['tracking_no']}" : '')
        . ($o['tracking_url'] ? "\nTrack here: {$o['tracking_url']}" : '') . "\n\nThank you,\nQube3D Technologies LLP";
}
function mail_customer(array $o, string $subject, string $body): bool {
    $cfg = require __DIR__ . '/../config.php';
    $from = $cfg['mail_from'] ?? '';
    $subject = str_replace(["\r", "\n"], ' ', $subject);
    $ok = filter_var($o['email'], FILTER_VALIDATE_EMAIL) && filter_var($from, FILTER_VALIDATE_EMAIL) && $subject !== '' && $body !== ''
        && @mail($o['email'], mb_encode_mimeheader($subject, 'UTF-8'), $body,
            "From: Qube3D <$from>\r\nReply-To: $from\r\nBcc: $from\r\nContent-Type: text/plain; charset=UTF-8");
    if ($ok) q('UPDATE orders SET mailed_at=? WHERE id=?', [date('Y-m-d H:i:s'), $o['id']]);
    return (bool)$ok;
}
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    csrf_check();
    $post = fn($k, $n) => mb_substr(trim((string)($_POST[$k] ?? '')), 0, $n);
    $flag = 'saved';
    if (($_POST['do'] ?? '') === 'email') {
        $ok = $o['status'] === 'Shipped' && mail_customer($o, $post('subject', 150), $post('message', 3000));
        $flag = $ok ? 'sent' : 'mailfail';
    } else {
        $s = $_POST['status'] ?? ''; $pay = (string)($_POST['pay_status'] ?? '');
        if (in_array($s, STATUSES, true) && isset(PAY[$pay])) {
            $url = $post('tracking_url', 300);
            if (!preg_match('#^https?://#i', $url)) $url = '';
            q('UPDATE orders SET status=?, pay_status=?, pay_ref=?, courier=?, tracking_no=?, tracking_url=? WHERE id=?',
              [$s, $pay, $post('pay_ref', 100), $post('courier', 100), $post('tracking_no', 100), $url, $id]);
            if ($s !== $o['status']) q('INSERT INTO history(order_id,status,at) VALUES(?,?,?)', [$id, $s, date('Y-m-d H:i:s')]);
            // status Shipped aana udane customer-ku thaana email pogum (oru thadava mattum)
            if ($s === 'Shipped' && $o['status'] !== 'Shipped' && !$o['mailed_at']) {
                $new = q('SELECT * FROM orders WHERE id=?', [$id])->fetch();
                $flag = mail_customer($new, done_subject($new), done_message($new)) ? 'sent' : 'mailfail';
            }
        }
    }
    header("Location: order.php?id=$id&$flag=1"); exit;
}
// same colours and quality names as the quote page
const COLOURS = ['Black'=>'#111827','White'=>'#f8fafc','Grey'=>'#9ca3af','Red'=>'#dc2626','Blue'=>'#2563eb','Green'=>'#16a34a','Yellow'=>'#facc15','Orange'=>'#f97316','Matte Grey'=>'#6b7280'];
// spec: "FDM, PLA, Black, layer 0.20, infill 20%, qty 1, price 250.00" (old orders have no price)
function spec_parts(string $spec): ?array {
    if (!preg_match('/^([^,]+), ([^,]+), ([^,]+), layer ([^,]+), infill ([^,]+), qty (\d+)(?:, support (yes|no))?(?:, price ([\d.]+))?$/', $spec, $m)) return null;
    $infill = rtrim($m[5], '%');
    return ['tech' => $m[1], 'material' => $m[2], 'colour' => $m[3],
        'quality' => ['0.28' => 'Draft', '0.20' => 'Standard', '0.12' => 'High', 'mjf' => 'Default'][$m[4]] ?? $m[4],
        'infill' => (is_numeric($infill) ? "$infill%" : ucfirst($infill)) . (($m[7] ?? '') === 'yes' ? ' + support' : ''), 'qty' => $m[6], 'price' => $m[8] ?? ''];
}
// puthu orders: "Label: value" lines. Pazhaya orders: ore line address
function address_fields(array $o, string $key): array {
    $out = array_fill_keys(['Full name', 'Company name', 'Phone number', 'Email ID', 'Address', 'City', 'State', 'PIN code'], '');
    $raw = (string)$o[$key];
    if (str_starts_with($raw, 'Full name:')) {
        foreach (explode("\n", $raw) as $line) {
            [$k, $v] = array_pad(explode(':', $line, 2), 2, '');
            if (isset($out[$k])) $out[$k] = trim($v);
        }
        return $out;
    }
    if ($o['shipping'] === $o['billing']) {
        $out = ['Full name' => $o['name'], 'Company name' => $o['company'], 'Phone number' => $o['phone'], 'Email ID' => $o['email']] + $out;
    }
    $out['Address'] = $raw;
    return $out;
}
$files = q('SELECT * FROM files WHERE order_id=?', [$id])->fetchAll();
$hist = q('SELECT * FROM history WHERE order_id=? ORDER BY id', [$id])->fetchAll();
$back = $o['pay_status'] === 'Paid' ? 'orders' : 'uploads';
top($o['code'], $back); ?>
<p><a href="<?= $back ?>.php">← Back to <?= $back ?></a></p><h1><?= h($o['code']) ?> <?= tag($o['status']) ?></h1>
<?php if (isset($_GET['saved'])): ?><p class="msg">Saved.</p><?php endif ?>
<?php if (isset($_GET['sent'])): ?><p class="msg">Email sent to the customer.</p><?php endif ?>
<?php if (isset($_GET['mailfail'])): ?><p class="msg">Order updated, but the email was not sent. Check mail_from in config.php and your hosting email, then use Send email below.</p><?php endif ?>
<div class="split"><div>
<?php foreach (['shipping' => 'Shipping address', 'billing' => 'Billing address'] as $key => $title): $n = $key === 'shipping' ? 1 : 2; ?>
<section class="panel"><h2><span class="n n<?= $n ?>"><?= $n ?></span><?= $title ?></h2>
<?php if ($key === 'billing' && $o['billing'] === $o['shipping']): ?><p class="same">Same as shipping address</p><?php endif ?>
<div class="fields"><?php foreach (address_fields($o, $key) as $label => $v): ?><div<?= $label === 'Address' ? ' class="wide"' : '' ?>><span><?= h($label) ?></span><p><?= h($v ?: '–') ?></p></div><?php endforeach ?>
<?php if ($key === 'billing'): ?><div><span>GST number</span><p><?= h($o['gst'] ?: '–') ?></p></div><?php endif ?></div></section>
<?php endforeach ?></div>
<section class="panel"><h2>Status and tracking</h2><p><strong>₹<?= number_format($o['total'], 2) ?></strong> (website estimate, verify before collecting)</p>
<form method="post"><?= csrf_field() ?><label>Order status<select name="status">
<?php if (!in_array($o['status'], STATUSES, true)): ?><option value="" selected><?= h($o['status']) ?> (choose new status)</option><?php endif ?>
<?php foreach (STATUSES as $v): ?><option value="<?= h($v) ?>"<?= $v === $o['status'] ? ' selected' : '' ?>><?= h(status_label($v)) ?></option><?php endforeach ?></select></label>
<label>Payment status<select name="pay_status"><?php foreach (PAY as $v => $l): ?><option value="<?= h($v) ?>"<?= $v === $o['pay_status'] ? ' selected' : '' ?>><?= h($l) ?></option><?php endforeach ?></select></label>
<label>Payment reference (UPI / transaction ID)<input name="pay_ref" value="<?= h($o['pay_ref']) ?>"></label>
<label>Courier name<input name="courier" value="<?= h($o['courier']) ?>"></label>
<label>Tracking number<input name="tracking_no" value="<?= h($o['tracking_no']) ?>"></label>
<label>Tracking link<input name="tracking_url" type="url" value="<?= h($o['tracking_url']) ?>" placeholder="https://"></label><button>Update order</button></form>
<h2>History</h2><?php foreach ($hist as $x): ?><p><?= tag($x['status']) ?> <?= h(date('d M Y, h:i A', strtotime($x['at']))) ?></p><?php endforeach ?></section></div>
<section class="panel"><h2><span class="n n3">3</span>Customise your print</h2><div class="scroll"><table><tr><th>File name</th><th>Tech</th><th>Material</th><th>Colour</th><th>Quality</th><th>Infill</th><th>Qty</th><th>Price (excl. GST)</th><th>Size</th><th></th></tr>
<?php foreach ($files as $x): $d = spec_parts((string)$x['spec']); ?><tr><td><?= h($x['name']) ?></td>
<?php if ($d): ?><td><?= h($d['tech']) ?></td><td><?= h($d['material']) ?></td><td><i class="cdot" style="background:<?= COLOURS[$d['colour']] ?? '#fff' ?>"></i><?= h($d['colour']) ?></td><td><?= h($d['quality']) ?></td><td><?= h($d['infill']) ?></td><td><?= h($d['qty']) ?></td><td><?= $d['price'] === '' ? '–' : '₹' . number_format((float)$d['price'], 2) ?></td>
<?php else: ?><td colspan="7"><?= h($x['spec']) ?></td><?php endif ?>
<td><?= number_format($x['size'] / 1048576, 2) ?> MB</td><td><a href="download.php?id=<?= (int)$x['id'] ?>">Download</a></td></tr><?php endforeach ?></table></div>
<p><strong>Order notes:</strong> <?= h($o['notes'] ?: '–') ?></p></section>
<?php if ($o['status'] === 'Shipped'): ?><section class="panel"><h2>Email the customer</h2>
<p>To: <strong><?= h($o['email']) ?></strong><?php if ($o['mailed_at']): ?> · Last sent <?= h(date('d M Y, h:i A', strtotime($o['mailed_at']))) ?><?php endif ?></p>
<form method="post"><?= csrf_field() ?><input type="hidden" name="do" value="email">
<label>Subject<input name="subject" value="<?= h(done_subject($o)) ?>" required></label>
<label>Message<textarea name="message" rows="10" required><?= h(done_message($o)) ?></textarea></label><button>Send email</button></form></section><?php else: ?><p class="msg">When you set the status to Order shipped, the customer is emailed automatically.</p><?php endif ?>
<?php bottom();
