import { test } from "node:test"
import assert from "node:assert/strict"
import { ghNeed, gitNeed, invocations, known, parseRemote, parseRepoArg, tokenize, unexpanded } from "./commands.js"

test("tokenizer handles quotes, escapes and operators", () => {
  assert.deepEqual(tokenize(`cd "my dir" && git commit -m 'a; b' | cat; echo x\\ y`), ["cd", "my dir", "&&", "git", "commit", "-m", "a; b", "|", "cat", ";", "echo", "x y"])
  assert.deepEqual(tokenize("a&b||c # comment"), ["a", "&", "b", "||", "c"])
})

test("finds git/gh invocations with their directory and account", () => {
  const found = invocations("cd repo && OCG_ACCOUNT=work git -C sub push origin main; gh pr list -R a/b && export OCG_ACCOUNT=personal; git pull", "/w", "/home/me")
  assert.deepEqual(found, [
    { tool: "git", cwd: "/w/repo/sub", account: "work", args: ["push", "origin", "main"] },
    { tool: "gh", cwd: "/w/repo", args: ["pr", "list", "-R", "a/b"] },
    { tool: "git", cwd: "/w/repo", account: "personal", args: ["pull"] },
  ])
  assert.deepEqual(invocations("echo git; ls ~/gh", "/w", "/h"), [])
  assert.deepEqual(invocations("env FOO=1 OCG_ACCOUNT=none /usr/bin/git fetch", "/w", "/h"), [{ tool: "git", cwd: "/w", account: "none", args: ["fetch"] }])
  assert.equal(invocations("cd ~/code && git push", "/w", "/h")[0]!.cwd, "/h/code")
})

/** Invocations as "tool args… @cwd [as account]", for compact assertions. */
const found = (command: string, cwd = "/w") => invocations(command, cwd, "/h").map(i => `${i.tool} ${i.args.join(" ")} @${i.cwd}${i.account === undefined ? "" : ` as ${i.account}`}`.replace("  @", " @"))

test("command substitutions: $(…) in and outside double quotes, nested, backquotes, process substitution", () => {
  assert.deepEqual(found(`printf "%s" "$(OCG_ACCOUNT=personal gh api repos/a/b --jq .x)"`), ["gh api repos/a/b --jq .x @/w as personal"])
  assert.deepEqual(found(`x="$(gh api user)"`), ["gh api user @/w"])
  assert.deepEqual(found(`echo "result: $(git ls-remote origin)"`), ["git ls-remote origin @/w"])
  assert.deepEqual(found("x=$(OCG_ACCOUNT=personal gh api user)"), ["gh api user @/w as personal"])
  assert.deepEqual(found(`echo "$(gh api "repos/$(git config user.name)/x" --jq '.a | (.b)')"`), ["git config user.name @/w", "gh api repos/$(git config user.name)/x --jq .a | (.b) @/w"])
  assert.deepEqual(found(`echo "$(echo ")" "(" '$(' \\) gh)" && gh pr list`), ["gh pr list @/w"])
  assert.deepEqual(found("echo `gh api user`"), ["gh api user @/w"])
  assert.deepEqual(found('echo "`OCG_ACCOUNT=work gh api user`"'), ["gh api user @/w as work"])
  assert.deepEqual(found("echo `gh api a \\`git rev-parse HEAD\\``"), ["git rev-parse HEAD @/w", "gh api a `git rev-parse HEAD` @/w"])
  assert.deepEqual(found("diff <(gh api a) >(git log)"), ["gh api a @/w", "git log @/w"])
  assert.deepEqual(found("echo ${x:-$(gh api user)} $(( $(git rev-list --count HEAD) + 1 ))"), ["gh api user @/w", "git rev-list --count HEAD @/w"])
  assert.deepEqual(found("[[ $(git branch --show-current) == main ]] || git switch main"), ["git branch --show-current @/w", "git switch main @/w"])
  assert.deepEqual(found("arr=(a $(gh api user) b); a[$(git rev-parse HEAD)]=1"), ["gh api user @/w", "git rev-parse HEAD @/w"])
  // Arithmetic, quoted or escaped text and comments are not commands.
  assert.deepEqual(found("echo $((1+2)) $(( (3) * 4 )); (( x = 1 ))"), [])
  assert.deepEqual(found(`echo '$(gh api user)' '\`gh api user\`' "\\$(gh api user)"; echo x # $(gh api user)`), [])
  assert.deepEqual(found("cat <<'EOF'\n$(gh api user)\nEOF\ncat <<EOF\n$(git rev-parse HEAD)\nEOF"), ["git rev-parse HEAD @/w"])
  assert.deepEqual(found(`git commit -m "$(cat <<'EOF'\nfix: uses $(gh) and \`git\`\nEOF\n)" && git push`), ["git commit -m $(cat <<'EOF'\nfix: uses $(gh) and `git`\nEOF\n) @/w", "git push @/w"])
})

test("substitutions and subshells see the directory and account in effect, but their cd and export stay inside", () => {
  assert.deepEqual(found(`cd repo && x="$(cd sub && OCG_ACCOUNT=work gh pr list)" && git push`), ["gh pr list @/w/repo/sub as work", "git push @/w/repo"])
  assert.deepEqual(found("(cd sub && export OCG_ACCOUNT=work && git push); git fetch"), ["git push @/w/sub as work", "git fetch @/w"])
  assert.deepEqual(found(`export OCG_ACCOUNT=work; cd repo; echo "$(gh api user)" <(git log)`), ["gh api user @/w/repo as work", "git log @/w/repo as work"])
  assert.deepEqual(found(`OCG_ACCOUNT=personal printf '%s' "$(gh api user)"; gh pr list`), ["gh api user @/w as personal", "gh pr list @/w"])
  assert.deepEqual(found("cd a | git push; cd b & git fetch; cd c && git pull & gh pr list"), ["git push @/w", "git fetch @/w", "git pull @/w/c", "gh pr list @/w"])
  assert.deepEqual(found("pushd a && git fetch && popd && cd - && git status; cd && git pull; cd $HOME/x; git log"), ["git fetch @/w/a", "git status @/w/a", "git pull @/h", "git log @/h/x"])
  assert.deepEqual(found("OCG_ACCOUNT=work; gh pr list; unset OCG_ACCOUNT; gh pr view"), ["gh pr list @/w as work", "gh pr view @/w"])
  assert.deepEqual(found("declare -x OCG_ACCOUNT=work; env -u OCG_ACCOUNT gh pr list; gh pr view"), ["gh pr list @/w", "gh pr view @/w as work"])
})

test("functions: bodies run where they are called, with the call's account and arguments", () => {
  assert.deepEqual(found(`check() { OCG_ACCOUNT=personal gh api "repos/$1" --jq .type; }; check a/b`), ["gh api repos/a/b --jq .type @/w as personal"])
  assert.deepEqual(found("function check { gh api user; }; cd repo; check"), ["gh api user @/w/repo"])
  assert.deepEqual(found(`function g() { gh "$@"; }; OCG_ACCOUNT=work g pr list -R a/b; g pr view`), ["gh pr list -R a/b @/w as work", "gh pr view @/w"])
  assert.deepEqual(found("up() { cd sub; }; up; git push"), ["git push @/w/sub"])
  assert.deepEqual(found("f() ( cd sub; git push ); f; git status"), ["git push @/w/sub", "git status @/w"])
  assert.deepEqual(found("f() { local OCG_ACCOUNT=work; gh api x; }; f; gh pr list"), ["gh api x @/w as work", "gh pr list @/w"])
  assert.deepEqual(found(`git() { command git "$@"; }; git push; cd() { builtin cd "$@"; }; cd sub; gh pr list`), ["git push @/w", "gh pr list @/w/sub"])
  // Defined but not called directly (a trap, a variable): still counted. Recursion stops.
  assert.deepEqual(found("cleanup() { git push; }; trap cleanup EXIT"), ["git push @/w"])
  assert.deepEqual(found("f() { g; gh api user; }; g() { f; }; f"), ["gh api user @/w"])
})

test("compound commands and reserved words: the real command word is found", () => {
  assert.deepEqual(found("for p in a b; do gh api repos/$p; done"), ["gh api repos/$p @/w"])
  assert.deepEqual(found(`while read r; do git -C "$r" fetch; done < list`), ["git fetch @/w/$r"])
  assert.deepEqual(found("if gh auth status; then gh pr list; elif git fetch; then :; else git pull; fi"), ["gh auth status @/w", "gh pr list @/w", "git fetch @/w", "git pull @/w"])
  assert.deepEqual(found("until git push; do sleep 1; done; { gh pr list; } > log 2>&1; ! git push --dry-run"), ["git push @/w", "gh pr list @/w", "git push --dry-run @/w"])
  assert.deepEqual(found(`case "$(gh api user -q .login)" in me|gh) git push;; (git) gh pr list ;; *) ;; esac`), ["gh api user -q .login @/w", "git push @/w", "gh pr list @/w"])
  assert.deepEqual(found("select x in git gh; do gh pr view $x; done; for ((i=0; i<3; i++)); do git fetch; done"), ["gh pr view $x @/w", "git fetch @/w"])
  assert.deepEqual(found("[[ ( -n x ) && git == gh ]] && time -p git fetch; coproc NAME { gh pr list; }"), ["git fetch @/w", "gh pr list @/w"])
  assert.deepEqual(found("if [ -d x ]; then (cd x && git pull); fi; git status"), ["git pull @/w/x", "git status @/w"])
})

test("bash -c, sh -c, eval, trap and shells fed a script: the literal command text is parsed", () => {
  assert.deepEqual(found(`bash -c 'gh pr list'; sh -c "cd sub && git push"; zsh -lc "gh api user"`), ["gh pr list @/w", "git push @/w/sub", "gh api user @/w"])
  assert.deepEqual(found(`OCG_ACCOUNT=work bash -c 'echo $(gh api user)'; dash -c 'git -C "$1" pull' sh repo`), ["gh api user @/w as work", "git pull @/w/repo"])
  assert.deepEqual(found(`bash -c 'gh "$@"' _ pr merge 3; bash -c "gh api repos/$OWNER/x"`), ["gh pr merge 3 @/w", "gh api repos/$OWNER/x @/w"])
  assert.deepEqual(found(`eval "gh pr list"; OCG_ACCOUNT=work eval 'git push'; eval "$(gh completion -s bash)"`), ["gh pr list @/w", "git push @/w as work", "gh completion -s bash @/w"])
  assert.deepEqual(found("trap 'git push' EXIT; nohup sh -c 'gh pr list' >/dev/null 2>&1 &"), ["git push @/w", "gh pr list @/w"])
  assert.deepEqual(found("bash <<'EOF'\ncd sub\ngit push\nEOF\ngit fetch"), ["git push @/w/sub", "git fetch @/w"])
  assert.deepEqual(found("cat <<EOF | sh\ngh pr list\nEOF\necho 'git push' | bash; bash <<< 'gh api user'"), ["gh pr list @/w", "git push @/w", "gh api user @/w"])
  assert.deepEqual(found("cat script.sh | bash; bash script.sh; echo 'git push' > f.sh"), [])
})

test("wrappers: options and their values are skipped to find the command", () => {
  const cases: [string, string][] = [
    ["timeout 30 gh pr list", "gh pr list @/w"], ["timeout -s KILL -k 5 30s git push", "git push @/w"], ["timeout --signal=TERM 5 git push", "git push @/w"],
    ["nice -n 5 git fetch", "git fetch @/w"], ["nice -n10 git fetch", "git fetch @/w"], ["nice git fetch", "git fetch @/w"], ["ionice -c 3 -n7 git gc", "git gc @/w"],
    ["stdbuf -oL git fetch", "git fetch @/w"], ["stdbuf -o 0 git fetch", "git fetch @/w"], ["caffeinate -i git fetch", "git fetch @/w"], ["caffeinate -t 60 git fetch", "git fetch @/w"],
    ["chronic git fetch", "git fetch @/w"], ["xargs gh pr view", "gh pr view @/w"], ["xargs -I{} gh pr view {}", "gh pr view {} @/w"],
    ["xargs -0 -n 1 -P 4 -I % git -C % fetch", "git fetch @/w/%"], ["xargs --max-args=1 -L 2 gh pr view", "gh pr view @/w"],
    ["sudo -u bob -g staff -- git push", "git push @/w"], ["sudo -E --user=bob git push", "git push @/w"], ["sudo -D sub git push", "git push @/w/sub"],
    ["env -i PATH=/bin OCG_ACCOUNT=x git push", "git push @/w as x"], ["env -C sub git push", "git push @/w/sub"], ["env -S 'OCG_ACCOUNT=w git push'", "git push @/w as w"],
    ["command git fetch", "git fetch @/w"], ["exec -a name git push", "git push @/w"], ["time git push", "git push @/w"], ["nohup git push", "git push @/w"],
    ["watch -n 5 gh run list", "gh run list @/w"], ["find . -name .git -execdir git fetch \\;", "git fetch @/w"],
    ["timeout 60 xargs -n1 sudo -u bob nice -n 2 git fetch", "git fetch @/w"], ["/usr/local/bin/gh pr list", "gh pr list @/w"], ["\\git push", "git push @/w"],
  ]
  for (const [command, expected] of cases) assert.deepEqual(found(command), [expected], command)
  assert.deepEqual(found("command -v git; type gh; which git; timeout 5 sleep 1"), [])
})

test("wrappers that take a command in other ways: pixi run/exec, flock, su, runuser, script", () => {
  const cases: [string, string][] = [
    ["pixi run git push", "git push @/w"], ["pixi run -e dev --frozen gh pr list", "gh pr list @/w"], ["pixi run --manifest-path x/pixi.toml OCG_ACCOUNT=w git push", "git push @/w as w"],
    ["pixi --color never run --locked git fetch", "git fetch @/w"], ["pixi exec gh pr list", "gh pr list @/w"], ["pixi exec --spec git -s gh --with x gh pr view 1", "gh pr view 1 @/w"],
    ["pixi exec -c conda-forge -p linux-64 git fetch", "git fetch @/w"],
    ["flock /tmp/lock git push", "git push @/w"], ["flock -w 10 /tmp/lock gh pr list", "gh pr list @/w"], ["flock --timeout=5 -x lock git fetch", "git fetch @/w"],
    ["flock /tmp/lock -c 'cd sub && git push'", "git push @/w/sub"], ["flock -n lock --command 'gh pr list'", "gh pr list @/w"],
    ["su -c 'git push' bob", "git push @/w"], ["su bob -c 'cd app && gh pr list'", "gh pr list @/w/app"], ["su -lc 'git fetch' bob", "git fetch @/w"],
    ["su --command='git push' bob", "git push @/w"], ["su -s /bin/bash -c 'git push' bob", "git push @/w"], ["OCG_ACCOUNT=w su -c 'git push' bob", "git push @/w as w"],
    ["runuser -u bob -- git push", "git push @/w"], ["runuser -u bob git fetch", "git fetch @/w"], ["runuser -l bob -c 'gh pr list'", "gh pr list @/w"],
    ["script -q -c 'git push' /dev/null", "git push @/w"], ["script --command 'gh pr list' log.txt", "gh pr list @/w"],
    ["script -q /dev/null git push", "git push @/w"], ["script -q -t 0 log.txt gh pr list", "gh pr list @/w"],
    ["timeout 60 pixi run flock lock git push", "git push @/w"],
  ]
  for (const [command, expected] of cases) assert.deepEqual(found(command), [expected], command)
  // Not commands: a script file, a shell for an interactive login, a typescript without a command, a pixi task name.
  assert.deepEqual(found("pixi run --script deploy.py; su bob; script log.txt; pixi run test; pixi exec ruff check .; flock lock sleep 1"), [])
})

test("redirections are not arguments; words that are arguments are not commands", () => {
  assert.deepEqual(invocations("git push 2>&1 | tee log", "/w", "/h"), [{ tool: "git", cwd: "/w", args: ["push"] }])
  assert.deepEqual(found("git fetch 2>/dev/null; gh pr list >out 2>&1 </dev/null; git push origin main &>log"), ["git fetch @/w", "gh pr list @/w", "git push origin main @/w"])
  assert.deepEqual(tokenize("git push 2>&1 >out <<<x"), ["git", "push", "2>&", "1", ">", "out", "<<<", "x"])
  assert.deepEqual(tokenize(`x="$(gh api user)" && echo \`git log\``), ["x=$(gh api user)", "&&", "echo", "`git log`"])
  assert.deepEqual(found("echo gh; grep git file; ls ~/gh; echo git push | cat; git=1; gh=x echo; man git; echo @(git|gh)"), [])
  assert.deepEqual(found(`echo "gh pr list" 'git push' "$HOME/gh"; printf '%s\\n' git; cat <<EOF\ngit push\nEOF`), [])
})

test("never throws and stays fast on random or pathological input", () => {
  let seed = 7
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const pieces = ["$(", "(", ")", "`", "'", '"', "\\", "$((", "))", "<(", "{", "}", ";", ";;", "&", "|", "\n", "<<", "<<<", "EOF", " ", "git ", "gh ", "cd ", "bash -c ", "eval ", "f() ", "if ", "then ", "for ", "in ", "do ", "case ", "esac ", "x) ", "${", "$", "#", "OCG_ACCOUNT=w ", "[[ ", "]] ", "!", "xargs ", "$@ ", "2>&1 "]
  const started = Date.now()
  for (let n = 0; n < 5000; n++) {
    let command = ""
    for (let i = 0, length = 1 + Math.floor(random() * 40); i < length; i++) command += pieces[Math.floor(random() * pieces.length)]
    assert.doesNotThrow(() => { invocations(command, "/w", "/h"); tokenize(command) }, command)
  }
  for (const piece of ["$(", "(", "((", "$((", "`", '"', "'", "{ ", "if ", "case a in ", "${", "<(", "eval ", "bash -c ", '"$(', "a=(", "cat <<EOF\n"]) {
    const command = piece.repeat(20_000) + "gh api user"
    assert.doesNotThrow(() => { invocations(command, "/w", "/h"); tokenize(command) }, piece)
  }
  const bomb = "f0() { gh api x; }; " + Array.from({ length: 100 }, (_, i) => `f${i + 1}() { f${i}; f${i}; }; `).join("") + "f100"
  assert.deepEqual(found(bomb), ["gh api x @/w"])
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`)
})

test("parses GitHub remotes", () => {
  assert.deepEqual(parseRemote("https://github.com/Acme/app.git"), { host: "github.com", owner: "Acme", repo: "app" })
  assert.deepEqual(parseRemote("git@github.com:p-w-rs/open-claude.git"), { host: "github.com", owner: "p-w-rs", repo: "open-claude" })
  assert.deepEqual(parseRemote("ssh://git@ghe.corp.example:2222/team/x"), { host: "ghe.corp.example", owner: "team", repo: "x" })
  assert.deepEqual(parseRemote("https://user@github.com/acme"), { host: "github.com", owner: "acme" })
  assert.equal(parseRemote("../local/repo"), undefined)
  assert.deepEqual(parseRepoArg("acme/app", "github.com"), { host: "github.com", owner: "acme", repo: "app" })
  assert.deepEqual(parseRepoArg("ghe.example/acme/app", undefined), { host: "ghe.example", owner: "acme", repo: "app" })
})

test("classifies git commands", () => {
  assert.deepEqual(gitNeed(["status"]), undefined)
  assert.deepEqual(gitNeed(["commit", "-m", "x"]), { network: false, identity: true, capabilities: [] })
  assert.deepEqual(gitNeed(["clone", "--depth", "1", "https://github.com/a/b"]), { network: true, identity: false, target: "url:https://github.com/a/b", capabilities: ["read"] })
  assert.deepEqual(gitNeed(["pull", "--rebase"])?.capabilities, ["read"])
  assert.deepEqual(gitNeed(["push"]), { network: true, identity: false, target: "remote:", capabilities: ["push"], pushTo: ["HEAD"] })
  assert.deepEqual(gitNeed(["push", "-u", "origin", "feature"])?.pushTo, ["feature"])
  assert.deepEqual(gitNeed(["push", "--force-with-lease", "origin", "x"])?.capabilities, ["push", "force-push"])
  assert.deepEqual(gitNeed(["push", "-fu", "origin", "x"])?.capabilities, ["push", "force-push"])
  assert.deepEqual(gitNeed(["push", "origin", "+main"])?.capabilities, ["push", "force-push"])
  assert.deepEqual(gitNeed(["push", "origin", ":old"]), { network: true, identity: false, target: "remote:origin", capabilities: ["push", "delete-branch"], pushTo: ["old"] })
  assert.deepEqual(gitNeed(["push", "origin", "--delete", "old"])?.capabilities, ["push", "delete-branch"])
  assert.deepEqual(gitNeed(["push", "origin", "HEAD:refs/heads/main"])?.pushTo, ["main"])
  assert.deepEqual(gitNeed(["push", "--mirror", "origin"])?.capabilities, ["push", "force-push"])
})

test("classifies gh commands", () => {
  const cap = (...args: string[]) => ghNeed(args).capability
  assert.equal(cap("pr", "list"), "read")
  assert.equal(cap("pr", "create", "--fill"), "pr")
  assert.equal(cap("pr", "merge", "12", "--squash"), "pr-merge")
  assert.equal(cap("pr", "review", "12", "--approve"), "review")
  assert.equal(cap("issue", "create"), "issues")
  assert.equal(cap("issue", "view", "3"), "read")
  assert.equal(cap("repo", "delete", "a/b", "--yes"), "repo-delete")
  assert.equal(cap("repo", "create", "a/new", "--private"), "repo-create")
  assert.equal(cap("repo", "edit", "--visibility", "public"), "repo-settings")
  assert.equal(cap("repo", "view"), "read")
  assert.equal(cap("secret", "list"), "secrets")
  assert.equal(cap("run", "rerun", "1"), "actions")
  assert.equal(cap("run", "list"), "read")
  assert.equal(cap("gist", "create", "f"), "gists")
  assert.equal(cap("ssh-key", "add", "k.pub"), "account-settings")
  assert.equal(cap("api", "repos/a/b/pulls"), "read")
  assert.equal(cap("api", "-X", "DELETE", "repos/a/b"), "repo-delete")
  assert.equal(cap("api", "repos/a/b/pulls/3/merge", "-X", "PUT"), "pr-merge")
  assert.equal(cap("api", "repos/a/b/issues", "-f", "title=x"), "issues")
  assert.equal(cap("api", "orgs/acme/members/u", "-X", "PUT"), "org-admin")
  assert.equal(cap("api", "-X", "POST", "some/unknown"), "api-other")
  assert.equal(cap("api", "graphql", "-f", "query=mutation { x }"), "api-other")
  assert.equal(cap("api", "graphql", "-f", "query=query { viewer { login } }"), "read")
  assert.equal(cap("frobnicate"), "api-other")
  assert.equal(ghNeed(["auth", "status"]).skip, true)
})

test("gh targets: -R, repo arguments, --org, api paths, current repo", () => {
  assert.deepEqual(ghNeed(["pr", "list", "-R", "acme/app"]).target, { owner: "acme", repo: "app" })
  assert.deepEqual(ghNeed(["repo", "clone", "acme/app"]).target, { owner: "acme", repo: "app" })
  assert.deepEqual(ghNeed(["repo", "create", "new-thing", "--org", "acme"]).target, { owner: "acme" })
  assert.deepEqual(ghNeed(["api", "orgs/acme/teams"]).target, { owner: "acme" })
  assert.equal(ghNeed(["pr", "list"]).usesRepo, true)
  assert.equal(ghNeed(["repo", "create", "solo"]).usesRepo, false)
  assert.equal(ghNeed(["gist", "list"]).usesRepo, false)
  // gh fills {owner} and {repo} from the current repo.
  assert.deepEqual(ghNeed(["api", "repos/{owner}/{repo}/pulls"]), { capability: "read", usesRepo: true })
})

test("owners the shell fills in ($OWNER, `cmd`) are unknown, not names of an owner", () => {
  assert.equal(unexpanded("$OWNER"), true); assert.equal(unexpanded("${ORG}x"), true); assert.equal(unexpanded("`id -un`"), true); assert.equal(unexpanded("acme"), false)
  assert.deepEqual(known({ host: "github.com", owner: "$OWNER", repo: "x" }), { host: "github.com" })
  assert.deepEqual(known({ owner: "acme", repo: "$R" }), { owner: "acme" })
  assert.deepEqual(known({ host: "$HOST", owner: "acme" }), { owner: "acme" })
  // -R "$REPO" names another repo, so the current one is not used either.
  const repo = ghNeed(["pr", "list", "-R", "$REPO"])
  assert.equal(repo.usesRepo, false)
  assert.deepEqual(known(repo.target), {})
  assert.deepEqual(known(ghNeed(["api", "repos/$OWNER/x/pulls"]).target), {})
  assert.deepEqual(known(ghNeed(["api", "orgs/acme/repos"]).target), { owner: "acme" })
  assert.deepEqual(known(ghNeed(["repo", "clone", "$URL"]).target), {})
  assert.equal(ghNeed(["repo", "clone", "$URL"]).usesRepo, false)
  assert.deepEqual(known(ghNeed(["repo", "create", "x", "--org", "$ORG"]).target), {})
  assert.deepEqual(known(parseRemote("https://github.com/$OWNER/x.git")), { host: "github.com" })
})
