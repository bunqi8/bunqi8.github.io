#!/usr/bin/env python3
"""
Direct Hugging Face Static Space Deploy Fallback for bunqi8/tv-frontend (bunqi8.github.io mirror).
Runs secret_guard.py + perf_guard.py, stages tv_frontend/public/, and force-pushes an
orphan commit to https://huggingface.co/spaces/bunqi8/tv-frontend using runtime
credentials from ~/.cache/huggingface/token (never stored in Git).
"""

import argparse
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)


def git_out(args, cwd=REPO_ROOT):
    return subprocess.check_output(["git"] + args, cwd=cwd).decode("utf-8", errors="replace").strip()


def run_pre_deploy_guards():
    subprocess.check_call([sys.executable, os.path.join(SCRIPT_DIR, "secret_guard.py"), "--all"], cwd=REPO_ROOT)
    subprocess.check_call([sys.executable, os.path.join(SCRIPT_DIR, "perf_guard.py"), "--all"], cwd=REPO_ROOT)


def assemble_site(site_dir):
    shutil.copytree(
        os.path.join(REPO_ROOT, "public"),
        site_dir,
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns(".DS_Store", "Thumbs.db"),
    )
    with open(os.path.join(site_dir, ".nojekyll"), "w", encoding="utf-8") as nf:
        nf.write("")
    with open(os.path.join(site_dir, "README.md"), "w", encoding="utf-8") as rf:
        rf.write(
            "---\n"
            "title: TV Frontend Shell\n"
            "sdk: static\n"
            "app_file: index.html\n"
            "pinned: false\n"
            "---\n\n"
            "Static boot shell mirror for `bunqi8/bunqi8.github.io`.\n"
        )
    return git_out(["log", "-1", "--format=%h"])


def push_to_hf_space(site_dir, space_id="bunqi8/tv-frontend", token_path="~/.cache/huggingface/token"):
    tok_file = os.path.expanduser(token_path)
    if not os.path.isfile(tok_file):
        raise FileNotFoundError(f"HF token file not found: {tok_file}")
    user = space_id.split("/")[0]
    remote_url = f"https://huggingface.co/spaces/{space_id}"

    with tempfile.TemporaryDirectory() as helper_dir:
        askpass = os.path.join(helper_dir, "askpass.sh")
        with open(askpass, "w", encoding="utf-8") as af:
            af.write(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                f"  *Username*) printf '%s' '{user}' ;;\n"
                f"  *) cat '{tok_file}' | tr -d '\\r\\n' ;;\n"
                "esac\n"
            )
        os.chmod(askpass, stat.S_IRWXU)

        env = os.environ.copy()
        env["GIT_ASKPASS"] = askpass
        env["GIT_TERMINAL_PROMPT"] = "0"

        subprocess.check_call(["git", "init", "-b", "main"], cwd=site_dir)
        subprocess.check_call(["git", "config", "user.name", user], cwd=site_dir)
        subprocess.check_call(["git", "config", "user.email", f"{user}@users.noreply.huggingface.co"], cwd=site_dir)
        subprocess.check_call(["git", "add", "-A"], cwd=site_dir)
        subprocess.check_call(["git", "commit", "-m", "deploy: sync tv_frontend static shell"], cwd=site_dir)
        subprocess.check_call(["git", "push", "--force", remote_url, "HEAD:refs/heads/main"], cwd=site_dir, env=env)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--space", default="bunqi8/tv-frontend", help="Target HF Space (<owner>/<name>)")
    ap.add_argument("--token-file", default="~/.cache/huggingface/token", help="Path to HF token file")
    args = ap.parse_args()

    run_pre_deploy_guards()
    with tempfile.TemporaryDirectory() as site_dir:
        short_sha = assemble_site(site_dir)
        push_to_hf_space(site_dir, space_id=args.space, token_path=args.token_file)
        print("HF_DEPLOY_OK", json.dumps({"space": args.space, "short_sha": short_sha}))


if __name__ == "__main__":
    main()
