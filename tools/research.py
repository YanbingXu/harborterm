"""M0 open-source feasibility experiments; called only by ./tools/project.

No GUI launch, SSH connection, personal credentials, or system installation.
Sources are pinned, isolated under ignored artifacts, and never production deps.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import signal
import subprocess
import tarfile
import time
import urllib.request
from pathlib import Path

CANDIDATES = {
    "nimbusterm": ("maestro-37/nimbusterm", "bca25005e206c5af52ce95dcd5467cc019a0e9d7"),
    "runic-ssh": ("marciopaiva/runic-ssh", "bf136f31e0eac9d96d936b90c5f9f0a676d8e726"),
    "termalith": ("mehaskari/Termalith", "43c629a726df285d16d00226d673436e685a76f5"),
}


def source_dir(root, candidate):
    return root / ".artifacts/research/sources" / (candidate + "-" + CANDIDATES[candidate][1][:12])


def safe_env(root, source):
    original_home = Path.home()
    isolated = root / ".artifacts/research/environment" / source.name
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
           "LANG": "en_US.UTF-8", "CI": "true", "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0",
           "RUSTUP_HOME": str(original_home / ".rustup"),
           "RUSTUP_TOOLCHAIN": "1.101.0"}
    for name, relative in {"HOME": "home", "TMPDIR": "tmp", "CARGO_HOME": "cargo",
                           "XDG_CACHE_HOME": "cache", "XDG_CONFIG_HOME": "config",
                           "XDG_DATA_HOME": "data", "npm_config_cache": "npm"}.items():
        path = isolated / relative
        path.mkdir(parents=True, exist_ok=True)
        env[name] = str(path)
    return env


def execute(command, cwd, env, log, sanitize, timeout=900):
    print("START " + json.dumps(command), flush=True)
    started = time.monotonic()
    try:
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, start_new_session=True)
    except FileNotFoundError as exc:
        log.write_text(sanitize(str(exc)) + "\n")
        return {"command": command, "exit_code": 127, "result": "BLOCKED"}
    try:
        output, _ = proc.communicate(timeout=timeout)
        code = proc.returncode
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            output, _ = proc.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            output, _ = proc.communicate()
        code = 124
    log.write_text(sanitize(output or ""), encoding="utf-8")
    print("DONE exit=" + str(code) + " log=" + str(log), flush=True)
    return {"command": command, "exit_code": code,
            "elapsed_seconds": round(time.monotonic() - started, 3),
            "result": "PASS" if code == 0 else "FAIL"}


def run(args, api):
    root = api["REPO_ROOT"]
    repo, revision = CANDIDATES[args.candidate]
    source = source_dir(root, args.candidate)
    run_dir = api["create_run_dir"]("research-" + args.action + "-" + args.candidate)
    snapshot = api["capture_source_snapshot"](run_dir)
    artifacts = [str(snapshot.relative_to(root))]
    metrics = {"candidate_repository": repo, "candidate_commit": revision,
               "candidate_source_dir": str(source.relative_to(root)),
               "source_snapshot_sha256": api["sha256_file"](snapshot),
               "gui_executed": False, "ssh_executed": False,
               "scope": "source acquisition or build feasibility only; not HarborTerm acceptance"}
    result = "FAIL"
    try:
        if args.action == "environment":
            app = Path("/Applications/Docker.app")
            if not app.is_dir():
                result = "BLOCKED"
                raise RuntimeError("Docker Desktop app is not installed at /Applications/Docker.app")
            env = safe_env(root, source)
            log = run_dir / "docker-desktop-start.log"
            step = execute(["/usr/bin/open", "-a", str(app)], root, env, log, api["sanitize_text"], timeout=30)
            artifacts.append(str(log.relative_to(root)))
            metrics["start_step"] = step
            if step["result"] != "PASS":
                raise RuntimeError("Docker Desktop launch failed")
            candidates = [Path("/var/run/docker.sock"), Path.home() / ".docker/run/docker.sock"]
            deadline = time.monotonic() + 60
            sock = None
            while time.monotonic() < deadline:
                sock = next((p for p in candidates if p.exists()), None)
                if sock:
                    break
                time.sleep(1)
            if not sock:
                result = "BLOCKED"
                raise RuntimeError("Docker launched but no local socket became available within 60 seconds")
            config = run_dir / "empty-docker-config"
            config.mkdir()
            command = ["/usr/local/bin/docker", "--config", str(config), "--host", "unix://" + str(sock), "info", "--format", "{{json .ServerVersion}}"]
            log = run_dir / "docker-local-info.log"
            step = execute(command, root, env, log, api["sanitize_text"], timeout=30)
            artifacts.append(str(log.relative_to(root)))
            metrics["local_info_step"] = step
            metrics["local_socket"] = str(sock)
            result = step["result"]
        elif args.action == "fetch":
            if source.exists():
                raise RuntimeError("Source directory already exists; refusing overwrite or hidden retry")
            url = "https://codeload.github.com/" + repo + "/tar.gz/" + revision
            request = urllib.request.Request(url, headers={"User-Agent": "HarborTerm-M0-research"})
            with urllib.request.urlopen(request, timeout=90) as response:
                archive = response.read(64 * 1024 * 1024 + 1)
            if len(archive) > 64 * 1024 * 1024:
                raise RuntimeError("Archive exceeds 64 MiB research bound")
            archive_path = run_dir / "upstream.tar.gz"
            archive_path.write_bytes(archive)
            metrics.update({"download_url": url, "archive_sha256": hashlib.sha256(archive).hexdigest(),
                            "archive_bytes": len(archive)})
            artifacts.append(str(archive_path.relative_to(root)))
            with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
                members = tar.getmembers()
                top = {m.name.split("/")[0] for m in members}
                if len(top) != 1 or any(not (m.isfile() or m.isdir()) for m in members):
                    raise RuntimeError("Archive must have one root and only regular files/directories")
                if sum(m.size for m in members) > 256 * 1024 * 1024:
                    raise RuntimeError("Expanded source exceeds 256 MiB research bound")
                for m in members:
                    if Path(m.name).is_absolute() or ".." in Path(m.name).parts:
                        raise RuntimeError("Unsafe archive path")
                extraction = run_dir / "extract"
                extraction.mkdir()
                tar.extractall(extraction, filter="data")
            source.parent.mkdir(parents=True, exist_ok=True)
            (extraction / next(iter(top))).rename(source)
            receipt = {"repository": repo, "commit": revision, "archive_sha256": metrics["archive_sha256"]}
            (source / ".harborterm-source.json").write_text(json.dumps(receipt, indent=2) + "\n")
            metrics["upstream_license_sha256"] = api["sha256_file"](source / "LICENSE")
            result = "PASS"
        else:
            if not source.is_dir():
                result = "BLOCKED"
                raise RuntimeError("Pinned source missing; run the explicit research fetch first")
            receipt = json.loads((source / ".harborterm-source.json").read_text())
            if receipt["commit"] != revision or receipt["repository"] != repo:
                raise RuntimeError("Source receipt does not match the fixed candidate")
            metrics["upstream_archive_sha256"] = receipt["archive_sha256"]
            env = safe_env(root, source)
            cargo = str(Path.home() / ".cargo/bin/cargo")
            if args.candidate == "nimbusterm":
                steps = [
                    ["swift", "build", "-c", "release", "--force-resolved-versions", "--product", "NimbusTerm"],
                    ["swift", "build", "-c", "release", "--force-resolved-versions", "--product", "NimbusCoreSelfTest"],
                    [str(source / ".build/release/NimbusCoreSelfTest")],
                ]
            elif args.candidate == "termalith":
                pnpm = ["npx", "--yes", "--package=pnpm@12.16.1", "pnpm"]
                steps = [pnpm + ["install", "--frozen-lockfile", "--ignore-scripts"],
                         pnpm + ["--filter", "@termalith/desktop", "typecheck"],
                         pnpm + ["--filter", "@termalith/desktop", "build"],
                         [cargo, "build", "--locked", "-p", "termalith-desktop"]]
            else:
                pnpm = ["npx", "--yes", "--package=pnpm@11.22.0", "pnpm"]
                steps = [pnpm + ["install", "--frozen-lockfile", "--ignore-scripts"],
                         pnpm + ["typecheck"], pnpm + ["build"],
                         [cargo, "build", "--locked", "--manifest-path", "src-tauri/Cargo.toml"]]
            if args.action == "test":
                if args.candidate == "nimbusterm":
                    steps = [
                        ["swift", "build", "-c", "release", "--force-resolved-versions", "--product", "NimbusCoreSelfTest"],
                        [str(source / ".build/release/NimbusCoreSelfTest")],
                    ]
                elif args.candidate == "termalith":
                    steps = [[cargo, "test", "--locked", "-p", "protocol-ssh", "--lib", "x11::tests"]]
                else:
                    result = "BLOCKED"
                    raise RuntimeError("No reviewed credential-free test selection for this candidate")
            outcomes = []
            for index, command in enumerate(steps, 1):
                log = run_dir / ("step-" + str(index) + ".log")
                outcome = execute(command, source, env, log, api["sanitize_text"])
                artifacts.append(str(log.relative_to(root)))
                outcomes.append(outcome)
                if outcome["result"] != "PASS":
                    break
            metrics["steps"] = outcomes
            metrics["remaining_steps_not_run"] = len(steps) - len(outcomes)
            result = "PASS" if len(outcomes) == len(steps) and all(x["result"] == "PASS" for x in outcomes) else outcomes[-1]["result"]
            if result == "PASS" and args.action == "build":
                binary = source / {
                    "nimbusterm": ".build/release/NimbusTerm",
                    "runic-ssh": "src-tauri/target/debug/runic-ssh",
                    "termalith": "target/debug/termalith-desktop",
                }[args.candidate]
                metrics["candidate_binary_sha256"] = api["sha256_file"](binary)
                metrics["candidate_binary_bytes"] = binary.stat().st_size
    except Exception as exc:
        if result != "BLOCKED":
            result = "FAIL"
        metrics["error"] = api["sanitize_text"](str(exc))
        print(metrics["error"], flush=True)
    record = api["make_evidence"](
        test_id="RESEARCH-" + args.candidate.upper() + "-" + args.action.upper(),
        result=result, attempts=1, build_profile="release" if args.candidate == "nimbusterm" else "dev",
        metrics=metrics, artifacts=artifacts,
        notes="M0 open-source feasibility; not a production feature or independent SSH/GUI acceptance.")
    (run_dir / "evidence.json").write_text(json.dumps(record, indent=2) + "\n")
    print(json.dumps(record, indent=2), flush=True)
    return 0 if result == "PASS" else 1
