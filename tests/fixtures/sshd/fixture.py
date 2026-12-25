#!/usr/bin/env python3
"""Isolated, zero-personal-asset OpenSSH server fixture for HarborTerm M0-0+.

Strictly avoids reading ~/.ssh/, personal Keychain, or touching port 22.
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any


SSHD_BIN = "/usr/sbin/sshd"
SSH_BIN = "/usr/bin/ssh"
SFTP_BIN = "/usr/bin/sftp"
SSH_KEYGEN_BIN = "/usr/bin/ssh-keygen"
SFTP_SERVER_BIN = "/usr/libexec/sftp-server"


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_port(port: int, timeout_s: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return True
        time.sleep(0.05)
    return False


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


class IsolatedSshdFixture:
    def __init__(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="harborterm-sshd-"))
        os.chmod(self.root, 0o700)
        self.user = getpass.getuser()
        self.port = pick_free_port()
        self.host_key = self.root / "ssh_host_ed25519_key"
        self.client_key = self.root / "client_ed25519"
        self.authorized_keys = self.root / "authorized_keys"
        self.known_hosts = self.root / "known_hosts"
        self.bad_known_hosts = self.root / "bad_known_hosts"
        self.sshd_config = self.root / "sshd_config"
        self.pid_file = self.root / "sshd.pid"
        self.log_file = self.root / "sshd.log"
        self.remote_dir = self.root / "remote_root"
        self.remote_dir.mkdir(mode=0o700)
        self.proc: subprocess.Popen[bytes] | None = None

    def _run(self, cmd: list[str], timeout: float = 15.0) -> subprocess.CompletedProcess[str]:
        env = {
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": str(self.root),
            "LANG": "en_US.UTF-8",
        }
        return subprocess.run(
            cmd,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    def setup(self) -> None:
        for key_path in (self.host_key, self.client_key):
            res = self._run([SSH_KEYGEN_BIN, "-q", "-t", "ed25519", "-N", "", "-f", str(key_path)])
            if res.returncode != 0:
                raise RuntimeError(f"ssh-keygen failed: {res.stderr.strip()}")
            os.chmod(key_path, 0o600)

        client_pub = (self.client_key.with_suffix(".pub")).read_text(encoding="utf-8").strip()
        self.authorized_keys.write_text(client_pub + "\n", encoding="utf-8")
        os.chmod(self.authorized_keys, 0o600)

        host_pub = (self.host_key.with_suffix(".pub")).read_text(encoding="utf-8").strip()
        parts = host_pub.split()
        self.known_hosts.write_text(f"[127.0.0.1]:{self.port} {parts[0]} {parts[1]}\n", encoding="utf-8")
        os.chmod(self.known_hosts, 0o600)

        # Generate a second unrelated key for negative host-key mismatch verification
        wrong_key = self.root / "wrong_host_ed25519"
        self._run([SSH_KEYGEN_BIN, "-q", "-t", "ed25519", "-N", "", "-f", str(wrong_key)])
        wrong_pub = wrong_key.with_suffix(".pub").read_text(encoding="utf-8").strip().split()
        self.bad_known_hosts.write_text(
            f"[127.0.0.1]:{self.port} {wrong_pub[0]} {wrong_pub[1]}\n", encoding="utf-8"
        )
        os.chmod(self.bad_known_hosts, 0o600)

        config_text = "\n".join(
            [
                f"Port {self.port}",
                "ListenAddress 127.0.0.1",
                f"HostKey {self.host_key}",
                f"PidFile {self.pid_file}",
                f"AuthorizedKeysFile {self.authorized_keys}",
                f"AllowUsers {self.user}",
                "UsePAM no",
                "PasswordAuthentication no",
                "KbdInteractiveAuthentication no",
                "PubkeyAuthentication yes",
                "PermitRootLogin no",
                "StrictModes no",
                "AllowAgentForwarding no",
                "AllowTcpForwarding yes",
                "X11Forwarding no",
                "LogLevel VERBOSE",
                f"Subsystem sftp {SFTP_SERVER_BIN}",
                "",
            ]
        )
        self.sshd_config.write_text(config_text, encoding="utf-8")
        os.chmod(self.sshd_config, 0o600)

    def start(self) -> int:
        self.setup()
        log_fh = self.log_file.open("wb")
        self.proc = subprocess.Popen(
            [SSHD_BIN, "-D", "-e", "-f", str(self.sshd_config)],
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(self.root)},
            start_new_session=True,
        )
        if not wait_for_port(self.port, timeout_s=5.0):
            log_text = self.log_file.read_text(encoding="utf-8", errors="replace") if self.log_file.exists() else ""
            self.stop()
            raise RuntimeError(f"Isolated sshd failed to listen on 127.0.0.1:{self.port}. Log:\n{log_text}")
        return self.proc.pid

    def base_ssh_opts(self, known_hosts_path: Path | None = None) -> list[str]:
        kh = known_hosts_path or self.known_hosts
        return [
            "-F", "/dev/null",
            "-o", "BatchMode=yes",
            "-o", "IdentitiesOnly=yes",
            "-o", "StrictHostKeyChecking=yes",
            "-o", f"UserKnownHostsFile={kh}",
            "-o", "ConnectTimeout=5",
            "-i", str(self.client_key),
        ]

    def run_self_test(self) -> dict[str, Any]:
        metrics: dict[str, Any] = {"port": self.port}
        t0 = time.monotonic()

        # 1. Positive SSH command execution
        ssh_cmd = [
            SSH_BIN,
            *self.base_ssh_opts(),
            "-p", str(self.port),
            f"{self.user}@127.0.0.1",
            "echo HARBORTERM_SSH_OK",
        ]
        res_ssh = self._run(ssh_cmd)
        if res_ssh.returncode != 0 or "HARBORTERM_SSH_OK" not in res_ssh.stdout:
            return {
                "ok": False,
                "stage": "ssh_exec",
                "returncode": res_ssh.returncode,
                "stderr": res_ssh.stderr.strip(),
            }

        # 2. Positive SFTP upload & download SHA-256 verification
        src_file = self.root / "upload_payload.bin"
        dst_file = self.root / "download_payload.bin"
        src_file.write_bytes(os.urandom(65536))
        expected_sha = sha256_file(src_file)
        remote_target = self.remote_dir / "payload.bin"
        batch_file = self.root / "sftp_batch.txt"
        batch_file.write_text(
            f"put {src_file} {remote_target}\nget {remote_target} {dst_file}\n",
            encoding="utf-8",
        )
        sftp_cmd = [
            SFTP_BIN,
            *self.base_ssh_opts(),
            "-P", str(self.port),
            "-b", str(batch_file),
            f"{self.user}@127.0.0.1",
        ]
        res_sftp = self._run(sftp_cmd)
        if res_sftp.returncode != 0 or not dst_file.exists():
            return {
                "ok": False,
                "stage": "sftp_roundtrip",
                "returncode": res_sftp.returncode,
                "stderr": res_sftp.stderr.strip(),
            }
        actual_sha = sha256_file(dst_file)
        if actual_sha != expected_sha:
            return {
                "ok": False,
                "stage": "sftp_sha256_mismatch",
                "expected": expected_sha,
                "actual": actual_sha,
            }

        # 3. Negative host-key mismatch test (must FAIL with non-zero exit)
        bad_cmd = [
            SSH_BIN,
            *self.base_ssh_opts(self.bad_known_hosts),
            "-p", str(self.port),
            f"{self.user}@127.0.0.1",
            "echo SHOULD_NOT_RUN",
        ]
        res_bad = self._run(bad_cmd)
        host_key_blocked = res_bad.returncode != 0 and "SHOULD_NOT_RUN" not in res_bad.stdout
        if not host_key_blocked:
            return {
                "ok": False,
                "stage": "negative_host_key_check",
                "error": "Host key mismatch was NOT blocked!",
            }

        metrics["elapsed_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
        metrics["sftp_bytes"] = 65536
        metrics["sftp_sha256_match"] = True
        metrics["negative_host_key_blocked"] = True
        return {"ok": True, "metrics": metrics}

    def stop(self) -> dict[str, Any]:
        leaked = False
        pid = self.proc.pid if self.proc else None
        if self.proc and self.proc.poll() is None:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                self.proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.proc.wait(timeout=2.0)

        if pid is not None:
            try:
                os.kill(pid, 0)
                leaked = True
            except ProcessLookupError:
                leaked = False

        shutil.rmtree(self.root, ignore_errors=True)
        temp_removed = not self.root.exists()
        return {"pid": pid, "process_leaked": leaked, "temp_removed": temp_removed}


def main() -> int:
    parser = argparse.ArgumentParser(description="HarborTerm isolated OpenSSH test fixture")
    parser.add_argument("action", choices=["self-test"], help="Action to run")
    parser.add_argument("--runs", type=int, default=1, help="Number of consecutive cold runs")
    args = parser.parse_args()

    results = []
    all_ok = True
    for run_idx in range(1, args.runs + 1):
        fixture = IsolatedSshdFixture()
        try:
            pid = fixture.start()
            res = fixture.run_self_test()
            teardown = fixture.stop()
            run_ok = bool(res.get("ok")) and not teardown["process_leaked"] and teardown["temp_removed"]
            results.append({"run": run_idx, "pid": pid, "ok": run_ok, "test": res, "teardown": teardown})
            if not run_ok:
                all_ok = False
        except Exception as exc:
            teardown = fixture.stop()
            results.append({"run": run_idx, "ok": False, "error": str(exc), "teardown": teardown})
            all_ok = False

    print(json.dumps({"ok": all_ok, "runs": args.runs, "results": results}, indent=2))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
