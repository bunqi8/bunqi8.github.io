#!/usr/bin/env python3
"""
Direct Hugging Face Static Space Deploy Fallback for bunqi8/tv-frontend (bunqi8.github.io mirror).
Runs secret_guard.py + perf_guard.py with incremental SHA caching, exports clean
committed HEAD public/ ONLY (never untracked files), stamps security_audit.json,
re-scans 100% of assembled files, and force-pushes to https://huggingface.co/spaces/bunqi8/tv-frontend.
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


def _resolve_git_common_dir(repo_root):
    try:
        out = subprocess.check_output(["git", "-C", repo_root, "rev-parse", "--git-common-dir"], text=True).strip()
        if out:
            return os.path.abspath(os.path.join(repo_root, out) if not os.path.isabs(out) else out)
    except Exception:
        pass
    return os.path.join(repo_root, ".git")


GIT_COMMON_DIR = _resolve_git_common_dir(REPO_ROOT)
CACHE_FILE = os.path.join(GIT_COMMON_DIR, "tv_security_cache.json")
DIR_CACHE_FILE = os.path.join(GIT_COMMON_DIR, "tv_hf_dir_cache.json")
HISTORY_CACHE_FILE = os.path.join(GIT_COMMON_DIR, "tv_security_history_cache.json")
sys.path.insert(0, SCRIPT_DIR)


def git_out(args, cwd=REPO_ROOT):
    return subprocess.check_output(["git"] + args, cwd=cwd).decode("utf-8", errors="replace").strip()


def run_pre_deploy_guards():
    subprocess.check_call(
        [sys.executable, os.path.join(SCRIPT_DIR, "secret_guard.py"), "--all", "--repo", REPO_ROOT, "--cache", CACHE_FILE],
        cwd=REPO_ROOT,
    )
    subprocess.check_call(
        [sys.executable, os.path.join(SCRIPT_DIR, "secret_guard.py"), "--history", "--repo", REPO_ROOT, "--cache", HISTORY_CACHE_FILE],
        cwd=REPO_ROOT,
    )
    subprocess.check_call([sys.executable, os.path.join(SCRIPT_DIR, "perf_guard.py"), "--all"], cwd=REPO_ROOT)


def assemble_site(site_dir):
    cur_branch = git_out(["rev-parse", "--abbrev-ref", "HEAD"])
    main_ref = "HEAD" if cur_branch == "main" else "origin/main"
    try:
        git_out(["rev-parse", "--verify", main_ref])
    except subprocess.CalledProcessError:
        main_ref = "HEAD"
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.check_call(["git", "worktree", "add", "--detach", tmp, main_ref], cwd=REPO_ROOT)
        try:
            shutil.copytree(
                os.path.join(tmp, "public"),
                site_dir,
                dirs_exist_ok=True,
                ignore=shutil.ignore_patterns(".DS_Store", "Thumbs.db"),
            )
        finally:
            subprocess.call(["git", "worktree", "remove", "--force", tmp], cwd=REPO_ROOT)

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

    subprocess.check_call(
        [sys.executable, os.path.join(SCRIPT_DIR, "secret_guard.py"), "--dir", site_dir, "--repo", REPO_ROOT, "--cache", DIR_CACHE_FILE],
        cwd=REPO_ROOT,
    )
    return git_out(["log", "-1", "--format=%h", main_ref])


def sync_source_branches_to_hf(remote_url, env):
    # Replicate 100% of local/origin source branches + full commit history to HF Space:
    # 'main' -> 'source-main' (so live static CDN on 'main' never breaks), and any extra
    # branches under exact branch name while pruning deleted branches from HF.
    branch_refs = {}
    for line in git_out(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"]).splitlines():
        if line == "refs/remotes/origin/HEAD":
            continue
        br = line[len("refs/remotes/origin/"):]
        if br:
            branch_refs[br] = line
    for line in git_out(["for-each-ref", "--format=%(refname)", "refs/heads/"]).splitlines():
        br = line[len("refs/heads/"):]
        if br:
            branch_refs[br] = line

    refspecs = []
    keep_hf_branches = {"main"}
    for br, src_ref in sorted(branch_refs.items()):
        dst_br = "source-main" if br == "main" else br
        keep_hf_branches.add(dst_br)
        refspecs.append(f"+{src_ref}:refs/heads/{dst_br}")

    ls_out = subprocess.check_output(
        ["git", "ls-remote", "--heads", remote_url],
        cwd=REPO_ROOT,
        env=env,
        text=True,
        errors="replace",
    ).splitlines()
    for ln in ls_out:
        parts = ln.split()
        if len(parts) == 2 and parts[1].startswith("refs/heads/"):
            hf_br = parts[1][len("refs/heads/"):]
            if hf_br not in keep_hf_branches:
                refspecs.append(f":{parts[1]}")

    if refspecs:
        subprocess.check_call(["git", "push", "--force", remote_url, *refspecs], cwd=REPO_ROOT, env=env)


def _clean_git_env(base_env):
    """Strip parent git hook GIT_* repo overrides so nested `git init` operates strictly in `cwd`."""
    cleaned = dict(base_env)
    for k in (
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
        "GIT_SUPER_PREFIX",
    ):
        cleaned.pop(k, None)
    return cleaned


def resolve_hf_token(token_path="~/.cache/huggingface/token"):
    """Resolve Hugging Face write token across machines without storing secrets in git."""
    candidates = []
    if token_path and token_path != "~/.cache/huggingface/token":
        candidates.append(os.path.expanduser(token_path))
    env_hf = os.environ.get("HF_TOKEN", "").strip() or os.environ.get("HUGGINGFACE_HUB_TOKEN", "").strip()
    if env_hf:
        return env_hf
    try:
        from git_credential_env import resolve_tokens
        toks = resolve_tokens(REPO_ROOT)
        env_tok = toks.get("HF_TOKEN") or toks.get("HUGGINGFACE_HUB_TOKEN") or ""
        if env_tok and not env_tok.lower().startswith(("your_", "example")):
            return env_tok
    except Exception:
        pass
    candidates.append(os.path.expanduser("~/.cache/huggingface/token"))
    for p in candidates:
        if os.path.isfile(p):
            tok = open(p, "r", encoding="utf-8", errors="replace").read().strip()
            if tok:
                return tok
    raise FileNotFoundError(
        "HF token not found. Add `HF_TOKEN=...` to gitignored `.env` (workspace/repo root) "
        "or save it to ~/.cache/huggingface/token."
    )


def push_to_hf_space(site_dir, space_id="bunqi8/tv-frontend", token_path="~/.cache/huggingface/token"):
    tok_value = resolve_hf_token(token_path)
    user = space_id.split("/")[0]
    remote_url = f"https://huggingface.co/spaces/{space_id}"

    with tempfile.TemporaryDirectory() as helper_dir:
        tok_tmp = os.path.join(helper_dir, ".hf_tok")
        with open(tok_tmp, "w", encoding="utf-8") as tf:
            tf.write(tok_value)
        os.chmod(tok_tmp, stat.S_IRUSR | stat.S_IWUSR)

        askpass = os.path.join(helper_dir, "askpass.sh")
        with open(askpass, "w", encoding="utf-8") as af:
            af.write(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                f"  *Username*) printf '%s' '{user}' ;;\n"
                f"  *) cat '{tok_tmp}' | tr -d '\\r\\n' ;;\n"
                "esac\n"
            )
        os.chmod(askpass, stat.S_IRWXU)

        env = _clean_git_env(os.environ)
        env["GIT_ASKPASS"] = askpass
        env["GIT_TERMINAL_PROMPT"] = "0"

        subprocess.check_call(["git", "init", "-b", "main"], cwd=site_dir, env=env)
        subprocess.check_call(["git", "config", "user.name", user], cwd=site_dir, env=env)
        subprocess.check_call(["git", "config", "user.email", f"{user}@users.noreply.huggingface.co"], cwd=site_dir, env=env)
        subprocess.check_call(["git", "add", "-A"], cwd=site_dir, env=env)
        subprocess.check_call(["git", "commit", "-m", "deploy: sync sanitized tv_frontend static shell"], cwd=site_dir, env=env)
        subprocess.check_call(["git", "push", "--force", remote_url, "HEAD:refs/heads/main"], cwd=site_dir, env=env)
        sync_source_branches_to_hf(remote_url, env)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--space", default="bunqi8/tv-frontend", help="Target HF Space (<owner>/<name>)")
    ap.add_argument("--token-file", default="~/.cache/huggingface/token", help="Path to HF token file")
    args = ap.parse_args()

    with tempfile.TemporaryDirectory() as site_dir:
        run_pre_deploy_guards()
        short_sha = assemble_site(site_dir)
        push_to_hf_space(site_dir, space_id=args.space, token_path=args.token_file)
        print("HF_DEPLOY_OK", json.dumps({"space": args.space, "short_sha": short_sha}))


if __name__ == "__main__":
    main()
