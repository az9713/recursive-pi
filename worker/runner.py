import base64, json, os, pathlib, signal, subprocess, sys, tempfile, time

ROOT = pathlib.Path('/workspace')
MAX_FILE = 1048576
MAX_TOTAL = 4194304
MAX_FILES = 256
MAX_OUTPUT = 32768

def path_for(name):
    if not isinstance(name, str) or not name or '\x00' in name or '\\' in name:
        raise ValueError('invalid path')
    p = pathlib.PurePosixPath(name)
    if p.is_absolute() or any(x in ('..', '.') for x in p.parts):
        raise ValueError('invalid path')
    target = ROOT.joinpath(*p.parts)
    if not target.resolve().is_relative_to(ROOT):
        raise ValueError('path escapes workspace')
    return target

def snapshot():
    result = {}; total = 0
    for base, dirs, files in os.walk(ROOT, followlinks=False):
        for name in dirs + files:
            p = pathlib.Path(base) / name
            if p.is_symlink(): raise ValueError('snapshot contains symbolic link')
            if not (p.is_dir() or p.is_file()): raise ValueError('snapshot contains special file')
        for name in files:
            p = pathlib.Path(base) / name
            with p.open('rb') as f:
                data = f.read(MAX_FILE + 1)
            if len(data) > MAX_FILE: raise ValueError('snapshot file too large')
            total += len(data)
            if total > MAX_TOTAL or len(result) >= MAX_FILES: raise ValueError('snapshot too large')
            result[p.relative_to(ROOT).as_posix()] = base64.b64encode(data).decode()
    return result

def execute(req):
    op = req['op']
    if op == 'seed':
        total = 0
        for name, encoded in req['files'].items():
            p = path_for(name); data = base64.b64decode(encoded, validate=True)
            total += len(data)
            if len(data) > MAX_FILE or total > MAX_TOTAL: raise ValueError('fixture too large')
            p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        return {'ok': True}
    if op == 'snapshot': return {'ok': True, 'files': snapshot()}
    if op == 'read':
        with path_for(req['path']).open('rb') as f: data = f.read(MAX_FILE + 1)
        if len(data) > MAX_FILE: raise ValueError('file too large')
        return {'ok': True, 'data': base64.b64encode(data).decode()}
    if op == 'write':
        p = path_for(req['path']); data = base64.b64decode(req['data'], validate=True)
        if len(data) > MAX_FILE: raise ValueError('file too large')
        p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(data)
        return {'ok': True}
    if op in ('shell', 'python'):
        command = ['/bin/sh', '-c', req['command']] if op == 'shell' else ['python', '-I', '-c', req['source']]
        # Output goes to bounded tmpfs files rather than memory-backed pipes.
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
            p = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=out, stderr=err,
                env={'PATH':'/usr/local/bin:/usr/bin:/bin', 'HOME':'/tmp', 'LANG':'C.UTF-8'},
                start_new_session=True, user=1000, group=1000, extra_groups=[])
            timed_out = False
            try:
                p.communicate(req.get('stdin', '').encode(), timeout=req['timeout'])
            except subprocess.TimeoutExpired:
                timed_out = True
            finally:
                # Kill all descendants in this container, including detached background jobs.
                for _ in range(3):
                    found = False
                    for entry in os.scandir('/proc'):
                        if not entry.name.isdigit(): continue
                        try:
                            status = pathlib.Path(entry.path, 'status').read_text()
                            uid_line = next(x for x in status.splitlines() if x.startswith('Uid:'))
                            if int(uid_line.split()[1]) == 1000:
                                os.kill(int(entry.name), signal.SIGKILL); found = True
                        except (OSError, StopIteration, ValueError): pass
                    if not found: break
                    time.sleep(.02)
                p.wait()
            out.seek(0); stdout = out.read(MAX_OUTPUT + 1)
            err.seek(0); stderr = err.read(MAX_OUTPUT + 1)
            return {'ok': not timed_out and p.returncode == 0, 'exitCode': p.returncode,
                'timedOut': timed_out, 'stdout': stdout[:MAX_OUTPUT].decode('utf-8', 'replace'),
                'stderr': stderr[:MAX_OUTPUT].decode('utf-8', 'replace'),
                'truncated': len(stdout) > MAX_OUTPUT or len(stderr) > MAX_OUTPUT}
    raise ValueError('unknown operation')

try:
    request = json.load(sys.stdin)
    response = execute(request)
except Exception as exc:
    response = {'ok': False, 'error': str(exc)[:1024]}
print(json.dumps(response, separators=(',', ':')))
