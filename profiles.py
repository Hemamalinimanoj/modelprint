# Bambu Studio profile files-a flatten panni (inherits illaama) profiles/ la ezhudhum
import json, glob, os, sys
APP, OUT, PRINTER = sys.argv[1], sys.argv[2], sys.argv[3]
ROOT = APP + '/resources/profiles/BBL'
idx = {(f[len(ROOT)+1:].split('/')[0], os.path.basename(f)[:-5]): f for f in glob.glob(ROOT + '/*/**/*.json', recursive=True)}
def load(kind, name):
    d = json.load(open(idx[(kind, name)])); out = load(kind, d['inherits']) if d.get('inherits') else {}
    for inc in d.get('include', []):
        out.update({k: v for k, v in load(kind, inc).items() if k not in ('name', 'type', 'inherits')})
    out.update(d); return out
def save(kind, name, file):
    d = load(kind, name); d.pop('inherits', None); d.pop('include', None); d['from'] = 'system'
    json.dump(d, open(f'{OUT}/{file}.json', 'w'))
os.makedirs(OUT, exist_ok=True)
save('machine', PRINTER, 'machine')
for q, n in [('0.12', '0.12mm Fine @BBL X1C'), ('0.20', '0.20mm Standard @BBL X1C'), ('0.28', '0.28mm Extra Draft @BBL X1C')]:
    save('process', n, 'process_' + q)
for m, n in [('PLA', 'Bambu PLA Basic'), ('PLA-CF', 'Bambu PLA-CF'), ('PETG', 'Bambu PETG Basic'), ('ABS', 'Bambu ABS'), ('TPU', 'Generic TPU')]:
    save('filament', n + ' @BBL X1C' if ('filament', n + ' @BBL X1C') in idx else n, 'filament_' + m)
