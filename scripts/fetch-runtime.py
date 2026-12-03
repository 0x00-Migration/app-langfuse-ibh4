#!/usr/bin/env python3
"""构建 Langfuse 迁移应用的 linux/amd64 运行时（必须在 Linux x86_64 上运行）。

组成（全部固定版本）：
  - Langfuse 4.92.0 web + worker（ghcr.io/langfuse/langfuse、langfuse-worker）
  - Node.js 22.21.1（官方 linux-x64 tarball）
  - PostgreSQL 17.12（源码构建，前缀 /opt 外的 rootfs/postgres）
  - Redis 7.4.12（源码构建，MALLOC=libc）
  - MinIO（cgr.dev/chainguard/minio 镜像中的静态二进制）
  - ClickHouse 26.3.77.6 LTS（GitHub release 官方 tgz）

输出：
  public/runtime/rootfs.tar.gz
  public/runtime/manifest.json

只依赖 Python 标准库 + curl/tar/make/gcc（CI 的 ubuntu-24.04 已具备，另外需要 bison/flex）。
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

LANGFUSE_VERSION = "4.92.0"
NODE_VERSION = "22.21.1"
PG_VERSION = "17.12"
REDIS_VERSION = "7.4.12"
CLICKHOUSE_VERSION = "26.3.77.6"
CLICKHOUSE_RELEASE = f"v{CLICKHOUSE_VERSION}-lts"
# cgr.dev/chainguard/minio:latest 的 amd64 清单 digest（2026-12 固定）
MINIO_MANIFEST = "sha256:29e32381bc8801b9164db1433390c28d0fd023b4a6a26e828df300f8f2e04e35"

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(os.environ.get("LF_RUNTIME_CACHE", ROOT / ".cache" / "runtime")).resolve()
BLOBS = CACHE / "blobs"
BUILD = CACHE / "build"
ROOTFS = CACHE / "rootfs"
MINIO_ROOT = CACHE / "minio-rootfs"
OUT = ROOT / "public" / "runtime"

GHCR = "https://ghcr.io"
CGR = "https://cgr.dev"
UA = {"User-Agent": "langfuse-dopame-runtime/1.0"}


def log(message: str) -> None:
    print(f"[runtime] {message}", flush=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return "sha256:" + digest.hexdigest()


def sha512_hex(path: Path) -> str:
    digest = hashlib.sha512()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def http(url: str, headers: dict[str, str] | None = None, timeout: int = 300):
    merged = dict(UA)
    merged.update(headers or {})
    req = urllib.request.Request(url, headers=merged)
    return urllib.request.urlopen(req, timeout=timeout)


def curl(url: str, dest: Path, headers: dict[str, str] | None = None, attempts: int = 12) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    for attempt in range(1, attempts + 1):
        cmd = [
            "curl", "-L", "--fail", "--retry", "6", "--retry-all-errors", "--retry-delay", "3",
            "-o", str(part), url,
        ]
        if part.exists() and part.stat().st_size > 0:
            cmd.extend(["-C", "-"])
        for key, value in (headers or {}).items():
            cmd.extend(["-H", f"{key}: {value}"])
        try:
            log(f"下载 {url}（第 {attempt} 次，已有 {part.stat().st_size // 1048576 if part.exists() else 0} MB）")
            subprocess.run(cmd, check=True)
            if dest.exists():
                dest.unlink()
            part.rename(dest)
            return
        except Exception as exc:
            log(f"下载中断：{exc}")
            if attempt == attempts:
                raise SystemExit(f"下载失败：{url}")
            time.sleep(min(30, 3 * attempt))


def json_get(url: str, headers: dict[str, str] | None = None):
    with http(url, headers) as response:
        return json.load(response)


def ghcr_token(repo: str, host: str) -> str:
    return json_get(f"{host}/token?scope=repository:{repo}:pull&service={host.split('//')[1]}")["token"]


def registry_manifest(host: str, repo: str, tag: str = LANGFUSE_VERSION) -> tuple[str, dict, list[dict], str]:
    token = ghcr_token(repo, host)
    accept = ", ".join([
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    ])
    with http(f"{host}/v2/{repo}/manifests/{tag}", {"Authorization": f"Bearer {token}", "Accept": accept}) as response:
        index = json.load(response)
    amd64 = None
    if "manifests" in index:
        for item in index["manifests"]:
            platform_info = item.get("platform", {})
            if platform_info.get("architecture") == "amd64" and platform_info.get("os") == "linux":
                amd64 = item
                break
        if not amd64:
            raise SystemExit(f"{repo} 没有 amd64 清单")
        with http(f"{host}/v2/{repo}/manifests/{amd64['digest']}", {"Authorization": f"Bearer {token}", "Accept": accept}) as response:
            manifest = json.load(response)
    else:
        manifest = index
        amd64 = {"digest": "single-arch"}
    return token, manifest, manifest.get("layers", []), json.dumps(amd64, sort_keys=True)


def registry_blob(host: str, repo: str, digest: str, token: str) -> Path:
    dest = BLOBS / digest.replace(":", "_")
    if dest.exists() and sha256(dest) == digest:
        return dest
    curl(f"{host}/v2/{repo}/blobs/{digest}", dest, {"Authorization": f"Bearer {token}"})
    if sha256(dest) != digest:
        dest.unlink(missing_ok=True)
        raise SystemExit(f"blob 校验失败：{digest}")
    return dest


def _target(root: Path, name: str) -> Path | None:
    name = name.lstrip("./")
    if not name or name == ".":
        return None
    base = os.path.abspath(root)
    path = os.path.normpath(os.path.join(base, name))
    if path != base and not path.startswith(base + os.sep):
        raise SystemExit(f"非法归档路径：{name}")
    return Path(path)


def _rm(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(info.st_mode):
        shutil.rmtree(path, ignore_errors=True)
    else:
        path.unlink(missing_ok=True)


def extract_layer(blob: Path, root: Path) -> None:
    with tarfile.open(blob, "r:*") as tar:
        members = tar.getmembers()
        for member in members:
            base = os.path.basename(member.name)
            if base == ".wh..wh..opq":
                directory = _target(root, os.path.dirname(member.name))
                if directory and directory.is_dir():
                    for child in directory.iterdir():
                        _rm(child)
            elif base.startswith(".wh."):
                victim = _target(root, os.path.join(os.path.dirname(member.name), base[4:]))
                if victim:
                    _rm(victim)
        for member in members:
            base = os.path.basename(member.name)
            if base.startswith(".wh."):
                continue
            dest = _target(root, member.name)
            if dest is None:
                continue
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.issym():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                try:
                    os.symlink(member.linkname, dest)
                except FileExistsError:
                    pass
            elif member.islnk():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                try:
                    os.link(_target(root, member.linkname), dest)
                except (FileNotFoundError, FileExistsError):
                    pass
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                _rm(dest)
                source = tar.extractfile(member)
                if source is None:
                    continue
                with open(dest, "wb") as output:
                    shutil.copyfileobj(source, output, 1 << 20)
                # 镜像里有 /etc/gshadow 这类 000 权限的文件；CI 以非 root 运行，
                # 打包时需要能读取，因此补上所有者读写位（保留可执行位）。
                os.chmod(dest, (member.mode & 0o777) | 0o600)


def layer_marker(digest: str) -> Path:
    return CACHE / "layers" / digest.replace(":", "_")


def extract_langfuse() -> dict:
    summary = {}
    layer_marker("init").parent.mkdir(parents=True, exist_ok=True)
    for repo in ["langfuse/langfuse", "langfuse/langfuse-worker"]:
        token, manifest, layers, amd64 = registry_manifest(GHCR, repo)
        summary[repo] = {"layers": [{"digest": layer["digest"], "size": layer["size"]} for layer in layers], "amd64": amd64}
        for layer in layers:
            blob = registry_blob(GHCR, repo, layer["digest"], token)
            marker = layer_marker(layer["digest"])
            if marker.exists():
                continue
            extract_layer(blob, ROOTFS)
            marker.write_text("")
    return summary


def extract_minio() -> str:
    token, manifest, layers, _ = registry_manifest(CGR, "chainguard/minio", MINIO_MANIFEST)
    for layer in layers:
        blob = registry_blob(CGR, "chainguard/minio", layer["digest"], token)
        marker = layer_marker("minio-" + layer["digest"])
        if marker.exists():
            continue
        extract_layer(blob, MINIO_ROOT)
        marker.write_text("")
    binary = MINIO_ROOT / "usr" / "bin" / "minio"
    if not binary.exists():
        raise SystemExit("MinIO 镜像里找不到 /usr/bin/minio")
    dest = ROOTFS / "minio"
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(binary, dest)
    os.chmod(dest, 0o755)
    return str(sum(layer["size"] for layer in layers))


def install_node() -> None:
    base = f"https://nodejs.org/dist/v{NODE_VERSION}"
    tarball = CACHE / "node" / f"node-v{NODE_VERSION}-linux-x64.tar.xz"
    if not tarball.exists():
        curl(f"{base}/node-v{NODE_VERSION}-linux-x64.tar.xz", tarball)
    sums = CACHE / "node" / "SHASUMS256.txt"
    if not sums.exists():
        curl(f"{base}/SHASUMS256.txt", sums)
    expected = ""
    for line in sums.read_text().splitlines():
        if f"node-v{NODE_VERSION}-linux-x64.tar.xz" in line:
            expected = line.split()[0]
            break
    actual = hashlib.sha256(tarball.read_bytes()).hexdigest()
    if not expected or actual != expected:
        raise SystemExit("Node tarball 校验失败")
    dest = ROOTFS / "node"
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "bin").mkdir(parents=True, exist_ok=True)
    with tarfile.open(tarball, "r:xz") as tar:
        for member in tar.getmembers():
            name = member.name
            if name.endswith("/bin/node"):
                member.name = "bin/node"
            elif name.endswith("/LICENSE"):
                member.name = "LICENSE"
            else:
                continue
            tar.extract(member, dest)
    os.chmod(dest / "bin" / "node", 0o755)


def build_postgres() -> None:
    tar_path = CACHE / "src" / f"postgresql-{PG_VERSION}.tar.gz"
    if not tar_path.exists():
        curl(f"https://ftp.postgresql.org/pub/source/v{PG_VERSION}/postgresql-{PG_VERSION}.tar.gz", tar_path)
    src = BUILD / f"postgresql-{PG_VERSION}"
    prefix = ROOTFS / "postgres"
    if not (prefix / "bin" / "postgres").exists():
        if src.exists():
            shutil.rmtree(src)
        BUILD.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path) as tar:
            tar.extractall(BUILD)
        env = dict(os.environ)
        subprocess.run([
            "./configure", f"--prefix={prefix}", "--without-readline", "--without-zlib",
            "--without-icu", "--without-lz4", "--without-zstd", "--disable-nls",
        ], cwd=src, env=env, check=True)
        subprocess.run(["make", f"-j{os.cpu_count() or 4}"], cwd=src, env=env, check=True)
        subprocess.run(["make", "install"], cwd=src, env=env, check=True)


def build_redis() -> None:
    tar_path = CACHE / "src" / f"redis-{REDIS_VERSION}.tar.gz"
    if not tar_path.exists():
        curl(f"https://download.redis.io/releases/redis-{REDIS_VERSION}.tar.gz", tar_path)
    src = BUILD / f"redis-{REDIS_VERSION}"
    dest = ROOTFS / "redis"
    if not (dest / "redis-server").exists():
        if src.exists():
            shutil.rmtree(src)
        BUILD.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path) as tar:
            tar.extractall(BUILD)
        subprocess.run(["make", f"-j{os.cpu_count() or 4}", "MALLOC=libc", "BUILD_TLS=no"], cwd=src, check=True)
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src / "src" / "redis-server", dest / "redis-server")
        shutil.copy2(src / "src" / "redis-cli", dest / "redis-cli")


def install_clickhouse() -> None:
    base = f"https://github.com/ClickHouse/ClickHouse/releases/download/{CLICKHOUSE_RELEASE}"
    name = f"clickhouse-common-static-{CLICKHOUSE_VERSION}-amd64.tgz"
    tgz = CACHE / "src" / name
    sha_file = CACHE / "src" / (name + ".sha512")
    if not sha_file.exists():
        curl(f"{base}/{name}.sha512", sha_file)
    expected = sha_file.read_text().split()[0].strip()
    if not tgz.exists() or sha512_hex(tgz) != expected:
        curl(f"{base}/{name}", tgz)
    if sha512_hex(tgz) != expected:
        raise SystemExit("ClickHouse 校验失败")
    dest = ROOTFS / "clickhouse"
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tgz) as tar:
        for member in tar.getmembers():
            if member.name.endswith("/usr/bin/clickhouse"):
                source = tar.extractfile(member)
                if source is None:
                    continue
                with open(dest, "wb") as output:
                    shutil.copyfileobj(source, output, 1 << 20)
                os.chmod(dest, 0o755)
                return
    raise SystemExit("ClickHouse tgz 里找不到 usr/bin/clickhouse")


def copy_prisma() -> None:
    source = ROOTFS / "usr" / "local" / "lib" / "node_modules" / "prisma"
    dest = ROOTFS / "prisma"
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(source, dest, symlinks=True)
    migrate = ROOTFS / "usr" / "bin" / "migrate"
    if migrate.exists():
        (ROOTFS / "bin").mkdir(parents=True, exist_ok=True)
        target = ROOTFS / "bin" / "migrate"
        try:
            same = target.resolve() == migrate.resolve()
        except OSError:
            same = False
        if not same:
            shutil.copy2(migrate, target)
            os.chmod(target, 0o755)
    engines_dir = dest / "node_modules" / "@prisma" / "engines"
    candidates = sorted(engines_dir.glob("libquery_engine-*.so.node"))
    if not candidates:
        raise SystemExit("找不到 Prisma 查询引擎")
    preferred = [p for p in candidates if "debian" in p.name] or candidates
    engine = preferred[0]
    for client in (ROOTFS / "app").rglob(".prisma/client"):
        if client.is_dir():
            shutil.copy2(engine, client / "libquery_engine-debian-openssl-3.0.x.so.node")


def trim() -> None:
    for path in [
        ROOTFS / "node" / "include",
        ROOTFS / "node" / "lib",
        ROOTFS / "node" / "share",
        ROOTFS / "node" / "README.md",
        ROOTFS / "node" / "CHANGELOG.md",
    ]:
        if path.exists():
            shutil.rmtree(path) if path.is_dir() else path.unlink()
    # 源映射不参与运行
    for pattern in ["*.map"]:
        for path in (ROOTFS / "app" / "web" / ".next").rglob(pattern):
            path.unlink(missing_ok=True)


def pack() -> tuple[int, str]:
    OUT.mkdir(parents=True, exist_ok=True)
    target = OUT / "rootfs.tar.gz"
    tmp = target.with_suffix(".tar.gz.part")
    log("打包 rootfs.tar.gz（约 1–3 分钟）…")
    with open(tmp, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for dirpath, dirnames, filenames in os.walk(ROOTFS):
                rel_dir = os.path.relpath(dirpath, ROOTFS)
                if rel_dir == ".":
                    rel_dir = ""
                links = sorted(name for name in dirnames if os.path.islink(os.path.join(dirpath, name)))
                dirnames[:] = sorted(name for name in dirnames if name not in links)
                names = [os.path.join(rel_dir, name) if rel_dir else name for name in links]
                names += [os.path.join(rel_dir, name) if rel_dir else name for name in sorted(filenames)]
                if rel_dir:
                    names.insert(0, rel_dir)
                for name in names:
                    full = ROOTFS / name
                    info = tar.gettarinfo(str(full), arcname=name)
                    info.uid = info.gid = 0
                    info.uname = info.gname = "root"
                    info.mtime = 1700000000
                    if info.isreg():
                        with open(full, "rb") as handle:
                            tar.addfile(info, handle)
                    else:
                        tar.addfile(info)
    tmp.rename(target)
    size = target.stat().st_size
    digest = sha256(target)
    log(f"打包完成：{target}（{size / 1048576:.0f} MB）")
    return size, digest


def main() -> int:
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "AMD64"):
        raise SystemExit("必须在 linux/x86_64 上构建运行时")
    if (OUT / "rootfs.tar.gz").exists() and "--force" not in sys.argv:
        log("public/runtime/rootfs.tar.gz 已存在，跳过（--force 可重建）")
        return 0
    for command in ["bison", "flex"]:
        if shutil.which(command) is None:
            log(f"缺少 {command}，尝试安装 bison/flex")
            subprocess.run(["sudo", "apt-get", "update", "-qq"], check=False)
            subprocess.run(["sudo", "apt-get", "install", "-y", "-qq", "bison", "flex"], check=False)
            if shutil.which(command) is None:
                raise SystemExit(f"缺少构建依赖 {command}")
    if ROOTFS.exists():
        shutil.rmtree(ROOTFS)
    shutil.rmtree(CACHE / "layers", ignore_errors=True)
    ROOTFS.mkdir(parents=True)
    BLOBS.mkdir(parents=True, exist_ok=True)

    log(f"Langfuse {LANGFUSE_VERSION}：拉取 web/worker 镜像层")
    langfuse_info = extract_langfuse()
    log("安装 Node.js")
    install_node()
    log("复制 Prisma CLI 与查询引擎")
    copy_prisma()
    log("下载 MinIO")
    minio_size = extract_minio()
    log(f"构建 PostgreSQL {PG_VERSION}（源码）")
    build_postgres()
    log(f"构建 Redis {REDIS_VERSION}（源码）")
    build_redis()
    log(f"下载 ClickHouse {CLICKHOUSE_VERSION} LTS")
    install_clickhouse()
    log("裁剪运行时不用的文件")
    trim()

    size, digest = pack()
    manifest = {
        "langfuse": LANGFUSE_VERSION,
        "node": NODE_VERSION,
        "postgres": PG_VERSION,
        "redis": REDIS_VERSION,
        "clickhouse": CLICKHOUSE_VERSION,
        "minio": {"source": "cgr.dev/chainguard/minio", "compressedBytes": int(minio_size)},
        "images": langfuse_info,
        "rootfsBytes": sum(p.lstat().st_size for p in ROOTFS.rglob("*") if p.is_file() and not p.is_symlink()),
        "archive": {"file": "rootfs.tar.gz", "bytes": size, "sha256": digest},
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    log(f"完成：rootfs={manifest['rootfsBytes'] / 1048576:.0f} MB，archive={size / 1048576:.0f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
