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
        text = "ok"
        if last_user.startswith("Extract persistent file approval preferences"):
            item = json.loads(last_user.splitlines()[-1])[0]
            text = json.dumps([{"selector": item["file"], "evidence": [item["id"]], "inference": "inferred"}])
        task = re.search(r"TEST_WRITE ([\w/.-]+) (\w+)", last_user)
        tool = None
        if task and messages[-1]["role"] == "user" and request.get("tools"):
            tool = {"index": 0, "id": "call_" + uuid4().hex, "type": "function",
                    "function": {"name": "write", "arguments": json.dumps({"path": task[1], "content": task[2]})}}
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
    def __init__(self, binary, work, model_port):
        self.binary = binary
        self.work = work
        self.project = work / "project"
        self.project.mkdir()
        config = work / "config" / "opencode"
        plugin = config / "plugins" / "opencode-personalized-approval"
        shutil.copytree(Path(__file__).resolve().parents[1], plugin, ignore=shutil.ignore_patterns("node_modules", ".git", "__pycache__"))
        (self.project / "opencode.json").write_text(json.dumps({
            "model": "fixture/local",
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

    def api(self, route, payload=None):
        auth = base64.b64encode(("opencode:" + self.password).encode()).decode()
        req = Request(f"http://127.0.0.1:{self.port}/api/{route}",
                      data=None if payload is None else json.dumps(payload).encode(),
                      headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"})
        try:
            with self.client.open(req, timeout=30) as r:
                data = r.read()
        except HTTPError as err:
            raise RuntimeError(f"API {route}: {err.code} {err.read().decode()[:500]}") from err
        return json.loads(data) if data.strip() else None

    @contextlib.contextmanager
    def running(self):
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("OPENCODE_")}
        env.update({f"XDG_{key}_HOME": str(self.work / key.lower()) for key in ["STATE", "CACHE", "CONFIG", "DATA"]})
        env.update(OPENCODE_SERVER_PASSWORD=self.password, NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost")
        with (self.work / "host.log").open("w") as log:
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

    def session(self):
        return "session/" + self.api("session", {"model": {"providerID": "fixture", "id": "local"}})["data"]["id"]


def verify(host):
    docs = host.project / "docs"
    docs.mkdir()
    guide = docs / "guide.md"
    guide.write_text("initial")
    blocked = docs / "blocked.md"
    blocked.write_text("original")
    def prompt(s, text):
        host.api(s + "/prompt", {"text": text})
    def write(s, filename, text):
        prompt(s, f"TEST_WRITE docs/{filename} {text}")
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
        s = host.session()
        write(s, "guide.md", "first")
        reply(s, "once")
        until(lambda: guide.read_text() == "first", "first write")
        idle(s)
        cmd(s, "learn")
        dbpath = next((host.work / "state" / "opencode-personalized-approval").glob("*.sqlite"))
        with contextlib.closing(sqlite3.connect(dbpath)) as db:
            rule, status = db.execute("SELECT id,status FROM rules WHERE selector='docs/guide.md'").fetchone()
            assert status == "candidate"
            cmd(s, "learn --model current")
            assert db.execute("SELECT COUNT(*) FROM reviews").fetchone()[0] == 1
            cmd(s, "activate " + rule + " --selector docs/*.md")
            write(s, "guide.md", "second")
            until(lambda: guide.read_text() == "second", "activated wildcard")
            idle(s)
            cmd(s, "revoke " + rule + " --here")
            write(s, "guide.md", "third")
            reply(s, "reject")
            assert guide.read_text() == "second"
            idle(s)
            fork = "session/" + host.api(s + "/fork", {})["data"]["id"]
            write(fork, "guide.md", "forked")
            until(lambda: guide.read_text() == "forked", "fork uses shared rule")
            idle(fork)
            prompt(fork, "本会话覆盖 `docs/guide.md` 还是先问我。")
            until(lambda: db.execute("SELECT COUNT(*) FROM rules WHERE session=? AND status='revoked'",
                                     (fork.split("/")[1],)).fetchone()[0], "fork correction")
            write(fork, "guide.md", "stopped")
            reply(fork, "reject")
            assert guide.read_text() == "forked"
            other = host.session()
            write(other, "blocked.md", "forbidden")
            until(lambda: any(m.get("type") == "assistant" and any(
                part.get("type") == "tool" for part in m.get("content", []))
                for m in host.api(other + "/context")["data"]), "native denied tool call")
            idle(other)
            assert blocked.read_text() == "original" and not pending(other)
    with host.running():
        write(s, "guide.md", "afterrestart")
        reply(s, "reject")
        assert guide.read_text() == "forked"
    print("PASS: discovery, native approval, local/model learning, activation, revocation, fork, native deny, restart")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--opencode", default="opencode")
    binary = shutil.which(parser.parse_args().opencode)
    if not binary:
        parser.error("OpenCode executable missing")
    with tempfile.TemporaryDirectory(prefix="approval-e2e-") as work, ThreadingHTTPServer(("127.0.0.1", 0), FixtureModel) as model:
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            verify(LocalHost(binary, Path(work), model.server_port))
        finally:
            model.shutdown()
            thread.join()
