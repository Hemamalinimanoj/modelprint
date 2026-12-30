# Qube3D slicer service: model file vaangi, Bambu Studio la slice panni, adhe time-a thirumba anuppum
import hashlib, json, os, re, subprocess, tempfile, threading, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

APP = os.environ.get('BAMBU_DIR', '/opt/qube3d-slicer/squashfs-root')
PROFILES = os.environ.get('PROFILES', '/opt/qube3d-slicer/profiles')
KEY = os.environ['SLICER_KEY']
MAX = 100 * 1024 * 1024
lock, cache = threading.Lock(), {}

def slice_model(data, ext, quality, infill, material, support=0):
    with tempfile.TemporaryDirectory() as d:
        model = f'{d}/model.{ext}'
        open(model, 'wb').write(data)
        p = json.load(open(f'{PROFILES}/process_{quality}.json'))
        p['sparse_infill_density'] = f'{infill}%'
        if infill == 100: p['sparse_infill_pattern'] = 'zig-zag'
        p['enable_support'] = str(support)
        if support: p['support_type'] = 'tree(auto)'
        p['curr_bed_type'] = 'Textured PEI Plate'
        json.dump(p, open(f'{d}/process.json', 'w'))
        env = dict(os.environ, LD_LIBRARY_PATH=APP + '/bin', HOME=d)
        subprocess.run(['xvfb-run', '-a', APP + '/bin/bambu-studio',
                        '--load-settings', f'{PROFILES}/machine.json;{d}/process.json',
                        '--load-filaments', f'{PROFILES}/filament_{material}.json',
                        '--curr-bed-type', 'Textured PEI Plate', '--slice', '0', '--arrange', '1',
                        '--outputdir', d, '--export-3mf', 'out.3mf', model],
                       env=env, capture_output=True, timeout=570)
        info = zipfile.ZipFile(f'{d}/out.3mf').read('Metadata/slice_info.config').decode()
        return {'seconds': int(re.search(r'"prediction" value="(\d+)"', info)[1]),
                'grams': float(re.search(r'"weight" value="([\d.]+)"', info)[1])}

class Handler(BaseHTTPRequestHandler):
    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != '/slice' or self.headers.get('X-Key') != KEY:
            return self.reply(403, {'error': 'forbidden'})
        a = {k: v[0] for k, v in parse_qs(u.query).items()}
        ext, q, m, inf = a.get('ext'), a.get('quality'), a.get('material'), a.get('infill', '')
        sup = a.get('support', '0')
        n = int(self.headers.get('Content-Length') or 0)
        if ext not in ('stl', 'obj') or q not in ('0.12', '0.20', '0.28') or m not in ('PLA', 'PLA-CF', 'PETG', 'ABS', 'TPU') \
                or inf not in ('20', '50', '70', '100') or sup not in ('0', '1') or not 0 < n <= MAX:
            return self.reply(400, {'error': 'bad request'})
        data = self.rfile.read(n)
        k = (hashlib.sha256(data).hexdigest(), q, m, inf, sup)
        try:
            with lock:  # oru neram oru slice dhaan
                if k not in cache: cache[k] = slice_model(data, ext, q, int(inf), m, int(sup))
            self.reply(200, cache[k])
        except Exception as e:
            print('slice failed:', e, flush=True)
            self.reply(422, {'error': 'Bambu Studio could not slice this model'})

ThreadingHTTPServer(('0.0.0.0', int(os.environ.get('PORT', 8090))), Handler).serve_forever()
