"""Run with Python 3.10+ and OpenCode 2.4.5. No account or model API key is required."""
import argparse
import base64
import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, ProxyHandler, Request
from uuid import uuid4


class FixtureModel(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        last_user = next((m["content"] for m in reversed(messages) if m["role"] == "user"), "")
        if isinstance(last_user, list):
            last_user = "\n".join(p.get("text", "") for p in last_user)
        if last_user == "VERIFY_AUDIT_PRIVACY":
            self.server.followup_messages = messages
        text = "ok"
        if last_user.startswith("Extract persistent file approval preferences"):
            self.server.review_calls += 1
            item = json.loads(last_user.splitlines()[-1])[0]
            text = json.dumps([{"selector": item["file"], "evidence": [item["id"]], "inference": "inferred"}])
        task = re.search(r"TEST_(WRITE|APPEND) ([\w/.-]+) (\w+)", last_user)
        tool = None
        if task and messages[-1]["role"] == "user" and request.get("tools"):
            content = "old\n" + task[3] + "\n" if task[1] == "APPEND" else task[3]
            tool = {"index": 0, "id": "call_" + uuid4().hex, "type": "function",
                    "function": {"name": "write", "arguments": json.dumps({"path": task[2], "content": content})}}
        base = {"id": "fixture", "created": 1, "model": "local"}
        self.send_response(200)
        if not request.get("stream"):
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            reply = {"message": {"role": "assistant", "content": text}, "index": 0, "finish_reason": "stop"}
            self.wfile.write(json.dumps({**base, "object": "chat.completion", "choices": [reply],
                                         "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}}).encode())
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        body = {"tool_calls": [tool]} if tool else {"content": text}
        for delta, reason in [({"role": "assistant"}, None), (body, None), ({}, "tool_calls" if tool else "stop")]:
            choice = {"delta": delta, "index": 0, "finish_reason": reason}
            chunk = {**base, "object": "chat.completion.chunk", "choices": [choice]}
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def until(fn, label, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(0.08)
    raise TimeoutError(label)


class LocalHost:
    def __init__(self, binary, work, model_port, plugin_options=None, *, backend=None):
        self.backend_override = backend
        self.backend = backend or "taskauth"
        self.policy_state = work / ("service-state" if self.backend == "taskauth" else "state")
        self.binary = binary
        self.work = work
        self.project = work / "project"
        self.project.mkdir()
        config = work / "config" / "opencode"
        plugin_dir = config / "plugins" if plugin_options is None else work / "packages"
        plugin = plugin_dir / "opencode-personalized-approval"
        shutil.copytree(Path(__file__).resolve().parents[1], plugin, ignore=shutil.ignore_patterns("node_modules", ".git", "__pycache__"))
        (self.project / "opencode.json").write_text(json.dumps({
            **({"plugins": [{"package": str(plugin), "options": plugin_options}]} if plugin_options is not None else {}),
            "model": "fixture/local",
            "formatter": {"fixture": {
                "extensions": [".fmt"],
                "command": [sys.executable, "-c",
                            "import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text().upper())",
                            "$FILE"],
            }},
            "permissions": [{"action": "edit", "resource": "*", "effect": "ask"},
                            {"action": "edit", "resource": "docs/blocked.md", "effect": "deny"}],
            "providers": {"fixture": {"name": "Local fixture", "package": "@opencode/ai/providers/openai-compatible",
                           "settings": {"baseURL": f"http://127.0.0.1:{model_port}/v1", "apiKey": "offline"},
                           "models": {"local": {"name": "Local", "limit": {"context": 65536, "output": 4096}}}}},
        }))
        self.password = secrets.token_urlsafe(32)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.client = build_opener(ProxyHandler({}))

    def api(self, route, payload=None, method=None):
        auth = base64.b64encode(("opencode:" + self.password).encode()).decode()
        req = Request(f"http://127.0.0.1:{self.port}/api/{route}",
                      data=None if payload is None else json.dumps(payload).encode(), method=method,
                      headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"})
        try:
            with self.client.open(req, timeout=30) as r:
                data = r.read()
        except HTTPError as err:
            raise RuntimeError(f"API {route}: {err.code} {err.read().decode()[:500]}") from err
        return json.loads(data) if data.strip() else None

    @contextlib.contextmanager
    def policy_service(self, env):
        # Exercise the real plugin default even if the test runner has an override.
        if self.backend_override is None:
            env.pop("PERSONALIZED_APPROVAL_BACKEND", None)
        else:
            env["PERSONALIZED_APPROVAL_BACKEND"] = self.backend_override
        if self.backend == "local":
            yield
            return
        server = Path(__file__).resolve().parents[1] / "service/serve.py"
        # Keep the service's database separate to detect any accidental local write or fallback.
        with (self.work / "taskauth.log").open("a") as log:
            process = subprocess.Popen(
                [sys.executable, "-B", str(server), "--port", "0"], stdout=subprocess.PIPE, stderr=log,
                env={**env, "XDG_STATE_HOME": str(self.policy_state)}, text=True,
            )
            try:
                started = process.stdout.readline()
                if not started:
                    raise RuntimeError((self.work / "taskauth.log").read_text()[-1000:])
                env["PERSONALIZED_APPROVAL_PORT"] = started.strip().rsplit(":", 1)[1]
                self.service = process
                yield
            finally:
                process.terminate()
                process.wait(5)
                process.stdout.close()
                local = self.work / "state" / "opencode-personalized-approval"
                assert not list(local.glob("*.sqlite")), "plugin unexpectedly opened a local database"

    @contextlib.contextmanager
    def running(self):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("OPENCODE_")}
        env.update({f"XDG_{key}_HOME": str(self.work / key.lower()) for key in ["STATE", "CACHE", "CONFIG", "DATA"]})
        env.update(OPENCODE_SERVER_PASSWORD=self.password, NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost")
        with self.policy_service(env), (self.work / "host.log").open("w") as log:
            process = subprocess.Popen([self.binary, "serve", "--hostname", "127.0.0.1", "--port", str(self.port)],
                                       cwd=self.project, env=env, stdout=log, stderr=log)
            try:
                def ready():
                    try:
                        return self.api("location")
                    except (RuntimeError, URLError):
                        return False
                until(ready, "OpenCode startup")
                yield
            finally:
                process.terminate()
                try:
                    process.wait(5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()

    def session(self, inherit=False):
        options = {} if inherit else {"model": {"providerID": "fixture", "id": "local"}}
        return "session/" + self.api("session", options)["data"]["id"]


def verify(host, model):
    docs = host.project / "docs"
    docs.mkdir()
    guide = docs / "guide.md"
    guide.write_text("initial")
    blocked = docs / "blocked.md"
    blocked.write_text("original")
    def prompt(s, text):
        host.api(s + "/prompt", {"text": text})
    def write(s, filename, text):
        prompt(s, f"TEST_WRITE {docs / filename} {text}")
    def cmd(s, arg):
        host.api(s + "/command", {"name": "approval", "text": arg})
    def pending(s):
        return host.api(s + "/permission")["data"]
    def reply(s, decision):
        request = until(lambda: pending(s), "expected a permission prompt")[0]
        host.api(s + "/permission/" + request["id"] + "/reply", {"decision": decision})
    def idle(s):
        def check():
            session = host.api(s)["data"]
            return session["time"].get("idle", 0) >= session["time"].get("busy", 1)
        until(check, "expected session idle")
    with host.running():
        s = host.session(inherit=True)
        assert host.api(s)["data"]["subpath"] == "module"
        cmd(s, "help")
        cmd(s, "status")
        write(s, "guide.md", "first")
        reply(s, "once")
        until(lambda: guide.read_text() == "first", "first write")
        idle(s)
        expected_backend = "TaskAuth PDP/PAP" if host.backend == "taskauth" else "本地 SQLite"
        assert any(expected_backend in m.get("description", "") for m in host.api(s + "/context")["data"]
                   if m["type"] == "synthetic")
        cmd(s, "learn")
        dbpath = next((host.policy_state / "opencode-personalized-approval").glob("*.sqlite"))
        with contextlib.closing(sqlite3.connect(dbpath)) as db:
            rule, status = db.execute("SELECT id,status FROM rules WHERE selector='docs/guide.md'").fetchone()
            assert status == "candidate"
            cmd(s, "learn --model current")
            assert db.execute("SELECT COUNT(*) FROM reviews").fetchone()[0] == 1
            cmd(s, "show " + rule)
            def audit_message():
                return next((m for m in host.api(s + "/context")["data"] if m["type"] == "synthetic"
                             and rule in m.get("description", "") and '"reviews"' in m["description"]), None)
            prompt(s, "VERIFY_AUDIT_PRIVACY")
            shown = until(audit_message, "client-visible audit")
            detail = json.loads(shown["description"])
            assert detail["reviews"][0]["source"] == rule
            request_id = detail["evidence"][0]["reference"]
            assert request_id
            followup = until(lambda: getattr(model, "followup_messages", None), "next model request")
            sent = json.dumps(followup)
            assert rule not in sent and request_id not in sent and detail["evidence"][0]["id"] not in sent
            idle(s)
            cmd(s, "activate " + rule + " --selector docs/*.md")
            write(s, "guide.md", "second")
            until(lambda: guide.read_text() == "second", "activated wildcard")
            idle(s)
            prompt(s, "TEST_WRITE docs/guide.md relative")
            reply(s, "reject")
            idle(s)
            assert guide.read_text() == "second"
            cmd(s, "revoke " + rule + " --here")
            write(s, "guide.md", "third")
            reply(s, "reject")
            assert guide.read_text() == "second"
            idle(s)
            fork = "session/" + host.api(s + "/fork", {})["data"]["id"]
            prompt(fork, "本会话覆盖 `docs/guide.md`，还是问我。")
            until(lambda: db.execute("SELECT COUNT(*) FROM rules WHERE session=? AND status='revoked'",
                                     (fork.split("/")[1],)).fetchone()[0], "fork correction")
            write(fork, "guide.md", "stopped")
            reply(fork, "reject")
            assert guide.read_text() == "second"
            other = host.session()
            sample = docs / "sample.fmt"
            sample.write_text("old\n")
            cmd(other, "propose append docs/sample.fmt")
            append_id = db.execute("SELECT id FROM rules WHERE operation='append'").fetchone()[0]
            cmd(other, "activate " + append_id)
            prompt(other, f"TEST_APPEND {sample} added")
            reply(other, "once")
            idle(other)
            assert sample.read_text() == "OLD\nADDED\n"
            write(other, "blocked.md", "forbidden")
            until(lambda: any(m.get("type") == "assistant" and any(
                part.get("type") == "tool" for part in m.get("content", []))
                for m in host.api(other + "/context")["data"]), "native denied tool call")
            idle(other)
            assert blocked.read_text() == "original" and not pending(other)
            if host.backend == "taskauth":
                audit = dbpath.parent / "taskauth-audit.jsonl"
                rows = [json.loads(line) for line in audit.read_text().splitlines()]
                assert any(r.get("matched_rule_id") and r["decision"] == "allow" for r in rows)
                assert any(r["reason_code"] == "revoked" for r in rows)
                assert not any(r["request"]["context"]["file"] == "docs/blocked.md" for r in rows)
                assert not any(r["request"]["context"]["operation"] == "append" for r in rows)
                # Active wildcard still exists, but no offline approval is permitted.
                idle(other)
                host.service.terminate()
                host.service.wait(5)
                write(other, "guide.md", "offline")
                reply(other, "reject")
                idle(other)
                assert guide.read_text() == "second"
                print("PASS: TaskAuth audit, native boundaries and offline fallback")
    with host.running():
        write(s, "guide.md", "afterrestart")
        reply(s, "reject")
        assert guide.read_text() == "second"
    # Same Git project and resource name, different launch directory and approval database.
    sibling = host.project.parent / "sibling"
    (sibling / "docs").mkdir(parents=True)
    docs = sibling / "docs"
    guide = docs / "guide.md"
    guide.write_text("sibling original")
    host.project = sibling
    with host.running():
        other = host.session()
        cmd(other, "help")
        write(other, "guide.md", "change")
        reply(other, "reject")
        assert guide.read_text() == "sibling original"
    print("PASS: subdirectory isolation, audit privacy, inherited model, first-turn veto, formatter, native deny, restart")


def verify_automatic(host, model):
    with host.running():
        s = host.session(inherit=True)
        sid = s.split("/")[1]
        file = host.project / "ordinary.md"
        file.write_text("initial")
        before = model.review_calls
        host.api(s + "/prompt", {"text": f"TEST_WRITE {file} updated"})
        request = until(lambda: host.api(s + "/permission")["data"], "native request")[0]
        host.api(s + "/permission/" + request["id"] + "/reply", {"decision": "once"})
        database = next((host.policy_state / "opencode-personalized-approval").glob("*.sqlite"))
        with contextlib.closing(sqlite3.connect(database)) as db:
            def completed():
                return db.execute("SELECT count(*) FROM auto_reviews WHERE session=? AND owner IS NULL", (sid,)).fetchone()[0]
            until(completed, "automatic model review committed")
            previous_turn = db.execute("SELECT n FROM turns WHERE session=?", (sid,)).fetchone()[0]
            host.api(s + "/prompt", {"text": "continue normally"})
            until(lambda: db.execute("SELECT n FROM turns WHERE session=?", (sid,)).fetchone()[0] > previous_turn,
                  "second automatic learning tick")
            assert model.review_calls == before + 1
            host.api(s, method="DELETE")
            until(lambda: not db.execute("SELECT 1 FROM turns WHERE session=?", (sid,)).fetchone(), "deleted-session cleanup")
            assert completed() == 0
            assert db.execute("SELECT count(*) FROM reviews").fetchone()[0] == 1
            assert db.execute("SELECT count(*) FROM evidence JOIN links ON evidence.id=links.evidence").fetchone()[0] == 1
    print("PASS: periodic learning skips completed inputs; deleted-session cleanup preserves linked evidence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--opencode", default="opencode")
    parser.add_argument("--backend", choices=["local", "taskauth"],
                        help="Override the plugin backend. Omit to test the TaskAuth default.")
    args = parser.parse_args()
    binary = shutil.which(args.opencode)
    if not binary:
        parser.error("OpenCode executable missing")
    with tempfile.TemporaryDirectory(prefix="approval-e2e-") as work, ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as model:
        model.review_calls = 0
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            host = LocalHost(binary, Path(work).resolve(), model.server_port, backend=args.backend)
            # Launch in a Git subdirectory, with a project root distinct from the approval root.
            subprocess.run(["git", "init", "-q", str(host.project)], check=True)
            module = host.project / "module"
            module.mkdir()
            host.project = module
            verify(host, model)
            automatic = Path(work).resolve() / "automatic"
            automatic.mkdir()
            verify_automatic(LocalHost(binary, automatic, model.server_port, {
                "learnEvery": 1, "learnModel": "current", "pruneDeletedSessions": True,
            }, backend=args.backend), model)
        finally:
            model.shutdown()
            thread.join()
