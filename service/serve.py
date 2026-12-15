"""Run an OpenCode-only TaskAuth PDP/PAP on loopback. No OpenClaw gateway required."""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from http.server import ThreadingHTTPServer
from pathlib import Path

from taskauth.runtime import RuntimeDecision, RuntimePDP
from taskauth.server import Handler
from taskauth.store import PolicyStore


NAME = "opencode-personalized-approval"
PAP = frozenset({
    "status", "rules/list", "rules/show", "rules/propose", "rules/activate", "rules/revoke",
    "prompt", "evidence", "turn", "prune", "learn",
    "reviews/input", "reviews/reserve", "reviews/commit", "reviews/release",
})
TOOLS = {"write": {"create", "overwrite"}, "edit": {"edit"}, "patch": {"create", "edit"}}


def state_dir() -> Path:
    return Path(os.getenv("XDG_STATE_HOME") or Path.home() / ".local/state") / NAME


def user_key() -> bytes:
    config = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / NAME
    config.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = config / "taskauth.key"
    try:
        with path.open("xb") as f:
            f.write(secrets.token_bytes(32))
    except FileExistsError:
        pass
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        raise ValueError("taskauth.key must be a private regular file (0600)")
    key = path.read_bytes()
    if len(key) != 32:
        raise ValueError("invalid taskauth.key")
    return key


class Worker:
    """One local SQLite worker per service. A request and its reply share the same lock."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = subprocess.Popen(
            ["node", str(Path(__file__).with_name("worker.js"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
        )
        if self.proc.stdout.readline() != "ready\n":
            self.close()
            raise RuntimeError("Cannot start SQLite worker. Node.js 22.13+ is required.")

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdout.close()

    def call(self, method, workspace, session, data):
        if not isinstance(workspace, str) or not re.fullmatch("[0-9a-f]{64}", workspace):
            raise ValueError("invalid workspace")
        if not isinstance(session, str) or not session or not isinstance(data, dict):
            raise ValueError("invalid approval context")
        request = dict(method=method, workspace=workspace, session=session, data=data)
        with self.lock:
            if self.proc.poll() is not None:
                raise RuntimeError("worker unavailable")
            self.proc.stdin.write(json.dumps(request) + "\n")
            self.proc.stdin.flush()
            line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("worker unavailable")
        response = json.loads(line)
        if "error" in response:
            raise ValueError(response["error"])
        return response["result"]


@dataclass(frozen=True)
class ApprovalDecision(RuntimeDecision):
    matched_rule_id: str | None = None
    veto_rule_id: str | None = None

    def to_json(self):
        return {**super().to_json(), "purpose": "approval:skip",
                "matched_rule_id": self.matched_rule_id, "veto_rule_id": self.veto_rule_id}


class ApprovalPolicyStore(PolicyStore):
    """PAP extension. Keep OpenCode lifecycle and evidence outside the static JSON maps."""

    def __init__(self, root):
        super().__init__(root / "taskauth-policy", root / "taskauth-audit.jsonl")
        self.worker = Worker()

    def manage(self, method, payload):
        if method not in PAP:
            raise ValueError("unknown PAP operation")
        return self.worker.call(method, payload.get("workspace"), payload.get("session"), payload.get("data"))

    def decide(self, workspace, session, record):
        return self.worker.call("decide", workspace, session, record)


class ApprovalApp:
    def __init__(self):
        # TaskAuth handlers with PMS support must use the registered OpenCode adapter.
        self.pms = None
        root = state_dir()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.key = user_key()
        self.nonces = {}
        self.auth_lock = threading.Lock()
        # Use upstream routing, contracts and JSONL audit, with only this scenario registered.
        self.store = ApprovalPolicyStore(root)
        self.runtime_pdp = RuntimePDP(self.store)
        self.runtime_pdp.register("opencode", self.authorize)

    @staticmethod
    def authorize(request, store):
        ctx = request.context
        tool = request.resource.id
        if (request.principal.type != "Agent" or request.principal.id != "opencode"
                or ctx.get("purpose") != "approval:skip" or request.intents or ctx["skill"] is not None):
            raise ValueError("invalid OpenCode approval request")
        op, file = ctx.get("operation"), ctx.get("file")
        if not isinstance(op, str) or op not in TOOLS.get(tool, ()) or not isinstance(file, str):
            raise ValueError("unsupported tool or operation")
        normalized = json.dumps([op, file], ensure_ascii=False, separators=(",", ":")).encode()
        if hashlib.sha256(normalized).hexdigest() != ctx["arguments_sha256"]:
            raise ValueError("invalid action digest")
        result = store.decide(ctx.get("workspace"), request.context_text("session_key"), {
            "message": request.context_text("message"), "call": request.context_text("call"),
            "operation": op, "file": file,
        })
        matched, veto = result.get("matched"), result.get("veto")
        code = "personalized_rule_matched" if matched else "revoked" if veto else "no_match"
        return ApprovalDecision(
            decision="allow" if matched else "deny", decision_id=uuid.uuid4().hex,
            policy_version="opencode:" + result["version"], resource=tool, reason_code=code,
            reason="skip this prompt" if matched else "preserve native approval",
            matched_rule_id=matched, veto_rule_id=veto,
        )

    def authenticate(self, path, headers, body):
        stamp = headers.get("x-approval-time", "")
        nonce = headers.get("x-approval-nonce", "")
        now = int(time.time() * 1000)
        if not re.fullmatch("[0-9]{13}", stamp) or abs(now - int(stamp)) > 30_000:
            return False
        if not re.fullmatch("[a-f0-9-]{36}", nonce):
            return False
        expected = sign(self.key, "POST", path, stamp, nonce, body)
        supplied = headers.get("x-approval-signature", "")
        if not supplied.isascii() or not hmac.compare_digest(expected, supplied):
            return False
        with self.auth_lock:
            self.nonces = {n: exp for n, exp in self.nonces.items() if exp >= now}
            if nonce in self.nonces:
                return False
            self.nonces[nonce] = int(stamp) + 30_000
        return True


def sign(key, *fields):
    return hmac.new(key, "\n".join(fields).encode(), hashlib.sha256).hexdigest()


class ApprovalHandler(Handler):
    # Do not expose unrelated TaskAuth policy, token or OpenClaw endpoints on this listener.
    protocol_version = "HTTP/1.0"

    def do_GET(self):
        if self.path == "/healthz":
            ok = self.app.store.worker.proc.poll() is None
            return super()._send(200 if ok else 503, {"status": "ok" if ok else "unavailable"})
        super()._send(404, {"error": "not found"})

    def do_PUT(self):
        super()._send(405, {"error": "not supported"})

    def _read_json(self):
        return self.payload

    def _send(self, code, body):
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        signature = sign(self.app.key, "RESPONSE", self.path, self.nonce, str(code), raw)
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw.encode())))
        self.send_header("X-Approval-Signature", signature)
        self.end_headers()
        self.wfile.write(raw.encode())

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def do_POST(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 4 * 1024 * 1024:
                return super()._send(413, {"error": "invalid body length"})
            body = self.rfile.read(size).decode("utf-8")
            if not self.app.authenticate(self.path, self.headers, body):
                return super()._send(401, {"error": "invalid signature or stale request"})
        except (ValueError, OSError):
            return super()._send(400, {"error": "invalid request"})
        self.nonce = self.headers["x-approval-nonce"]
        try:
            self.payload = json.loads(body)
            if not isinstance(self.payload, dict):
                raise ValueError("invalid request body")
            if self.path == "/v1/authorize":
                # Inherited TaskAuth handler parses the request, dispatches the adapter,
                # writes the decision audit and sends RuntimeDecision.to_json().
                return self._handle_authorize()
            method = self.path.removeprefix("/v1/approval/")
            if not self.path.startswith("/v1/approval/") or method not in PAP:
                return self._send(404, {"error": "unknown PAP operation"})
            result = self.app.store.manage(method, self.payload)
            return self._send(200, {"result": result})
        except (KeyError, TypeError, ValueError) as exc:
            self._send(400, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            self._send(503, {"error": "approval service unavailable"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=int(os.getenv("PERSONALIZED_APPROVAL_PORT", "8788")))
    args = parser.parse_args()
    os.umask(0o077)
    with ThreadingHTTPServer(("127.0.0.1", args.port), ApprovalHandler) as server:
        server.app = ApprovalApp()
        try:
            print(f"OpenCode TaskAuth listening on http://127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.app.store.worker.close()


if __name__ == "__main__":
    main()
