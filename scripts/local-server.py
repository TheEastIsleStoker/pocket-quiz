#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pocket Quiz V2.0 — 零依赖本地持久化服务（Python 3 标准库实现）

与 scripts/local-server.mjs 保持完全一致的接口与安全边界：
  - 仅监听 127.0.0.1，启动时生成 32 字节随机 hex token（secrets.token_hex(32)）。
  - 静态文件仅允许 /、/index.html、/assets/**、/banks/**，禁止 data/src/scripts/tests/
    node_modules/.git/package.json、点文件、路径穿越与符号链接逃逸。
  - /api/* 必须同时通过 Host、Origin（若存在）与 X-PQ-Token（hmac.compare_digest）校验。
  - data/progress.json 信封 { schemaVersion: 2, revision, updatedAt, data }：
    乐观并发（409）、损坏/未来版本保护（422，force 前备份）、临时文件 + fsync + os.replace 原子写入。
  - 用法：local-server.py [--port <number>] [--no-open] [--data-dir <path>]
  - --no-open 时输出单行：PQ_SERVER_READY {"url","port","token","dataFile"}
"""
import errno
import hmac
import json
import math
import os
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

if '__file__' in globals() and __file__ not in (None, '-', '<stdin>'):
    ROOT = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
else:
    ROOT = os.path.realpath(os.getcwd())

HOST = '127.0.0.1'
DEFAULT_PORT = 18923
SCHEMA_VERSION = 2
MAX_BODY = 25 * 1024 * 1024
MAX_SAFE_INT = 2 ** 53 - 1
TOKEN_HEX_CHARS = frozenset('0123456789abcdef')


def is_token_format(value):
    return isinstance(value, str) and len(value) == 64 and all(ch in TOKEN_HEX_CHARS for ch in value)

MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.map': 'application/json; charset=utf-8',
}


def parse_args(argv):
    options = {'port': None, 'open': True, 'data_dir': os.path.join(ROOT, 'data')}
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == '--no-open':
            options['open'] = False
            index += 1
            continue
        if arg == '--port' or arg.startswith('--port='):
            if arg == '--port':
                index += 1
                raw = argv[index] if index < len(argv) else None
            else:
                raw = arg[len('--port='):]
            if raw is None or not raw.isdigit():
                fail('--port 需要一个 0-65535 的整数端口')
            port = int(raw)
            if port < 0 or port > 65535:
                fail('--port 需要一个 0-65535 的整数端口')
            options['port'] = port
            index += 1
            continue
        if arg == '--data-dir' or arg.startswith('--data-dir='):
            if arg == '--data-dir':
                index += 1
                raw = argv[index] if index < len(argv) else None
            else:
                raw = arg[len('--data-dir='):]
            if not raw:
                fail('--data-dir 需要一个目录路径')
            options['data_dir'] = os.path.abspath(raw)
            index += 1
            continue
        fail('未知参数：' + arg)
    if os.environ.get('PQ_NO_OPEN'):
        options['open'] = False
    return options


def fail(message):
    sys.stderr.write(message + '\n')
    sys.exit(2)


def reject_constant(value):
    raise ValueError('invalid JSON constant: ' + value)


def parse_json_strict(text):
    return json.loads(text, parse_constant=reject_constant)


def is_plain_object(value):
    return isinstance(value, dict)


def is_finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except OverflowError:
        return False


def is_safe_revision(value):
    if not is_finite_number(value):
        return False
    if value < 0 or value > MAX_SAFE_INT:
        return False
    return value == int(value)


def is_valid_updated_at(value):
    if isinstance(value, str):
        return True
    return is_finite_number(value)


def read_disk(data_file):
    try:
        with open(data_file, 'r', encoding='utf-8') as handle:
            text = handle.read()
    except FileNotFoundError:
        return {'status': 'missing', 'revision': 0, 'updated_at': None, 'data': None}
    except OSError as error:
        return {'status': 'corrupt', 'revision': 0, 'updated_at': None, 'data': None,
                'error': '无法读取进度文件：' + str(error)}
    try:
        parsed = parse_json_strict(text)
    except Exception as error:
        return {'status': 'corrupt', 'revision': 0, 'updated_at': None, 'data': None,
                'error': '进度文件不是有效的 JSON：' + str(error)}
    revision = parsed.get('revision') if isinstance(parsed, dict) else None
    safe_revision = int(revision) if is_safe_revision(revision) else 0
    updated = parsed.get('updatedAt') if isinstance(parsed, dict) else None
    safe_updated = updated if is_valid_updated_at(updated) else None
    if not is_plain_object(parsed):
        return {'status': 'corrupt', 'revision': 0, 'updated_at': None, 'data': None,
                'error': '进度文件格式无效：根节点必须是对象'}
    schema = parsed.get('schemaVersion')
    if isinstance(schema, (int, float)) and not isinstance(schema, bool):
        if not math.isfinite(schema):
            return {'status': 'corrupt', 'revision': safe_revision, 'updated_at': safe_updated, 'data': None,
                    'error': '进度文件 schemaVersion 无效'}
        if schema > SCHEMA_VERSION:
            return {'status': 'unsupported_version', 'revision': safe_revision, 'updated_at': safe_updated, 'data': None,
                    'error': '不支持的进度文件版本 v%s（当前仅支持 v%d），已停止写入以保护原文件' % (schema, SCHEMA_VERSION)}
        if schema != SCHEMA_VERSION:
            return {'status': 'corrupt', 'revision': safe_revision, 'updated_at': safe_updated, 'data': None,
                    'error': '进度文件 schemaVersion 必须为 %d' % SCHEMA_VERSION}
    else:
        return {'status': 'corrupt', 'revision': safe_revision, 'updated_at': safe_updated, 'data': None,
                'error': '进度文件 schemaVersion 必须为 %d' % SCHEMA_VERSION}
    if not is_safe_revision(parsed.get('revision')):
        return {'status': 'corrupt', 'revision': 0, 'updated_at': safe_updated, 'data': None,
                'error': '进度文件 revision 必须是非负整数'}
    if not is_valid_updated_at(parsed.get('updatedAt')):
        return {'status': 'corrupt', 'revision': safe_revision, 'updated_at': None, 'data': None,
                'error': '进度文件 updatedAt 必须是字符串或数字'}
    if not is_plain_object(parsed.get('data')):
        return {'status': 'corrupt', 'revision': safe_revision, 'updated_at': safe_updated, 'data': None,
                'error': '进度文件 data 必须是对象'}
    return {'status': 'ok', 'revision': int(parsed['revision']), 'updated_at': parsed['updatedAt'], 'data': parsed['data']}


def backup_corrupt_file(data_file, status):
    stamp = str(int(time.time() * 1000))
    suffix = 'future' if status == 'unsupported_version' else 'corrupt'
    target = '%s.%s.%s' % (data_file, suffix, stamp)
    index = 1
    while os.path.exists(target):
        target = '%s.%s.%s-%d' % (data_file, suffix, stamp, index)
        index += 1
    try:
        with open(data_file, 'rb') as src, open(target, 'wb') as dst:
            shutil.copyfileobj(src, dst)
        return {'ok': True, 'target': target}
    except OSError as error:
        return {'ok': False, 'error': '无法备份原进度文件：' + str(error)}


def backup_prev_file(data_file):
    prev = data_file + '.prev'
    tmp = '%s.%d.%s.tmp' % (prev, os.getpid(), secrets.token_hex(6))
    try:
        with open(data_file, 'rb') as src:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as dst:
                shutil.copyfileobj(src, dst)
                dst.flush()
                os.fsync(dst.fileno())
        replace_with_retry(tmp, prev)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        # Rolling .prev copy is best-effort; the commit itself must still proceed atomically.


def iso_now():
    now = datetime.now(timezone.utc)
    return now.strftime('%Y-%m-%dT%H:%M:%S.') + ('%03d' % (now.microsecond // 1000)) + 'Z'


def replace_with_retry(src, dst):
    for attempt in range(5):
        try:
            os.replace(src, dst)
            return
        except OSError as error:
            if attempt < 4 and error.errno in (errno.EPERM, errno.EBUSY, errno.EACCES):
                time.sleep(0.01 * (attempt + 1))
                continue
            raise


def write_file_atomic_0600(target, text):
    directory = os.path.dirname(target) or '.'
    os.makedirs(directory, exist_ok=True)
    tmp = '%s.%d.%s.tmp' % (target, os.getpid(), secrets.token_hex(6))
    fd = None
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as handle:
            fd = None
            handle.write(text.encode('utf-8'))
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        replace_with_retry(tmp, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        try:
            dir_fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_session_file(session_file):
    try:
        with open(session_file, 'r', encoding='utf-8') as handle:
            parsed = json.load(handle)
    except Exception:
        return None
    if not isinstance(parsed, dict):
        return None
    token = parsed.get('token') if is_token_format(parsed.get('token')) else None
    port = parsed.get('port') if isinstance(parsed.get('port'), int) and not isinstance(parsed.get('port'), bool) and 0 < parsed.get('port') <= 65535 else None
    if token is None and port is None:
        return None
    return {'token': token, 'port': port}


def read_lock_file(lock_file):
    try:
        with open(lock_file, 'r', encoding='utf-8') as handle:
            parsed = json.load(handle)
    except Exception:
        return None
    return parsed if isinstance(parsed, dict) else None


def pid_alive(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def acquire_lock(data_dir, lock_file, token):
    os.makedirs(data_dir, exist_ok=True)
    started_at = iso_now()
    record = {'pid': os.getpid(), 'port': 0, 'token': token, 'startedAt': started_at}
    for attempt in range(5):
        try:
            fd = os.open(lock_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                handle.write(json.dumps(record, ensure_ascii=False, separators=(',', ':')))
                handle.flush()
                os.fsync(handle.fileno())
            return {'acquired': True, 'startedAt': started_at}
        except FileExistsError:
            existing = read_lock_file(lock_file)
            if existing is not None and pid_alive(existing.get('pid')):
                port_val = existing.get('port')
                if (not isinstance(port_val, int) or isinstance(port_val, bool) or port_val <= 0) and attempt < 4:
                    time.sleep(0.08)
                    continue
                return {'acquired': False, 'existing': existing}
            if existing is None:
                try:
                    if time.time() - os.path.getmtime(lock_file) < 2 and attempt < 4:
                        time.sleep(0.05)
                        continue
                except OSError:
                    continue
            try:
                os.unlink(lock_file)
            except FileNotFoundError:
                pass
    raise OSError('无法获取本地服务锁文件，请稍后重试。')


def release_lock(lock_file):
    try:
        os.unlink(lock_file)
    except OSError:
        pass


def write_atomic(data_dir, data_file, envelope):
    os.makedirs(data_dir, exist_ok=True)
    payload = json.dumps(envelope, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    tmp = '%s.%d.%s.tmp' % (data_file, os.getpid(), secrets.token_hex(6))
    fd = None
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as handle:
            fd = None
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        replace_with_retry(tmp, data_file)
        try:
            dir_fd = os.open(data_dir, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except BaseException:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def commit_state(server, expected_revision, data, force):
    with server.write_lock:
        data_file = server.data_file
        disk = read_disk(data_file)
        if disk['status'] == 'ok':
            current = disk['revision']
            if current != expected_revision and not force:
                return 409, {'ok': False, 'code': 'revision_conflict', 'currentRevision': current,
                             'expectedRevision': expected_revision,
                             'message': '本地进度文件已被其他页面或程序更新，请刷新后重试。'}
            next_revision = current + 1
        elif disk['status'] == 'missing':
            if expected_revision != 0 and not force:
                return 409, {'ok': False, 'code': 'revision_conflict', 'currentRevision': 0,
                             'expectedRevision': expected_revision,
                             'message': '本地进度文件尚未建立，revision 不匹配。'}
            next_revision = expected_revision + 1
        else:
            if not force:
                return 422, {'ok': False, 'status': disk['status'], 'error': disk['error'], 'dataFile': data_file}
            backup = backup_corrupt_file(data_file, disk['status'])
            if not backup['ok']:
                return 500, {'ok': False, 'error': backup['error'], 'dataFile': data_file}
            next_revision = expected_revision + 1
        if not isinstance(next_revision, int) or next_revision > MAX_SAFE_INT:
            return 409, {'ok': False, 'code': 'revision_conflict',
                         'currentRevision': next_revision - 1, 'expectedRevision': expected_revision,
                         'message': '本地进度 revision 已达到安全上限，无法继续递增。'}
        if disk['status'] == 'ok':
            backup_prev_file(data_file)
        updated_at = iso_now()
        envelope = {'schemaVersion': SCHEMA_VERSION, 'revision': next_revision, 'updatedAt': updated_at, 'data': data}
        try:
            write_atomic(server.data_dir, data_file, envelope)
        except Exception as error:
            return 500, {'ok': False, 'error': '写入进度文件失败：' + str(error), 'dataFile': data_file}
        return 200, {'ok': True, 'revision': next_revision, 'updatedAt': updated_at}


def sanitize_path(raw_url):
    if not isinstance(raw_url, str) or not raw_url.startswith('/'):
        return None
    raw_path = raw_url.split('?', 1)[0].split('#', 1)[0]
    if '\x00' in raw_path or '\\' in raw_path or '%00' in raw_path.lower() or '%5c' in raw_path.lower():
        return None
    decoded = raw_path
    for _ in range(2):
        try:
            decoded = unquote(decoded, errors='strict')
        except Exception:
            return None
        if '\x00' in decoded or '\\' in decoded:
            return None
        if any(segment in ('.', '..') for segment in decoded.split('/')):
            return None
        if '%' not in decoded:
            break
    if '\x00' in decoded or '\\' in decoded:
        return None
    if any(segment.startswith('.') for segment in decoded.split('/')):
        return None
    return decoded


def is_blocked_static(pathname):
    if pathname == '/data' or pathname.startswith('/data/'):
        return True
    if pathname in ('/package.json', '/package-lock.json'):
        return True
    return any(pathname == prefix or pathname.startswith(prefix + '/')
               for prefix in ('/src', '/scripts', '/tests', '/node_modules', '/.git'))


def content_type_for(file_path):
    return MIME_TYPES.get(os.path.splitext(file_path)[1].lower(), 'application/octet-stream')


class PayloadTooLarge(Exception):
    pass


def read_chunked(rfile, limit):
    chunks = []
    total = 0
    while True:
        line = rfile.readline(65536)
        if not line:
            raise ValueError('truncated chunked body')
        size_text = line.split(b';', 1)[0].strip()
        try:
            size = int(size_text, 16)
        except ValueError:
            raise ValueError('invalid chunk size')
        if size < 0:
            raise ValueError('invalid chunk size')
        if size == 0:
            while True:
                trailer = rfile.readline(65536)
                if trailer in (b'', b'\r\n', b'\n'):
                    break
            break
        total += size
        if total > limit:
            raise PayloadTooLarge()
        data = rfile.read(size)
        if len(data) != size:
            raise ValueError('truncated chunk')
        chunks.append(data)
        crlf = rfile.read(2)
        if crlf not in (b'\r\n', b'\n', b''):
            raise ValueError('invalid chunk terminator')
    return b''.join(chunks)


class PocketQuizServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, token, data_dir, data_file, root, origin):
        self.token = token
        self.data_dir = data_dir
        self.data_file = data_file
        self.root = root
        self.origin = origin
        self.write_lock = threading.Lock()
        self.port_actual = address[1]
        super().__init__(address, handler)


class Handler(BaseHTTPRequestHandler):
    server_version = 'PocketQuizLocal/2.0'

    def log_message(self, fmt, *args):
        pass

    def send_json(self, status, body, extra_headers=None):
        payload = json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
        headers = {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': str(len(payload)),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Referrer-Policy': 'no-referrer',
        }
        if extra_headers:
            headers.update(extra_headers)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def send_text(self, status, text, extra_headers=None):
        payload = text.encode('utf-8')
        headers = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': str(len(payload)),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Referrer-Policy': 'no-referrer',
        }
        if extra_headers:
            headers.update(extra_headers)
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def send_redirect(self, location):
        self.send_response(302)
        self.send_header('Location', location)
        self.send_header('Content-Length', '0')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()

    def do_GET(self):
        self.dispatch()

    def do_HEAD(self):
        self.dispatch()

    def do_PUT(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def do_DELETE(self):
        self.dispatch()

    def do_PATCH(self):
        self.dispatch()

    def do_OPTIONS(self):
        self.dispatch()

    def dispatch(self):
        try:
            pathname = sanitize_path(self.path)
            if pathname is None:
                return self.send_text(403, 'Forbidden')
            expected_host = '%s:%d' % (HOST, self.server.port_actual)
            host = self.headers.get('Host')
            if host != expected_host:
                if host == ('localhost:%d' % self.server.port_actual) and self.command == 'GET' and pathname == '/':
                    suffix = self.path if isinstance(self.path, str) and self.path.startswith('/') else '/'
                    return self.send_redirect('http://' + expected_host + suffix)
                if pathname == '/api' or pathname.startswith('/api/'):
                    return self.send_json(403, {'ok': False, 'error': 'forbidden_host'})
                return self.send_text(403, 'Forbidden')
            if pathname == '/api' or pathname.startswith('/api/'):
                return self.handle_api(pathname)
            return self.handle_static(pathname)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            sys.stderr.write('[local-server] %s\n' % error)
            try:
                self.send_json(500, {'ok': False, 'error': 'internal_error'})
            except Exception:
                pass

    def handle_static(self, pathname):
        method = self.command
        if method not in ('GET', 'HEAD'):
            return self.send_text(405, 'Method Not Allowed', {'Allow': 'GET, HEAD'})
        if pathname.startswith('/banks/'):
            sec_fetch_site = self.headers.get('Sec-Fetch-Site')
            if sec_fetch_site is not None and sec_fetch_site not in ('same-origin', 'none'):
                return self.send_text(403, 'Forbidden')
            referer = self.headers.get('Referer')
            if referer is not None:
                ok = False
                try:
                    parts = urlsplit(referer)
                    ok = parts.scheme == 'http' and parts.hostname == HOST and parts.port == self.server.port_actual
                except Exception:
                    ok = False
                if not ok:
                    return self.send_text(403, 'Forbidden')
        if is_blocked_static(pathname):
            return self.send_text(403, 'Forbidden')
        if pathname in ('/', '/index.html'):
            base = self.server.root
            relative = 'index.html'
        elif pathname.startswith('/assets/'):
            base = os.path.join(self.server.root, 'assets')
            relative = pathname[len('/assets/'):]
        elif pathname.startswith('/banks/'):
            base = os.path.join(self.server.root, 'banks')
            relative = pathname[len('/banks/'):]
        else:
            return self.send_text(404, 'Not Found')
        if not relative or relative.endswith('/'):
            return self.send_text(404, 'Not Found')
        try:
            base_real = os.path.realpath(base)
            if not os.path.isdir(base_real):
                return self.send_text(404, 'Not Found')
        except OSError:
            return self.send_text(404, 'Not Found')
        candidate = os.path.abspath(os.path.join(base_real, relative))
        try:
            if candidate == base_real or os.path.commonpath([base_real, candidate]) != base_real:
                return self.send_text(403, 'Forbidden')
        except ValueError:
            return self.send_text(403, 'Forbidden')
        if not os.path.exists(candidate):
            return self.send_text(404, 'Not Found')
        real = os.path.realpath(candidate)
        try:
            if real == base_real or os.path.commonpath([base_real, real]) != base_real:
                return self.send_text(403, 'Forbidden')
        except ValueError:
            return self.send_text(403, 'Forbidden')
        if not os.path.isfile(real):
            return self.send_text(404, 'Not Found')
        try:
            size = os.path.getsize(real)
            handle = open(real, 'rb')
        except OSError:
            return self.send_text(404, 'Not Found')
        try:
            self.send_response(200)
            self.send_header('Content-Type', content_type_for(real))
            self.send_header('Content-Length', str(size))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.end_headers()
            if method == 'HEAD':
                return
            while True:
                chunk = handle.read(64 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            handle.close()

    def handle_api(self, pathname):
        expected_host = '%s:%d' % (HOST, self.server.port_actual)
        expected_origin = 'http://' + expected_host
        if self.headers.get('Host') != expected_host:
            return self.send_json(403, {'ok': False, 'error': 'forbidden_host'})
        origin = self.headers.get('Origin')
        if origin is not None and origin != expected_origin:
            return self.send_json(403, {'ok': False, 'error': 'forbidden_origin'})
        provided = self.headers.get('X-PQ-Token')
        if not provided:
            return self.send_json(401, {'ok': False, 'error': 'unauthorized'})
        try:
            token_matches = hmac.compare_digest(provided.encode('utf-8'), self.server.token.encode('utf-8'))
        except (TypeError, UnicodeError):
            token_matches = False
        if not token_matches:
            return self.send_json(403, {'ok': False, 'error': 'forbidden_token'})

        if pathname == '/api/health':
            if self.command != 'GET':
                return self.send_json(405, {'ok': False, 'error': 'method_not_allowed'})
            disk = read_disk(self.server.data_file)
            status = 'ok' if disk['status'] == 'ok' else 'missing' if disk['status'] == 'missing' else 'corrupt'
            body = {
                'ok': True,
                'mode': 'local-file',
                'dataFile': self.server.data_file,
                'revision': disk['revision'] if isinstance(disk['revision'], int) else 0,
                'status': status,
                'updatedAt': disk['updated_at'],
            }
            if disk.get('error'):
                body['error'] = disk['error']
            return self.send_json(200, body)

        if pathname in ('/api/state', '/api/commit'):
            if self.command == 'GET':
                disk = read_disk(self.server.data_file)
                if disk['status'] == 'missing':
                    return self.send_json(200, {'ok': True, 'status': 'missing', 'revision': 0, 'data': None})
                if disk['status'] == 'ok':
                    return self.send_json(200, {'ok': True, 'status': 'ok', 'revision': disk['revision'],
                                                'updatedAt': disk['updated_at'], 'data': disk['data']})
                return self.send_json(422, {'ok': False, 'status': disk['status'], 'error': disk['error'],
                                            'dataFile': self.server.data_file})
            if self.command in ('PUT', 'POST'):
                content_type = (self.headers.get('Content-Type') or '').lower()
                if not content_type.startswith('application/json'):
                    return self.send_json(415, {'ok': False, 'error': 'unsupported_media_type'})
                length_header = self.headers.get('Content-Length')
                length = None
                if length_header is not None:
                    try:
                        length = int(length_header)
                    except ValueError:
                        return self.send_json(400, {'ok': False, 'error': 'invalid_content_length'})
                    if length < 0:
                        return self.send_json(400, {'ok': False, 'error': 'invalid_content_length'})
                    if length > MAX_BODY:
                        self.close_connection = True
                        return self.send_json(413, {'ok': False, 'error': 'payload_too_large', 'limit': MAX_BODY},
                                              {'Connection': 'close'})
                transfer = (self.headers.get('Transfer-Encoding') or '').lower()
                try:
                    if 'chunked' in transfer:
                        raw = read_chunked(self.rfile, MAX_BODY)
                    elif length is None:
                        return self.send_json(411, {'ok': False, 'error': 'length_required'})
                    else:
                        raw = self.rfile.read(length)
                        if len(raw) != length:
                            return self.send_json(400, {'ok': False, 'error': 'invalid_body'})
                except PayloadTooLarge:
                    self.close_connection = True
                    return self.send_json(413, {'ok': False, 'error': 'payload_too_large', 'limit': MAX_BODY},
                                          {'Connection': 'close'})
                except ValueError:
                    return self.send_json(400, {'ok': False, 'error': 'invalid_body'})
                try:
                    raw_text = raw.decode('utf-8')
                except UnicodeDecodeError:
                    return self.send_json(400, {'ok': False, 'error': 'invalid_utf8'})
                try:
                    body = parse_json_strict(raw_text)
                except Exception:
                    return self.send_json(400, {'ok': False, 'error': 'invalid_json'})
                if not is_plain_object(body):
                    return self.send_json(400, {'ok': False, 'error': 'invalid_body'})
                expected_revision = body.get('expectedRevision')
                if not is_safe_revision(expected_revision) or expected_revision >= MAX_SAFE_INT:
                    return self.send_json(400, {'ok': False, 'error': 'invalid_expected_revision'})
                if not is_plain_object(body.get('data')):
                    return self.send_json(400, {'ok': False, 'error': 'invalid_data'})
                force = body.get('force', False)
                if not isinstance(force, bool):
                    return self.send_json(400, {'ok': False, 'error': 'invalid_force'})
                status, response = commit_state(self.server, int(body['expectedRevision']), body['data'], force)
                return self.send_json(status, response)
            return self.send_json(405, {'ok': False, 'error': 'method_not_allowed'})

        return self.send_json(404, {'ok': False, 'error': 'not_found'})


def open_browser(url):
    try:
        if sys.platform == 'darwin':
            command = ['open', url]
        elif sys.platform.startswith('win'):
            command = ['cmd', '/c', 'start', '', url]
        else:
            command = ['xdg-open', url]
        subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    except Exception:
        pass


def create_server(port, token, data_dir, data_file, root):
    return PocketQuizServer((HOST, port), Handler, token, data_dir, data_file, root, 'http://%s:%d' % (HOST, port))


def main():
    options = parse_args(sys.argv[1:])
    data_dir = options['data_dir']
    data_file = os.path.join(data_dir, 'progress.json')
    session_file = os.path.join(data_dir, '.session.json')
    lock_file = os.path.join(data_dir, '.server.lock')
    persisted = read_session_file(session_file)
    token = persisted['token'] if persisted and persisted.get('token') else secrets.token_hex(32)
    lock_result = acquire_lock(data_dir, lock_file, token)
    if not lock_result['acquired']:
        existing = lock_result.get('existing') or {}
        existing_port = existing.get('port')
        if not isinstance(existing_port, int) or isinstance(existing_port, bool) or not (0 < existing_port <= 65535):
            existing_port = None
        existing_token = existing.get('token') if is_token_format(existing.get('token')) else None
        existing_url = ('http://%s:%d/?pq_token=%s' % (HOST, existing_port, existing_token)) if existing_port and existing_token else None
        ready = {'url': existing_url, 'port': existing_port, 'token': existing_token, 'dataFile': data_file}
        sys.stdout.write('PQ_SERVER_ALREADY_RUNNING ' + json.dumps(ready, ensure_ascii=False, separators=(',', ':')) + '\n')
        sys.stdout.flush()
        if options['open'] and existing_url:
            threading.Thread(target=open_browser, args=(existing_url,), daemon=True).start()
        return
    httpd = None
    lock_held = True
    try:
        preferred = options['port'] if options['port'] is not None else ((persisted or {}).get('port') or DEFAULT_PORT)
        try:
            httpd = create_server(preferred, token, data_dir, data_file, ROOT)
        except OSError as error:
            if error.errno == errno.EADDRINUSE and preferred != 0:
                sys.stderr.write('端口 %d 已被占用，自动改用可用端口。\n' % preferred)
                httpd = create_server(0, token, data_dir, data_file, ROOT)
            else:
                raise
        httpd.port_actual = httpd.server_address[1]
        write_file_atomic_0600(session_file, json.dumps({'token': token, 'port': httpd.port_actual}, ensure_ascii=False, indent=2) + '\n')
        write_file_atomic_0600(lock_file, json.dumps(
            {'pid': os.getpid(), 'port': httpd.port_actual, 'token': token, 'startedAt': lock_result['startedAt']},
            ensure_ascii=False, separators=(',', ':')))
        url = 'http://%s:%d/?pq_token=%s' % (HOST, httpd.port_actual, token)
        sys.stdout.write('Pocket Quiz 本地持久化服务已启动\n')
        sys.stdout.write('打开：%s\n' % url)
        sys.stdout.write('数据文件：%s\n' % data_file)
        sys.stdout.write('仅监听 127.0.0.1，按 Ctrl+C 停止。\n')
        if not options['open']:
            ready = {'url': url, 'port': httpd.port_actual, 'token': token, 'dataFile': data_file}
            sys.stdout.write('PQ_SERVER_READY ' + json.dumps(ready, ensure_ascii=False, separators=(',', ':')) + '\n')
        else:
            threading.Thread(target=open_browser, args=(url,), daemon=True).start()
        sys.stdout.flush()

        def stop(_signum, _frame):
            threading.Thread(target=httpd.shutdown, daemon=True).start()

        signal.signal(signal.SIGINT, stop)
        signal.signal(signal.SIGTERM, stop)
        httpd.serve_forever(poll_interval=0.2)
    finally:
        if httpd is not None:
            httpd.server_close()
        if lock_held:
            release_lock(lock_file)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
