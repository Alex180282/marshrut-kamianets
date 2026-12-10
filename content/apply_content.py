"""Вносить тексти аудіогіда, нові описи й англійські переклади в ../data/sights.json."""
import json, os
here = os.path.dirname(os.path.abspath(__file__))
ns = {}
for f in ('audio_uk.py', 'desc_uk.py', 'en.py', 'new_sights.py', 'photos.py', 'coords.py'):
    exec(open(os.path.join(here, f), encoding='utf-8').read(), ns)
path = os.path.join(here, '..', 'data', 'sights.json')
data = json.load(open(path, encoding='utf-8'))
ids = {s['id'] for s in data['sights']}
for n in ns['NEW_SIGHTS']:
    if n['id'] not in ids: data['sights'].append(dict(n))
    else: data['sights'] = [dict(n) if s['id'] == n['id'] else s for s in data['sights']]
for s in data['sights']:
    i = s['id']
    if i in ns['DESC_UK']: s['description'] = ns['DESC_UK'][i]
    if i in ns['AUDIO_UK']: s['audioText'] = ns['AUDIO_UK'][i]
    if i in ns['EN']:
        s['name_en'], s['description_en'], s['audioText_en'] = ns['EN'][i]
from urllib.parse import quote
for s in data['sights']:
    c = ns['COORDS'].get(s['id'])
    if c: s['lat'], s['lon'], s['accuracy'] = c
for s in data['sights']:
    ph = ns['PHOTOS'].get(s['id'])
    if ph and not s.get('photo'):
        f = ph[0].replace(' ', '_')
        s['photo'] = 'https://commons.wikimedia.org/wiki/Special:FilePath/' + quote(f) + '?width=900'
        s['photoPage'] = 'https://commons.wikimedia.org/wiki/File:' + quote(f)
        s['photoAuthor'], s['photoLicense'] = ph[1], ph[2]
    lp = ns.get('LOCAL_PHOTOS', {}).get(s['id'])
    if lp:
        s['photo'], s['photoPage'], s['photoAuthor'], s['photoLicense'] = lp[0], '', lp[1], lp[2]
# Правки після незалежної перевірки (fixes.py) і після вичитки автором (author_review.py):
# (id, поле, було, стало). Порожнє «було» – повна заміна поля.
byid = {s['id']: s for s in data['sights']}
bad = []
sets = []
for fname, var in (('fixes.py', 'FIXES'), ('author_review.py', 'AUTHOR_FIXES')):
    if os.path.exists(os.path.join(here, fname)):
        fx = {}
        exec(open(os.path.join(here, fname), encoding='utf-8').read(), fx)
        sets.append((fname, fx[var]))
# Поля, які автор замінив повністю, старі правки вже не чіпають.
replaced = {(i, f) for fname, rows in sets if fname == 'author_review.py' for i, f, old, new in rows if old == ''}
for fname, rows in sets:
    for i, field, old, new in rows:
        if fname == 'fixes.py' and (i, field) in replaced:
            continue
        s = byid[i]
        cur = s.get(field, '')
        if old == '':
            s[field] = new
        elif new and old in new and new in cur:
            pass  # правка, що дописує текст, уже застосована: не дублюємо її при повторному запуску
        elif old in cur:
            s[field] = cur.replace(old, new, 1)
        elif new == '' or new in cur:
            pass  # уже застосовано раніше
        else:
            bad.append((fname, i, field, old[:50]))
if bad: print('FIXES NOT APPLIED:', bad)
missing = [s['id'] for s in data['sights'] if not s.get('audioText') or not s.get('name_en')]
json.dump(data, open(path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('sights', len(data['sights']), 'missing', missing)
