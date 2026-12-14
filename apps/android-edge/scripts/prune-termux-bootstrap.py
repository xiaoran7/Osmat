#!/usr/bin/env python3
"""
Prunes a custom-prefix Termux bootstrap archive (`bootstrap-<arch>.zip`) down to
the exact dpkg runtime closure of core Termux tools + requested extra packages,
stripping build-time/GUI/doc bloat (`glib-cross`, `doxygen`, `tor`, `perl`,
`libx11`, `share/man`, `share/doc`, `include/`, static `.a` libs, etc.) and
verifying ELF64 DT_NEEDED + RUNPATH + confined SYMLINKS.txt integrity.

Author: Tanner
"""
from __future__ import annotations

import hashlib
import os
import posixpath
import re
import struct
import sys
import zipfile
from collections import deque
from pathlib import Path

EXPECTED_PACKAGE = "dev.tanner.osmat"
EXPECTED_PREFIX = f"/data/data/{EXPECTED_PACKAGE}/files/usr"

# Official Termux minimal bootstrap roots + practical developer CLI extras.
DEFAULT_ROOT_PACKAGES = (
    "apt",
    "bash",
    "bzip2",
    "command-not-found",
    "coreutils",
    "dash",
    "diffutils",
    "dos2unix",
    "dpkg",
    "ed",
    "findutils",
    "gawk",
    "grep",
    "gzip",
    "inetutils",
    "less",
    "lsof",
    "nano",
    "ncurses-utils",
    "net-tools",
    "patch",
    "procps",
    "psmisc",
    "sed",
    "tar",
    "termux-am",
    "termux-am-socket",
    "termux-exec",
    "termux-keyring",
    "termux-licenses",
    "termux-tools",
    "unzip",
    "util-linux",
    "libmount",
    "xz-utils",
    "zlib",
    "zstd",
    "git",
    "curl",
    "openssh",
    "ca-certificates",
)

TRIMMED_SUBTREE_PREFIXES = (
    "share/man/",
    "share/doc/",
    "share/info/",
    "share/gtk-doc/",
    "share/aclocal/",
    "share/cmake/",
    "include/",
    "lib/pkgconfig/",
    "lib/cmake/",
    "libexec/installed-tests/",
)

ANDROID_SYSTEM_LIBS = frozenset(
    {
        "libc.so",
        "libm.so",
        "libdl.so",
        "liblog.so",
        "libz.so",
        "libandroid.so",
        "libstdc++.so",
        "libGLESv2.so",
        "libEGL.so",
    }
)

CORE_VERIFY_BINS = (
    "bin/bash",
    "bin/git",
    "bin/curl",
    "bin/ssh",
    "bin/apt",
    "bin/dpkg",
)


def is_trimmed_path(rel_path: str, keep_pkgs: set[str] | None = None) -> bool:
    norm = rel_path.lstrip("./")
    for prefix in TRIMMED_SUBTREE_PREFIXES:
        if norm == prefix.rstrip("/") or norm.startswith(prefix):
            return True
    if norm.startswith("lib/") and norm.endswith(".a"):
        return True
    if keep_pkgs is not None:
        if "python" not in keep_pkgs and re.match(r"^lib/python\d+(\.\d+)?(/|$)", norm):
            return True
        if "perl" not in keep_pkgs and re.match(r"^lib/perl5(/|$)", norm):
            return True
    return False


def parse_dpkg_status(text: str) -> tuple[dict[str, dict], dict[str, list[str]]]:
    stanzas: dict[str, dict] = {}
    provides_map: dict[str, list[str]] = {}
    for raw_block in re.split(r"\r?\n\r?\n+", text.strip()):
        m_pkg = re.search(r"^Package:\s*(\S+)", raw_block, flags=re.M)
        if not m_pkg:
            continue
        name = m_pkg.group(1).strip()
        deps: list[str] = []
        for field in ("Depends", "Pre-Depends"):
            m_dep = re.search(rf"^{field}:\s*(.+)$", raw_block, flags=re.M)
            if not m_dep:
                continue
            for item in m_dep.group(1).split(","):
                alt = item.split("|")[0]
                dep_name = re.sub(r"\([^)]*\)", "", alt).strip()
                if dep_name:
                    deps.append(dep_name)
        m_prov = re.search(r"^Provides:\s*(.+)$", raw_block, flags=re.M)
        if m_prov:
            for item in m_prov.group(1).split(","):
                prov_name = re.sub(r"\([^)]*\)", "", item).strip()
                if prov_name:
                    provides_map.setdefault(prov_name, []).append(name)
        stanzas[name] = {"raw": raw_block.strip(), "deps": deps}
    return stanzas, provides_map


def compute_runtime_closure(
    stanzas: dict[str, dict],
    provides_map: dict[str, list[str]],
    roots: tuple[str, ...],
) -> set[str]:
    keep: set[str] = set()
    queue: deque[str] = deque()
    for r in roots:
        if r in stanzas and r not in keep:
            keep.add(r)
            queue.append(r)
    while queue:
        cur = queue.popleft()
        for dep in stanzas[cur]["deps"]:
            target = dep if dep in stanzas else (provides_map.get(dep, [None])[0])
            if target and target in stanzas and target not in keep:
                keep.add(target)
                queue.append(target)
    return keep


def parse_list_paths(list_text: str, prefix: str) -> set[str]:
    prefix_slash = prefix.rstrip("/") + "/"
    paths: set[str] = set()
    for line in list_text.splitlines():
        raw = line.strip()
        if raw.startswith(prefix_slash):
            rel = raw[len(prefix_slash) :].strip("/")
            if rel:
                paths.add(rel)
    return paths


def parse_elf64_dynamic(data: bytes) -> tuple[list[str], list[str]]:
    """Returns (dt_needed, dt_runpath_or_rpath) for little-endian ELF64 binaries."""
    if len(data) < 64 or data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
        return [], []
    e_shoff = struct.unpack_from("<Q", data, 40)[0]
    e_shentsize, e_shnum = struct.unpack_from("<HH", data, 58)
    if e_shoff == 0 or e_shnum == 0 or e_shentsize < 64:
        return [], []

    sections = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        if off + 64 > len(data):
            break
        sh_type = struct.unpack_from("<I", data, off + 4)[0]
        sh_offset, sh_size = struct.unpack_from("<QQ", data, off + 24)
        sh_link = struct.unpack_from("<I", data, off + 40)[0]
        sections.append((sh_type, sh_offset, sh_size, sh_link))

    needed: list[str] = []
    runpaths: list[str] = []
    for sh_type, sh_offset, sh_size, sh_link in sections:
        if sh_type != 6:  # SHT_DYNAMIC
            continue
        if sh_link >= len(sections):
            continue
        _, str_off, str_size, _ = sections[sh_link]
        strtab = data[str_off : str_off + str_size]
        pos = sh_offset
        end = min(sh_offset + sh_size, len(data))
        while pos + 16 <= end:
            d_tag, d_val = struct.unpack_from("<qQ", data, pos)
            pos += 16
            if d_tag == 0:
                break
            if d_tag in (1, 15, 29) and d_val < len(strtab):  # DT_NEEDED, DT_RPATH, DT_RUNPATH
                nul = strtab.find(b"\x00", d_val)
                val = strtab[d_val : nul if nul != -1 else len(strtab)].decode("utf-8", "replace")
                if d_tag == 1:
                    needed.append(val)
                else:
                    runpaths.append(val)
    return needed, runpaths


def resolve_confined_symlink(target: str, link_rel: str, prefix: str) -> str | None:
    """Matches EmbeddedTermuxBootstrap.validateConfinedSymlink confinement rules."""
    if not target or not link_rel or "\x00" in target or "\x00" in link_rel:
        return None
    norm_link = posixpath.normpath(link_rel.lstrip("./"))
    if norm_link.startswith("..") or norm_link.startswith("/"):
        return None
    if target.startswith("/"):
        prefix_slash = prefix.rstrip("/") + "/"
        if not target.startswith(prefix_slash):
            return None
        resolved = posixpath.normpath(target[len(prefix_slash) :])
    else:
        parent = posixpath.dirname(norm_link)
        resolved = posixpath.normpath(posixpath.join(parent, target))
    if resolved == "." or resolved.startswith("..") or resolved.startswith("/"):
        return None
    return resolved


def prune_bootstrap(zip_path: Path, roots: tuple[str, ...], prefix: str) -> None:
    orig_size = zip_path.stat().st_size
    with zipfile.ZipFile(zip_path, "r") as zin:
        status_text = zin.read("var/lib/dpkg/status").decode("utf-8")
        stanzas, provides_map = parse_dpkg_status(status_text)
        keep_pkgs = compute_runtime_closure(stanzas, provides_map, roots)
        drop_pkgs = set(stanzas.keys()) - keep_pkgs

        kept_pkg_files: set[str] = set()
        dropped_pkg_files: set[str] = set()
        for pkg in stanzas:
            list_name = f"var/lib/dpkg/info/{pkg}.list"
            if list_name not in zin.namelist():
                continue
            owned = parse_list_paths(zin.read(list_name).decode("utf-8", "replace"), prefix)
            if pkg in keep_pkgs:
                kept_pkg_files.update(owned)
            else:
                dropped_pkg_files.update(owned)
        dropped_only_files = dropped_pkg_files - kept_pkg_files

        # 1. Decide which regular entries to keep
        kept_entries: list[zipfile.ZipInfo] = []
        kept_file_paths: set[str] = set()
        kept_dir_paths: set[str] = set()

        for info in zin.infolist():
            name = info.filename
            norm = name.strip("/")
            if name in ("SYMLINKS.txt", "var/lib/dpkg/status"):
                continue
            if norm.startswith("var/lib/dpkg/info/"):
                base = norm[len("var/lib/dpkg/info/") :]
                pkg_owner = base.split(".", 1)[0]
                if pkg_owner in drop_pkgs:
                    continue
                if pkg_owner in keep_pkgs and base.endswith(".list"):
                    kept_entries.append(info)
                    kept_file_paths.add(norm)
                    continue
            if is_trimmed_path(norm, keep_pkgs):
                continue
            if norm in dropped_only_files:
                continue
            kept_entries.append(info)
            if info.is_dir():
                kept_dir_paths.add(norm)
            else:
                kept_file_paths.add(norm)
                parent = posixpath.dirname(norm)
                while parent and parent != ".":
                    kept_dir_paths.add(parent)
                    parent = posixpath.dirname(parent)

        # 2. Filter SYMLINKS.txt (keep only symlinks not exclusively owned by dropped pkgs & with valid targets)
        raw_symlinks = zin.read("SYMLINKS.txt").decode("utf-8").splitlines()
        candidate_links: list[tuple[str, str, str]] = []
        for line in raw_symlinks:
            if "←" not in line:
                continue
            target, raw_link = line.split("←", 1)
            norm_link = posixpath.normpath(raw_link.lstrip("./"))
            if is_trimmed_path(norm_link, keep_pkgs):
                continue
            if norm_link in dropped_only_files:
                continue
            resolved = resolve_confined_symlink(target, norm_link, prefix)
            if resolved is None:
                continue
            candidate_links.append((target, raw_link, norm_link))

        # Iteratively drop dangling symlinks (handles multi-hop chains cleanly)
        kept_links = candidate_links
        while True:
            valid_targets = kept_file_paths | kept_dir_paths | {lnk[2] for lnk in kept_links}
            next_links = []
            for target, raw_link, norm_link in kept_links:
                resolved = resolve_confined_symlink(target, norm_link, prefix)
                if resolved and resolved in valid_targets:
                    next_links.append((target, raw_link, norm_link))
            if len(next_links) == len(kept_links):
                break
            kept_links = next_links

        kept_link_paths = {lnk[2] for lnk in kept_links}

        # 3. Verify ELF64 DT_NEEDED & RUNPATH across all kept binaries/libs
        available_libs = set(ANDROID_SYSTEM_LIBS)
        for p in kept_file_paths | kept_link_paths:
            if p.startswith("lib/") and ".so" in posixpath.basename(p):
                available_libs.add(posixpath.basename(p))
            elif p.startswith("libexec/") and ".so" in posixpath.basename(p):
                available_libs.add(posixpath.basename(p))

        missing_libs: list[str] = []
        checked_elfs = 0
        for info in kept_entries:
            if info.is_dir():
                continue
            norm = info.filename.strip("/")
            if not (norm.startswith("bin/") or norm.startswith("lib/") or norm.startswith("libexec/")):
                continue
            data = zin.read(info.filename)
            if len(data) < 64 or data[:4] != b"\x7fELF":
                continue
            checked_elfs += 1
            needed, runpaths = parse_elf64_dynamic(data)
            for lib in needed:
                if lib not in available_libs:
                    missing_libs.append(f"{norm} -> missing {lib}")
            if norm in CORE_VERIFY_BINS:
                expected_lib = f"{prefix}/lib"
                if not any(expected_lib in rp for rp in runpaths):
                    raise RuntimeError(f"Core binary {norm} RUNPATH missing {expected_lib}: {runpaths}")
                if b"/data/data/com.termux/" in data:
                    raise RuntimeError(f"Core binary {norm} contains /data/data/com.termux/ contamination!")

        for req_bin in CORE_VERIFY_BINS:
            if req_bin not in kept_file_paths and req_bin not in kept_link_paths:
                raise RuntimeError(f"Required core binary missing after prune: {req_bin}")
        if missing_libs:
            sample = "\n  ".join(missing_libs[:25])
            raise RuntimeError(f"ELF DT_NEEDED verification failed ({len(missing_libs)} missing):\n  {sample}")

        # 4. Write new tightly compressed archive atomically
        new_status = "\n\n".join(stanzas[p]["raw"] for p in sorted(keep_pkgs)) + "\n"
        new_symlinks = "\n".join(f"{t}←{r}" for t, r, _ in kept_links) + "\n"
        prefix_slash = prefix.rstrip("/") + "/"

        tmp_path = zip_path.with_suffix(".zip.tmp")
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zout:
            for info in kept_entries:
                norm = info.filename.strip("/")
                out_info = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                out_info.external_attr = info.external_attr
                out_info.compress_type = zipfile.ZIP_DEFLATED
                if info.is_dir():
                    if norm.startswith(("var/", "etc/", "tmp", "home")):
                        zout.writestr(out_info, b"", compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
                    continue
                if norm.startswith("var/lib/dpkg/info/") and norm.endswith(".list"):
                    raw_lines = zin.read(info.filename).decode("utf-8", "replace").splitlines()
                    filtered_lines = [
                        ln
                        for ln in raw_lines
                        if not (ln.startswith(prefix_slash) and is_trimmed_path(ln[len(prefix_slash) :], keep_pkgs))
                    ]
                    payload = ("\n".join(filtered_lines) + "\n").encode("utf-8")
                else:
                    payload = zin.read(info.filename)
                zout.writestr(out_info, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
            zout.writestr("var/lib/dpkg/status", new_status.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
            zout.writestr("SYMLINKS.txt", new_symlinks.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

    os.replace(tmp_path, zip_path)
    new_size = zip_path.stat().st_size
    sha256 = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    sums_path = zip_path.parent / "SHA256SUMS"
    sums_path.write_text(f"{sha256}  {zip_path.name}\n", encoding="utf-8", newline="\n")

    print(
        f"[OK] Pruned {zip_path.name}: {orig_size / 1048576:.2f} MB -> {new_size / 1048576:.2f} MB "
        f"(-{(1 - new_size / orig_size) * 100:.1f}%)"
    )
    print(
        f"[OK] Packages: {len(stanzas)} -> {len(keep_pkgs)} kept ({len(drop_pkgs)} dropped), "
        f"Symlinks: {len(raw_symlinks)} -> {len(kept_links)}, ELF64 verified: {checked_elfs} (0 missing DT_NEEDED)"
    )
    print(f"[OK] SHA256: {sha256}")


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: prune-termux-bootstrap.py <path/to/bootstrap-aarch64.zip> [extra_pkgs_csv]", file=sys.stderr)
        return 2
    zip_path = Path(sys.argv[1]).resolve()
    roots = list(DEFAULT_ROOT_PACKAGES)
    if len(sys.argv) >= 3 and sys.argv[2].strip():
        for extra in sys.argv[2].split(","):
            name = extra.strip()
            if name and name not in roots:
                roots.append(name)
    prune_bootstrap(zip_path, tuple(roots), EXPECTED_PREFIX)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
