# Qube3D slicer service: model file vaangi, Bambu Studio la slice panni, adhe time-a thirumba anuppum
import hashlib, json, os, re, subprocess, tempfile, threading, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

APP = os.environ.get('BAMBU_DIR', '/opt/qube3d-slicer/squashfs-root')
PROFILES = os.environ.get('PROFILES', '/opt/qube3d-slicer/profiles')
KEY = os.environ['SLICER_KEY']
MAX = 100 * 1024 * 1024
lock, cache = threading.Lock(), {}

def slice_model(data, ext, quality, infill, material):
    with tempfile.TemporaryDirectory() as d:
        model = f'{d}/model.{ext}'
        with open(model, 'wb') as f:
            f.write(data)
        with open(f'{PROFILES}/process_{quality}.json') as f:
            p = json.load(f)
        p['sparse_infill_density'] = f'{infill}%'
        if infill == 100: p['sparse_infill_pattern'] = 'zig-zag'
        p['curr_bed_type'] = 'Textured PEI Plate'
        with open(f'{d}/process.json', 'w') as f:
            json.dump(p, f)
        env = dict(os.environ, LD_LIBRARY_PATH=APP + '/bin', HOME=d)
        subprocess.run(['xvfb-run', '-a', APP + '/bin/bambu-studio',
                        '--load-settings', f'{PROFILES}/machine.json;{d}/process.json',
                        '--load-filaments', f'{PROFILES}/filament_{material}.json',
                        '--curr-bed-type', 'Textured PEI Plate', '--slice', '0',
                        '--outputdir', d, '--export-3mf', 'out.3mf', model],
                       env=env, capture_output=True, timeout=570)
        with zipfile.ZipFile(f'{d}/out.3mf') as z:
            info = z.read('Metadata/slice_info.config').decode()
        return {'seconds': int(re.search(r'"prediction" value="(\d+)"', info)[1]),
                'grams': float(re.search(r'"weight" value="([\d.]+)"', info)[1])}

class Handler(BaseHTTPRequestHandler):
    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_GET(self):
        self.reply(200, {'status': 'modelprint API is running'})

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != '/slice' or self.headers.get('X-Key') != KEY:
            return self.reply(403, {'error': 'forbidden'})
        a = {k: v[0] for k, v in parse_qs(u.query).items()}
        ext, q, m, inf = a.get('ext'), a.get('quality'), a.get('material'), a.get('infill', '')
        n = int(self.headers.get('Content-Length') or 0)
        if ext not in ('stl', 'obj') or q not in ('0.12', '0.20', '0.28') or m not in ('PLA', 'PLA-CF', 'PETG', 'ABS', 'TPU') \
                or inf not in ('20', '50', '70', '100') or not 0 < n <= MAX:
            return self.reply(400, {'error': 'bad request'})
        data = self.rfile.read(n)
        k = (hashlib.sha256(data).hexdigest(), q, m, inf)
        try:
            with lock:  # oru neram oru slice dhaan
                if k not in cache: cache[k] = slice_model(data, ext, q, int(inf), m)
            self.reply(200, cache[k])
        except Exception as e:
            print('slice failed:', repr(e), flush=True)
            self.reply(500, {'error': 'slice failed'})

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 8000))
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
  
