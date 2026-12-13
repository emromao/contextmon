import { expect, test } from 'claude-code/testing'

import { BRIEF_FIELDS, briefGaps, briefText, countable, handoffText, isWrite, provableRead } from '../hooks/handoff/count'
import { commands } from '../hooks/shorten/bash-parse'

test('a 1 MB heredoc full of quotes is classed in linear time', () => {
  const command = "python3 - <<'EOF'\n" + 'print("a", \'b\')\n'.repeat(65536) + 'EOF'
  const started = Date.now()
  expect(isWrite(command)).toBe(false)
  // Quadratic, this took over 6 s; linear it takes about 0.1 s.
  expect(Date.now() - started).toBeLessThan(2000)
})

test('blanks between a redirect or heredoc operator and its quoted word keep the word as shell', () => {
  expect(isWrite("echo a >  'out.txt'")).toBe(true)
  expect(isWrite("echo a >\t\"out.txt\"")).toBe(true)
  expect(isWrite("cat <<  'EOF'\nx > y\nEOF")).toBe(false)
  expect(isWrite("cat <<     'EOF'\nx > y\nEOF")).toBe(false)
  expect(isWrite("cat <<-\t \t  \t 'EOF'\nx > y\nEOF")).toBe(false)
  expect(isWrite("echo a >        'out.txt'")).toBe(true)
  expect(isWrite("echo a 2>>      'out.txt'")).toBe(true)
  expect(isWrite("echo a >''      'x > y'")).toBe(true)
  expect(isWrite("echo a\\>     'x > y'")).toBe(true)
  expect(isWrite("echo 'a > b'")).toBe(false)
  expect(isWrite("cat < < 'x > y'")).toBe(false)
  expect(isWrite("echo x\\ 'a > b'")).toBe(false)
})

test('a script nested past 16 levels stays unread', () => {
  expect(commands('eval '.repeat(16) + 'ls')?.at(-1)?.name).toBe('ls')
  expect(commands('eval '.repeat(17) + 'ls')).toBeUndefined()
  expect(provableRead('eval '.repeat(17) + 'ls')).toBe(false)
})

test('reads count, writes do not', () => {
  expect(countable('Read', {})).toBe(true)
  expect(countable('Grep', {})).toBe(true)
  expect(countable('Bash', { command: 'kubectl logs pod-1 --tail 50' })).toBe(true)
  expect(countable('Bash', { command: 'kubectl apply -f x.yaml' })).toBe(false)
  expect(countable('Bash', { command: 'kubectl get pods | tee out.txt' })).toBe(false)
  expect(countable('Bash', { command: 'echo hi > out.txt' })).toBe(false)
  expect(countable('Bash', { command: 'echo hi > /dev/null' })).toBe(true)
  expect(countable('Bash', { command: 'aws s3api put-object --bucket b' })).toBe(false)
  expect(countable('Bash', { command: 'aws ec2 describe-instances' })).toBe(true)
  expect(countable('Edit', {})).toBe(false)
  expect(countable('Agent', {})).toBe(false)
})

test('awk reads only with a known non-writing program', () => {
  expect(provableRead("awk '{print $1}' input")).toBe(true)
  for (const command of [`awk '{print > "out"}'`, `awk '{print | "cat"}'`, `awk '{system("date")}'`, "awk -i inplace '{print}' data", 'awk -f script', 'awk "$program"']) {
    expect(isWrite(command)).toBe(true)
  }
})

test('a command name in the always-a-write set makes the call a write', () => {
  const always = new Set(['deploy-wrap'])
  const wrapped = "sudo -u ops /usr/local/bin/deploy-wrap web1 'cat /etc/x'"
  expect(isWrite(wrapped, always)).toBe(true)
  expect(countable('Bash', { command: wrapped }, always)).toBe(false)
  expect(countable('Bash', { command: wrapped })).toBe(true)
  expect(countable('Bash', { command: wrapped }, new Set())).toBe(true)
  expect(countable('Bash', { command: 'cat /etc/x' }, always)).toBe(true)
  expect(isWrite("ls && deploy-wrap web1 'x'", always)).toBe(true)
})

test('an interpreter whose script is in the always-a-write set is a write', () => {
  const always = new Set(['ci_wait.py'])
  expect(isWrite("python3 /repo/hooks/ci_wait.py 'contextmon#393' --merge 2>&1 | tail -8", always)).toBe(true)
  expect(isWrite('python3 -u ci_wait.py 393 > /tmp/ci393.log', always)).toBe(true)
  expect(isWrite('/usr/bin/python3 ci_wait.py 393', always)).toBe(true)
  expect(isWrite('python3 other.py ci_wait.py', always)).toBe(false)
  expect(isWrite('cat ci_wait.py', always)).toBe(false)
  expect(isWrite('python3 /repo/hooks/ci_wait.py 393')).toBe(false)
})

test('tar writes when it extracts or builds an archive outside a temp dir', () => {
  expect(isWrite('tar xzf a.tgz')).toBe(true)
  expect(isWrite('tar -xzf a.tgz -C ~/app')).toBe(true)
  expect(isWrite('tar -C /srv -xf a.tar')).toBe(true)
  expect(isWrite('tar -czf out.tgz dir')).toBe(true)
  expect(isWrite('tar --create --file out.tar dir')).toBe(true)
  expect(isWrite('tar xzf a.tgz -C /tmp/x')).toBe(false)
  expect(isWrite('tar --extract --file=a.tgz --directory=/tmp/x')).toBe(false)
  expect(isWrite('tar czf /tmp/out.tgz dir')).toBe(false)
  expect(isWrite('tar -cf - dir | wc -c')).toBe(false)
  expect(isWrite('tar tzf a.tgz')).toBe(false)
  expect(isWrite('tar --list -f a.tgz')).toBe(false)
})

test('an unreadable command counts as a read', () => {
  expect(countable('Bash', { command: "cat <<'EOF'\nunterminated" })).toBe(true)
})

test('fd dups and /dev/null keep a command a read', () => {
  expect(countable('Bash', { command: 'kubectl logs pod-1 2>&1 | tail' })).toBe(true)
  expect(countable('Bash', { command: 'cmd >&2' })).toBe(true)
  expect(countable('Bash', { command: 'ls > /dev/null 2>&1' })).toBe(true)
  expect(countable('Bash', { command: 'echo hi >/dev/null 2>&1' })).toBe(true)
  expect(countable('Bash', { command: 'echo hi >> out.txt' })).toBe(false)
  expect(countable('Bash', { command: 'echo "a > b" > out.txt' })).toBe(false)
})

test('quoted text and heredoc bodies are data, not shell', () => {
  expect(countable('Bash', { command: 'python3 - <<\'EOF\'\nif a > b: print(1)\nEOF' })).toBe(true)
  expect(countable('Bash', { command: 'grep -E "kubectl (edit|apply)" notes.txt' })).toBe(true)
  expect(countable('Bash', { command: "grep 'a > b' notes.txt" })).toBe(true)
  expect(countable('Bash', { command: "jq '.items[] | select(.n > 2)' f.json" })).toBe(true)
  expect(countable('Bash', { command: "cat <<'EOF' > out.txt\nbody\nEOF" })).toBe(false)
  // A tag with an underscore ends at its own line, so the write after it is still seen.
  expect(countable('Bash', { command: "python3 - <<'PY_EOF'\nprint(1)\nPY_EOF\nrm notes.txt" })).toBe(false)
  expect(countable('Bash', { command: "python3 - <<'PY_EOF'\nif a > b: print(1)\nPY_EOF" })).toBe(true)
  expect(countable('Bash', { command: "bash -c 'mkdir /tmp/d; rm -r /tmp/e'" })).toBe(false)
})

test('scratch output under a temp dir counts as a read', () => {
  expect(countable('Bash', { command: 'kubectl get pods -o json > /tmp/pods.json' })).toBe(true)
  expect(countable('Bash', { command: 'mkdir -p /tmp/x' })).toBe(true)
  expect(countable('Bash', { command: 'curl -s url | tee /tmp/a.json | jq .' })).toBe(true)
  expect(countable('Bash', { command: 'cp f /tmp/f' })).toBe(true)
  expect(countable('Bash', { command: 'kubectl get pods -o json > "$TMPDIR/pods.json"' })).toBe(true)
  expect(countable('Bash', { command: 'kubectl apply -f /tmp/x.yaml' })).toBe(false)
  expect(countable('Bash', { command: 'cp /tmp/x ./src/x' })).toBe(false)
  expect(countable('Bash', { command: 'echo hi > /tmp/a; rm file' })).toBe(false)
  expect(countable('Bash', { command: 'rm -r /tmp/x' })).toBe(false)
  expect(countable('Bash', { command: 'kubectl get pods | tee out.txt' })).toBe(false)
})

test('a write verb of any family makes the call a write', () => {
  expect(countable('Bash', { command: 'aws s3 rm s3://bucket/f' })).toBe(false)
  expect(countable('Bash', { command: 'aws s3 sync a b' })).toBe(false)
  expect(countable('Bash', { command: 'aws ec2 terminate-instance --instance-id i-1' })).toBe(false)
  expect(countable('Bash', { command: 'aws configure set region us-east-1' })).toBe(false)
  expect(countable('Bash', { command: 'aws logs tail group' })).toBe(true)
  expect(countable('Bash', { command: 'git pull' })).toBe(false)
  expect(countable('Bash', { command: 'git stash' })).toBe(false)
  expect(countable('Bash', { command: 'git branch -d old' })).toBe(false)
  expect(countable('Bash', { command: 'git branch --list x' })).toBe(true)
  expect(countable('Bash', { command: 'git log --oneline' })).toBe(true)
  expect(countable('Bash', { command: 'git diff HEAD~1' })).toBe(true)
  expect(countable('Bash', { command: 'grep delete notes.txt' })).toBe(true)
  expect(countable('Bash', { command: 'sed -i s/a/b/ file' })).toBe(false)
  expect(countable('Bash', { command: 'sed -n 1p file' })).toBe(true)
  expect(countable('Bash', { command: 'find . -name tmp -delete' })).toBe(false)
  expect(countable('Bash', { command: 'find . -name core -exec rm {} \\;' })).toBe(false)
  expect(countable('Bash', { command: 'find . -name "*.log"' })).toBe(true)
  expect(countable('Bash', { command: 'helm delete rel' })).toBe(false)
  expect(countable('Bash', { command: 'kubectl drain node-1' })).toBe(false)
  expect(countable('Bash', { command: 'kubectl -n ns delete pod p' })).toBe(false)
  expect(countable('Bash', { command: 'docker rm -f c1' })).toBe(false)
  expect(countable('Bash', { command: 'podman compose down' })).toBe(false)
  expect(countable('Bash', { command: 'docker ps' })).toBe(true)
  expect(countable('Bash', { command: 'systemctl restart nginx' })).toBe(false)
  expect(countable('Bash', { command: 'systemctl status nginx' })).toBe(true)
  expect(countable('Bash', { command: 'mkdir -p a/b && chmod 700 a' })).toBe(false)
  expect(countable('Bash', { command: 'touch marker' })).toBe(false)
})

test('git subcommands that write are writes; their read forms are reads', () => {
  // [command, counts as a read]
  const cases: [string, boolean][] = [
    ['git worktree add ../wt', false],
    ['git worktree remove ../wt', false],
    ['git worktree move ../a ../b', false],
    ['git worktree prune', false],
    ['git worktree lock ../wt', false],
    ['git worktree unlock ../wt', false],
    ['git worktree repair', false],
    ['git worktree list', true],
    ['git worktree list --porcelain', true],
    ['git -C ../contextmon worktree add ../wt', false],
    ['git -C ../contextmon worktree list', true],
    ['git -c k=v worktree add x', false],
    // An attached value is its own word: the subcommand after it still classifies.
    ['git -C/x commit -m m', false],
    ['git -ck=v commit -m m', false],
    ['git --git-dir=/x/.git commit -m m', false],
    ['git --work-tree=/x add .', false],
    ['git --config-env a=B commit -m m', false],
    ['git --git-dir /x/.git log', true],
    ['git --no-pager worktree list', true],
    // A table word in a later position stays a read: only git's own subcommand classifies.
    ['git grep notes', true],
    ['git grep branch src', true],
    ['git grep -n notes docs/', true],
    ['git log --grep submodule', true],
    ['git log --grep commit', true],
    ['git show HEAD:add', true],
    ['git branch -M old new', false],
    ['git branch -c old new', false],
    ['git branch -C old new', false],
    ['git branch --delete old', false],
    ['git branch --move old new', false],
    ['git branch --copy old new', false],
    ['git branch -u origin/main', false],
    ['git branch --set-upstream-to=origin/main', false],
    ['git branch --unset-upstream', false],
    ['git branch new-branch', false],
    ['git branch', true],
    ['git branch -a', true],
    ['git branch -r', true],
    ['git branch -v', true],
    ['git branch -av', true],
    ['git branch --list', true],
    ['git branch --show-current', true],
    ['git branch --contains main', true],
    ['git branch --merged main', true],
    ['git branch -l "feat*"', true],
    ['git branch --points-at HEAD', true],
    ['git branch --format="%(refname:short)"', true],
    ['git branch --sort=-committerdate', true],
    ['git branch --no-column', true],
    ['git config user.name x', false],
    ['git config --global user.name x', false],
    ['git config --unset user.name', false],
    ['git config --add user.name x', false],
    ['git config --replace-all user.name x', false],
    ['git config user.name', true],
    ['git config --global user.name', true],
    ['git config --get user.name', true],
    ['git config --get-all user.name', true],
    ["git config --get-regexp '^contextmon\\.'", true],
    ['git config --list', true],
    ['git config -l', true],
    ['git config --show-origin --list', true],
    ['git config get user.name', true],
    ['git config list', true],
    ['git config --file other user.name', true],
    ['git config set user.name x', false],
    ['git config unset user.name', false],
    ['git config remove-section old', false],
    ['git config rename-section a b', false],
    ['git notes', true],
    ['git submodule', true],
    ['git stash list', true],
    ['git stash show', true],
    ['git remote add origin ../contextmon', false],
    ['git remote remove origin', false],
    ['git remote rm origin', false],
    ['git remote rename origin upstream', false],
    ['git remote set-url origin ../contextmon', false],
    ['git remote set-head origin -a', false],
    ['git remote prune origin', false],
    ['git remote set-branches origin main', false],
    ['git remote update', false],
    ['git remote', true],
    ['git remote -v', true],
    ['git remote show origin', true],
    ['git remote get-url origin', true],
    ['git submodule add ../sub', false],
    ['git submodule update --init', false],
    ['git submodule sync', false],
    ['git submodule status', true],
    ['git submodule summary', true],
    ['git notes add -m x', false],
    ['git notes remove HEAD', false],
    ['git notes list', true],
    ['git notes show HEAD', true],
    ['git reflog expire --all', false],
    ['git reflog delete HEAD@{1}', false],
    ['git reflog', true],
    ['git reflog show', true],
    ['git sparse-checkout set main', false],
    ['git sparse-checkout disable', false],
    ['git sparse-checkout list', true],
    ['git lfs install', false],
    ['git lfs track "*.png"', false],
    ['git lfs untrack "*.png"', false],
    ['git lfs push origin main', false],
    ['git lfs pull', false],
    ['git lfs fetch origin', false],
    ['git lfs migrate import', false],
    ['git lfs prune', false],
    ['git lfs status', true],
    ['git lfs ls-files', true],
    ['git init', false],
    ['git clone ../contextmon', false],
    ['git gc', false],
    ['git prune', false],
    ['git update-ref refs/heads/x main', false],
    ['git bisect start', false],
    ['git add -A', false],
    ['git commit-tree HEAD -m x', false],
    ['git filter-branch -- main', false],
    ['git replace HEAD abc', false],
    // The reads the new sets must not swallow.
    ['git log --oneline', true],
    ['git status', true],
    ['git show HEAD', true],
    ['git diff HEAD~1', true],
  ]
  for (const [command, read] of cases) {
    const got = countable('Bash', { command })
    if (got !== read) throw new Error(`${command}: countable ${got}, want ${read ? 'a read' : 'a write'}`)
  }
})

test('a redirect before the command name is a write', () => {
  expect(isWrite('> out.txt echo hi')).toBe(true)
})

test('handoff recognizes a write even when the command exceeds the shortening limit', () => {
  expect(isWrite('printf ' + 'x'.repeat(10_000) + ' > out')).toBe(true)
  expect(countable('Bash', { command: '> out.txt echo hi' })).toBe(false)
})

test('brief gaps', () => {
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecks: z\nStop: w')).toEqual([])
  expect(briefGaps('Goal: x\nHypothesis:\nChecks: z')).toEqual(['Hypothesis', 'Known', 'Stop'])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecks:\n- a\n- b\nStop: w')).toEqual([])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\n- Checks: z\nStop: w')).toEqual([])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecks:\nStop: w')).toEqual(['Checks'])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecks, in order:\n1. a\nStop: w')).toEqual([])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecks (in order): z\nStop: w')).toEqual([])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown: y\nChecksum: z\nStop: w')).toEqual(['Checks'])
})

test('the refusal names N and every field', () => {
  const t = handoffText(8)
  expect(t).toContain('read-only tool calls in 8 model requests')
  for (const f of BRIEF_FIELDS) expect(t).toContain(`${f}:`)
  expect(t).toContain('contextmon:scout')
})

test('the brief refusal names the gaps', () => {
  const t = briefText(['Stop', 'Known'])
  expect(t).toContain('Stop')
  expect(t).toContain('Known')
})

test('provableRead: only known reads can be refused', () => {
  for (const cmd of ['cat a | grep b', 'git log -3', 'cd x && ls', 'sed -n 1,5p f']) expect(provableRead(cmd)).toBe(true)
  for (const cmd of ['npm install', 'make', 'gh pr merge 3', 'curl -X DELETE u', 'bash tools/test.sh', 'cat a > out.txt', 'sed -i s/a/b/ f']) expect(provableRead(cmd)).toBe(false)
})

test('briefGaps: Markdown fields', () => {
  for (const form of ['**F:** x', '**F**: x', '## F\nx', '1. F: x', '- **F:** x', 'lower', 'upper', '  F: x', '`F`: x', '> 2) __F__: x']) {
    const lines = BRIEF_FIELDS.map(f => form === 'lower' ? f.toLowerCase() + ': x' : form === 'upper' ? f.toUpperCase() + ': x' : form.replace('F', f))
    expect(briefGaps(lines.join('\n'))).toEqual([])
  }
  expect(briefGaps('**Goal:**\nHypothesis: none\nKnown: x\nChecks: x')).toEqual(['Goal', 'Stop'])
})

test('briefGaps: a heading without a colon needs text below it', () => {
  const lines = '## Goal: x\n## Hypothesis: none\n## Known: x\n## Checks, in order\n'
  expect(briefGaps(lines + '## Stop\nx')).toEqual(['Checks'])
  expect(briefGaps(lines + 'read the logs\n## Stop\nx')).toEqual([])
})
