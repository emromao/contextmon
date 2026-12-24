import { expect, test } from 'claude-code/testing'

import { BRIEF_FIELDS, briefGaps, briefText, countable, handoffText, isWrite, provableRead, readReason } from '../hooks/handoff/count'
import { commands } from '../hooks/handoff/bash-parse'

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

test('handoff recognizes a write in a command of over 10,000 characters', () => {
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

test('briefGaps: labels inside a line, and a brief in a file', () => {
  expect(briefGaps('Goal: x. Hypothesis: none. Known: y Checks: z Stop: w')).toEqual([])
  expect(briefGaps('Check the pod. Goal: x Hypothesis: none\nKnown: y Checks:\n- a\nStop: w')).toEqual([])
  // A field ends at the next label, so an empty one stays a gap.
  expect(briefGaps('Goal: Hypothesis: none. Known: y Checks: z Stop:')).toEqual(['Goal', 'Stop'])
  expect(briefGaps('Goal: x\nHypothesis: none\nKnown:\n- Checks: z\nStop: w')).toEqual(['Known'])
  // Inside a line only a capitalised label with its colon counts.
  expect(briefGaps('Goal: x hypothesis: none. Known y Checks: z Stop: w')).toEqual(['Hypothesis', 'Known'])
  for (const prompt of ['Follow the brief in /tmp/x/pod.md.', 'BRIEF: notes/pod.txt', 'Read `/tmp/brief-pod.md`']) expect(briefGaps(prompt)).toEqual([])
  for (const prompt of ['Follow the brief', 'Read /tmp/x/pod.md', 'The brief is in pod.md5', 'The brief is in pod.md/x']) expect(briefGaps(prompt).length).toBe(5)
})

// Each line: a program's commands that are provably reads, then those that count as writes.
const TABLE: [string[], string[]][] = [
  [
    ['git log -3', 'git -C "$dir" status', 'git -c k=v diff', 'git --no-pager blame f', 'git tag', 'git tag -l', "git tag -l 'v*'", 'git tag --sort=-creatordate', 'git tag -n3', 'git tag --points-at HEAD', 'git branch --contains "$sha"', 'git branch -vv', 'git branch --sort -committerdate', 'git reflog HEAD -n 5', 'git ls-files', 'git rev-parse HEAD', 'git symbolic-ref --short HEAD', 'git --version'],
    ['git tag v1', 'git tag -a v1 -m x', 'git tag -d v1', 'git tag -f v1', 'git branch --edit-description', 'git branch -f x HEAD', 'git config --edit', 'git config edit', 'git unknown-verb', 'git $verb x', 'git symbolic-ref HEAD refs/heads/x', 'git reflog drop', 'echo push | xargs git'],
  ],
  [
    ['gh pr view 3', 'gh pr -R o/r list', 'gh run view 5 --log', 'gh issue list', 'gh api repos/o/r/pulls', 'gh api "repos/$r/pulls"', 'gh api -X GET search/issues -f q=x', 'gh auth status'],
    ['gh pr merge 3', 'gh pr create', 'gh run rerun 5', 'gh release delete v1', 'gh api -X DELETE repos/o/r', 'gh api -XPOST repos/o/r', 'gh api --method=PATCH repos/o/r', 'gh api repos/o/r/issues -f title=x', 'gh api graphql --raw-field=query=x', 'gh api repos/o/r --input f'],
  ],
  [
    ['docker ps -a', 'docker logs c', 'docker -H tcp://h images', 'docker compose -f f.yml ps', 'docker compose --profile p logs web', 'docker container ls', 'docker image inspect i', 'docker volume ls', 'docker network inspect n', 'docker system df', 'docker context ls', 'docker exec c cat /etc/x', 'podman ps', 'podman inspect c', 'podman images'],
    ['docker compose -f f.yml up -d', 'docker system prune -af', 'docker compose restart', 'docker container rm c', 'docker image prune', 'docker volume rm v', 'docker network create n', 'docker context use c', 'docker tag a b', 'docker cp a c:/b', 'docker update c', 'podman system reset', 'podman pod rm p'],
  ],
  [
    ['kubectl get pods', 'kubectl -n ps get pods', 'kubectl --context "$c" describe pod p', 'kubectl --namespace="$ns" logs p', 'kubectl top pod', 'kubectl explain pod', 'kubectl events', 'kubectl diff -f f', 'kubectl version', 'kubectl api-resources', 'kubectl cluster-info', 'kubectl config view', 'kubectl config get-contexts', 'kubectl config current-context', 'kubectl rollout status deploy/x', 'kubectl rollout -n ns history deploy/x', 'kubectl auth can-i get pods'],
    ['kubectl rollout restart deploy/x', 'kubectl rollout undo deploy/x', 'kubectl config use-context c', 'kubectl config set-context c', 'kubectl debug p', 'kubectl certificate approve c', 'kubectl auth reconcile -f f', 'kubectl -n get delete pod p'],
  ],
  [
    ['helm list', 'helm -n ns status r', 'helm get values r', 'helm template c', 'helm repo list'],
    ['helm repo add n u', 'helm push c r', 'helm test r', 'helm dependency update'],
  ],
  [
    ['systemctl', 'systemctl status x', 'systemctl --user show x', 'systemctl cat x', 'systemctl -M m list-units', 'systemctl -H h is-active x', 'systemctl list-timers --all', 'systemctl --failed'],
    ['systemctl reboot', 'systemctl kill x', 'systemctl -M status reboot', 'systemctl poweroff', 'systemctl edit x', 'systemctl set-property x a=b', 'systemctl reset-failed'],
  ],
  [
    ['aws s3 ls s3://b', 'aws --profile p --region r ec2 describe-instances', 'aws ec2 --region r describe-instances', 'aws iam list-users', 'aws s3api head-object --bucket b', 'aws sts get-caller-identity', 'aws logs tail g', 'aws logs filter-log-events --log-group-name g', 'aws logs describe-log-groups'],
    ['aws s3 rb s3://b', 'aws s3 mb s3://b', 'aws cloudformation deploy', 'aws s3api get-object --bucket b out', 'aws lambda add-permission', 'aws ecr batch-delete-image', 'aws $service list-x'],
  ],
  [
    ['ip a', 'ip -br addr show', 'ip link show eth0', 'ip route list', 'ip addr ls', 'ip route get 1.1.1.1', 'ip -4 route'],
    ['ip link set eth0 down', 'ip addr add 10.0.0.1/8 dev eth0', 'ip route del default', 'ip netns exec n ls', 'ip -batch f', 'ip route flush cache'],
  ],
  [
    ['npm ls', 'npm view x versions', 'npm outdated', 'npm audit', 'npm config get registry', 'npm --prefix d list', 'npm run'],
    ['npm install', 'npm ci', 'npm audit fix', 'npm config set a b', 'npm run build', 'npm version patch'],
  ],
  [
    ['pip list', 'pip show x', 'pip3 freeze', 'pip check', 'pip config list'],
    ['pip install x', 'pip3 uninstall x', 'pip config set a b', 'pip cache purge'],
  ],
  [
    ['cargo tree', 'cargo metadata', 'cargo search x', 'cargo --version'],
    ['cargo add x', 'cargo build', 'cargo publish', 'cargo constructor'],
  ],
  [
    ['sort in.txt', 'sort -t o -k 2 in.txt', 'sort -u in.txt', 'yq .a f.yml', 'yq -o json . f.yml', 'yq -r .a f.yml', 'sed -n 1p f', "sed 's/a/b/' f", 'sed -E s/a/b/ f'],
    ['sort -o out.txt in.txt', 'sort -oout.txt in.txt', 'sort -uo out.txt in.txt', 'sort --output=out.txt in.txt', 'sort --output out.txt in.txt', 'yq -i .a=1 f.yml', 'yq --inplace .a=1 f.yml', 'yq -yi .a=1 f.yml', 'sed -i.bak s/a/b/ f', 'sed --in-place s/a/b/ f'],
  ],
  [
    ['find . -name x', 'find . -exec grep -l x {} +', 'find . -exec grep -l x {} \\;', 'find . -type f -execdir cat {} \\;', 'find . -exec cp {} /tmp/x \\;'],
    ['find . -delete', 'find . -fprint out', 'find . -fprint0 out', 'find . -fprintf out %p', 'find . -fls out', 'find . -ok cat {} \\;', 'find . -exec rm {} +', 'find . -exec sed -i s/a/b/ {} +', 'find . -exec ./tool {} \\;', 'find . -exec $tool {} \\;', 'find . -exec cat {} \\; -exec rm {} \\;'],
  ],
  [
    ['mv /tmp/a /tmp/b', 'mv -f /tmp/a /tmp/b /tmp/d/', 'mv -t /tmp/d /tmp/a', 'cp src/a.ts /tmp/a.ts', 'cp -t /tmp/d a b', 'cp --target-directory=/tmp/d a b', 'cp a "$TMPDIR/a"', 'tar xzf a.tgz -C /tmp/x', 'echo a > /tmp/a..b'],
    ['mv src/a.ts /tmp/a.ts', 'mv "$src" /tmp/a.ts', 'mv -t src /tmp/a /tmp/b', 'mv --target-directory=src /tmp/a /tmp/b', 'cp -t src /tmp/a', 'cp -rtsrc a /tmp/b', 'cp --target-directory=src a /tmp/b', 'cp --target-directory src a /tmp/b', 'cp /tmp/a "$dest"', 'cp f /tmp/../home/u/f', 'mv /tmp/a /tmp/../home/u/f', 'mkdir /tmp/x/..', 'echo a > /tmp/../home/u/f', 'tar xzf a.tgz -C /tmp/../home/u'],
  ],
]

test('read and write forms of each program', () => {
  const wrong: string[] = []
  for (const [reads, writes] of TABLE) {
    for (const command of reads) if (isWrite(command) || !provableRead(command)) wrong.push(command + ': want a read')
    for (const command of writes) if (!isWrite(command) || provableRead(command)) wrong.push(command + ': want a write')
  }
  expect(wrong).toEqual([])
})

test('an apostrophe in a heredoc body hides no later redirect', () => {
  expect(isWrite("cat <<'EOF'\nit's\nEOF\n{ ls; } > 'out.txt'")).toBe(true)
  expect(isWrite("cat <<'EOF'\nit's\nEOF\n{ ls; } > '/tmp/out.txt'")).toBe(false)
  expect(isWrite("cat <<'EOF'\nit's a > b\nEOF\necho 'x'")).toBe(false)
  expect(isWrite('cat <<-EOF\n\tsay "a\n\tEOF\n{ ls; } > "out.txt"')).toBe(true)
})

test('a find -exec nested past 16 levels stays unread', () => {
  expect(commands('find . -exec '.repeat(16) + 'ls {} +')?.at(-1)?.name).toBe('ls')
  expect(provableRead('find . -exec '.repeat(16) + 'ls {} +')).toBe(true)
  expect(commands('find . -exec '.repeat(17) + 'ls {} +')).toBeUndefined()
  expect(provableRead('find . -exec '.repeat(17) + 'ls {} +')).toBe(false)
})

test('readReason holds the program and the table\'s own verb, no argument text', () => {
  const cases: [string, string][] = [
    ['cat /etc/secret', 'cat'],
    ['git -C /secret log --grep secret | head', 'git log'],
    ['git tag -l secret', 'git tag'],
    ['kubectl -n secret rollout status deploy/secret', 'kubectl rollout status'],
    ['docker compose -f secret ps', 'docker compose ps'],
    ['aws ec2 describe-secret', 'aws describe-*'],
    ['aws s3 ls s3://secret', 'aws s3 ls'],
    ['systemctl is-secret x', 'systemctl is-*'],
    ['ip addr show secret', 'ip show'],
    ['gh api repos/secret', 'gh api'],
    ['git --version', 'git'],
  ]
  for (const [command, reason] of cases) expect(readReason(command)).toBe(reason)
  expect(readReason('git secret')).toBe('git')
  expect(readReason('./secret x')).toBeUndefined()
})
