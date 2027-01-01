"""Portable Node.js >= 22.19 bootstrap shared by the AstrBot plugin and installer.

The runtime lives in `<data-dir>/runtime/node-v<ver>-<os>-<arch>/` so plugin
upgrades (which replace `<root>/data/plugins/...`) never wipe it. Only the
standalone `node` binary is extracted from the official archive (npm/npx are not
needed to run `.mjs` scripts). Downloads prefer a domestic mirror, verify the
official SHA256 manifest and fall back to nodejs.org.

Set `DCLILT_NODE_MIRROR` to override/prepend the download mirror root (a base
holding `v22.19.0/...` subdirectories, e.g. `https://cdn.npmmirror.com/binaries/node`).
"""

import hashlib
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

MIN_NODE = (22, 19)
BOOTSTRAP_NODE_VERSION = '22.19.0'
DEFAULT_MIRRORS = (
    'https://cdn.npmmirror.com/binaries/node',
    'https://nodejs.org/dist',
)
MIRROR_ENV = 'DCLILT_NODE_MIRROR'
ARCHIVE_MAX_BYTES = 160 * 1024 * 1024
MANIFEST_MAX_BYTES = 2 * 1024 * 1024
LOCK_STALE_SECONDS = 15 * 60

_UA = 'dclilt-node-bootstrap/1.0'


def platform_tag(system_name=None, machine=None):
    """Map host OS/arch to the Node distribution suffix (e.g. `linux-x64`)."""
    sysname = (system_name or platform.system()).lower()
    os_tag = {'windows': 'win', 'nt': 'win', 'linux': 'linux', 'darwin': 'darwin', 'mac': 'darwin'}.get(sysname)
    mach = (machine or platform.machine()).lower()
    arch = {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}.get(mach)
    if os_tag is None or arch is None:
        raise RuntimeError(
            f'当前平台 {sysname or "?"}/{mach or "?"} 不支持自动补装 Node。'
            '请手动安装 Node.js >= 22.19，并在插件配置 node_path 填其绝对路径。'
        )
    return f'{os_tag}-{arch}'


def is_musl():
    """True on musl/Alpine Linux, where official glibc Node binaries cannot run."""
    if platform.system().lower() != 'linux':
        return False
    if os.path.exists('/etc/alpine-release'):
        return True
    try:
        return 'musl' in (platform.libc_ver()[0] or '').lower()
    except Exception:
        return False


def binary_name():
    return 'node.exe' if os.name == 'nt' else 'node'


def managed_node_dir(data_dir, version=BOOTSTRAP_NODE_VERSION, tag=None):
    return Path(data_dir) / 'runtime' / f'node-v{version}-{tag or platform_tag()}'


def managed_node_path(data_dir, version=BOOTSTRAP_NODE_VERSION, tag=None):
    return managed_node_dir(data_dir, version, tag) / binary_name()


def probe_node(candidate, min_version=MIN_NODE):
    """Return the version string (`v22.19.0`) when executable and new enough, else None."""
    if not candidate:
        return None
    try:
        done = subprocess.run(
            [str(candidate), '--version'], capture_output=True, timeout=15,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    text = done.stdout.decode('utf-8', 'replace').strip()
    match = re.search(r'v?(\d+)\.(\d+)(?:\.(\d+))?', text)
    if not match:
        return None
    major, minor = int(match.group(1)), int(match.group(2))
    if (major, minor) < tuple(min_version):
        return None
    return text if text.startswith('v') else f'v{text}'


def find_usable_node(data_dir, explicit=None, configured=None):
    """Find an existing Node >= 22.19 without downloading. Returns an info dict or None."""
    candidates = []
    if explicit:
        candidates.append((str(explicit), 'explicit'))
    if configured and str(configured).strip() and str(configured).strip() != 'node':
        candidates.append((str(configured).strip(), 'config'))
    env_bin = os.environ.get('NODE_BIN')
    if env_bin:
        candidates.append((env_bin, 'env'))
    if data_dir is not None:
        try:
            candidates.append((str(managed_node_path(data_dir)), 'managed'))
        except RuntimeError:
            pass
    system_node = shutil.which('node') or 'node'
    candidates.append((system_node, 'system'))

    seen = set()
    for path, source in candidates:
        if path in seen:
            continue
        seen.add(path)
        version = probe_node(path)
        if version is not None:
            return {
                'ok': True, 'node': path, 'version': version, 'source': source,
                'downloaded': False, 'minVersion': f'{MIN_NODE[0]}.{MIN_NODE[1]}',
                'message': f'Node.js {version} 可用',
            }
    return None


def mirrors():
    env = (os.environ.get(MIRROR_ENV) or '').strip().rstrip('/')
    ordered = ([env] if env else []) + list(DEFAULT_MIRRORS)
    result = []
    for item in ordered:
        if item and item not in result:
            result.append(item)
    return result


def _http_bytes(url, max_bytes, timeout):
    req = urllib.request.Request(url, headers={'User-Agent': _UA})
    chunks = []
    total = 0
    with urllib.request.urlopen(req, timeout=timeout) as response:  # noqa: S310 - fixed official/mirror HTTPS bases
        while True:
            chunk = response.read(1024 * 256)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError(f'下载超出大小上限（{max_bytes} 字节）: {url}')
            chunks.append(chunk)
    return b''.join(chunks)


def _download_archive(url, dest, max_bytes, timeout=180):
    """Stream an archive to `dest` and return its sha256 hex digest."""
    req = urllib.request.Request(url, headers={'User-Agent': _UA})
    digest = hashlib.sha256()
    total = 0
    with urllib.request.urlopen(req, timeout=timeout) as response, open(dest, 'wb') as out:  # noqa: S310
        while True:
            chunk = response.read(1024 * 256)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError(f'安装包大小超过 {max_bytes} 字节上限: {url}')
            out.write(chunk)
            digest.update(chunk)
    if total == 0:
        raise RuntimeError(f'下载到空文件: {url}')
    return digest.hexdigest()


def expected_sha256(mirror_base, version, archive_name):
    """Read `<mirror>/v<ver>/SHASUMS256.txt` and return the sha256 for `archive_name`."""
    raw = _http_bytes(f'{mirror_base}/v{version}/SHASUMS256.txt', MANIFEST_MAX_BYTES, timeout=20)
    text = raw.decode('utf-8', 'replace')
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[-1].lstrip('*') == archive_name:
            value = parts[0].lower()
            if re.fullmatch(r'[0-9a-f]{64}', value):
                return value
    raise RuntimeError(f'SHASUMS256.txt 中未找到 {archive_name} 的校验值')


def archive_name(tag=platform_tag(), version=BOOTSTRAP_NODE_VERSION):
    os_part, _arch = tag.split('-', 1)
    ext = 'zip' if os_part == 'win' else 'tar.gz'
    return f'node-v{version}-{tag}.{ext}'


def extract_node_binary(archive_path, dest_path, tag=platform_tag(), version=BOOTSTRAP_NODE_VERSION):
    """Extract ONLY the node binary from a Node distribution archive into `dest_path`."""
    archive_path = Path(archive_path)
    dest_path = Path(dest_path)
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    prefix = f'node-v{version}-{tag}'
    if tag.startswith('win-'):
        member_name = f'{prefix}/node.exe'
        with zipfile.ZipFile(archive_path) as zf:
            with zf.open(member_name) as src, open(dest_path, 'wb') as out:
                shutil.copyfileobj(src, out, length=1024 * 256)
    else:
        member_name = f'{prefix}/bin/node'
        with tarfile.open(archive_path, mode='r:gz') as tf:
            member = tf.getmember(member_name)
            if not member.isfile() or member.size > ARCHIVE_MAX_BYTES * 2:
                raise RuntimeError(f'压缩包内 {member_name} 不是有效的普通文件')
            src = tf.extractfile(member)
            if src is None:
                raise RuntimeError(f'无法读取压缩包内的 {member_name}')
            with src, open(dest_path, 'wb') as out:
                shutil.copyfileobj(src, out, length=1024 * 256)
    if os.name != 'nt':
        os.chmod(dest_path, 0o755)
    return dest_path


class _LockTimeout(Exception):
    pass


def _acquire_lock(lock_path, deadline, is_ready):
    """Cross-process O_EXCL lock; returns True when we hold it, False if someone finished."""
    while True:
        if is_ready() is not None:
            return False
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, f'{os.getpid()} {int(time.time())}\n'.encode('ascii'))
            finally:
                os.close(fd)
            return True
        except FileExistsError:
            try:
                age = time.time() - lock_path.stat().st_mtime
                if age > LOCK_STALE_SECONDS:
                    lock_path.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
            if time.time() >= deadline:
                raise _LockTimeout()
            time.sleep(0.4)


def ensure_node(data_dir, explicit=None, configured=None, allow_download=True, timeout_seconds=240, log=None):
    """Resolve or download a private Node >= 22.19. Returns an info dict; raises RuntimeError on failure."""
    found = find_usable_node(data_dir, explicit=explicit, configured=configured)
    if found is not None:
        return found
    if is_musl():
        raise RuntimeError(
            '当前是 musl/Alpine 系统，官方 Node 二进制无法直接运行；'
            '请在容器内执行 apk 安装 Node.js >= 22.19（或换 Debian/Ubuntu 系镜像），'
            '然后在插件配置 node_path 填其绝对路径。'
        )
    if not allow_download:
        raise RuntimeError(
            f'找不到可用的 Node.js >= {MIN_NODE[0]}.{MIN_NODE[1]}（未启用自动补装）。'
            '请手动安装 Node.js >= 22.19，或传入 --node <可执行文件路径>。'
        )

    data_dir = Path(data_dir)
    version = BOOTSTRAP_NODE_VERSION
    tag = platform_tag()
    target_dir = managed_node_dir(data_dir, version, tag)
    target_bin = managed_node_path(data_dir, version, tag)

    def managed_ready():
        if target_bin.is_file():
            version_str = probe_node(target_bin)
            if version_str is not None:
                return {
                    'ok': True, 'node': str(target_bin), 'version': version_str, 'source': 'managed',
                    'downloaded': False, 'minVersion': f'{MIN_NODE[0]}.{MIN_NODE[1]}',
                    'message': f'Node.js {version_str}（插件私有运行时）可用',
                }
        return None

    (data_dir / 'runtime').mkdir(parents=True, exist_ok=True)
    lock_path = data_dir / 'runtime' / f'.node-v{version}-{tag}.lock'
    deadline = time.time() + max(30, timeout_seconds)
    holding = False
    try:
        holding = _acquire_lock(lock_path, deadline, managed_ready)
        if not holding:
            ready = managed_ready() or find_usable_node(data_dir)
            if ready is not None:
                return ready
            raise RuntimeError('等待其他进程安装 Node 超时')

        ready = managed_ready()
        if ready is not None:
            return ready

        target_dir.mkdir(parents=True, exist_ok=True)
        errors = []
        for mirror in mirrors():
            name = archive_name(tag, version)
            url = f'{mirror}/v{version}/{name}'
            part_path = None
            tmp_bin = None
            try:
                if log:
                    log(f'正在下载便携 Node.js v{version}（{tag}）：{url}')
                expected = expected_sha256(mirror, version, name)
                with tempfile.NamedTemporaryFile(dir=str(target_dir), suffix='.part', delete=False) as tmp:
                    part_path = Path(tmp.name)
                actual = _download_archive(url, part_path, ARCHIVE_MAX_BYTES, timeout=max(60, int(deadline - time.time())))
                if actual.lower() != expected:
                    raise RuntimeError(f'SHA256 校验失败（期望 {expected[:12]}…，实际 {actual[:12]}…）')

                tmp_bin = target_dir / f'.node-extracting-{os.getpid()}{Path(binary_name()).suffix}'
                if tmp_bin.exists():
                    tmp_bin.unlink()
                extract_node_binary(part_path, tmp_bin, tag, version)
                # Validate the extracted binary actually executes on this host (glibc etc.).
                version_str = probe_node(tmp_bin)
                if version_str is None:
                    raise RuntimeError('下载的 Node 二进制无法在当前系统执行（可能是系统 glibc 版本过低或平台不符）')

                os.replace(str(tmp_bin), str(target_bin))
                tmp_bin = None
                info = managed_ready()
                if info is None:
                    raise RuntimeError('Node 安装后自检失败')
                info['downloaded'] = True
                info['message'] = f'已自动安装私有 Node.js {version_str}'
                if log:
                    log(info['message'])
                return info
            except Exception as exc:  # try next mirror
                detail = str(exc).replace(str(data_dir), '<data-dir>')
                errors.append(f'{mirror}: {detail}')
                if log:
                    log(f'镜像 {mirror} 补装失败：{detail}')
            finally:
                if part_path is not None:
                    part_path.unlink(missing_ok=True)
                if tmp_bin is not None:
                    tmp_bin.unlink(missing_ok=True)

        raise RuntimeError(
            f'自动下载便携 Node.js v{version} 失败（已尝试 {len(errors)} 个镜像源）。'
            '最后错误：' + (errors[-1] if errors else '未知')[:300]
            + '。请检查网络（或设置环境变量 DCLILT_NODE_MIRROR 指定可用镜像），'
              '或手动安装 Node.js >= 22.19 并在插件配置 node_path 填绝对路径。'
        )
    except _LockTimeout as exc:
        raise RuntimeError('等待其他进程完成 Node 自动安装超时，请稍后重试。') from exc
    finally:
        if holding:
            lock_path.unlink(missing_ok=True)
