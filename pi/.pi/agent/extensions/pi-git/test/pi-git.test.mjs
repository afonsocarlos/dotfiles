import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blocksGit } from '../guard.ts';
import { commit } from '../commit.ts';

test('allow inspection without interpreting mentions as commands', () => {
  for (const line of [
    'git status --short', 'git --no-pager diff --cached', 'git branch --show-current',
    'git log -10 --format=%s', 'git config --get user.name', 'git ls-files', 'git stash list',
    'git tag -l', 'git worktree list', 'git remote -v', 'git -C /tmp/repo show HEAD',
    'rg "git add" README.md', 'echo "git push"', 'git grep foo | head',
  ]) assert.equal(blocksGit(line), false, line);
});

test('block writes, including commands the upstream guard allowed', () => {
  for (const line of [
    'git add .', 'git commit -m test', 'git commit --amend', 'git fetch', 'git push',
    'git checkout -- src/file', 'git reset', 'git restore .', 'git clean -f', 'git stage -u',
    'git branch new', 'git branch -D x', 'git tag release', 'git stash', 'git worktree add path',
    'git config user.name test', 'git update-ref ref value', 'git -C nested pull',
    '/usr/bin/git switch main', 'sudo -u me git rebase main', 'env LANG=C git rm x',
    'git log && git merge branch', 'echo $(git mv a b)', 'bash -lc "git push"',
    'find . -exec git add {} +', 'ls | xargs git rm', 'sudo -n /usr/bin/git push',
    'git diff --output=patch', 'git unknown-alias', 'git submodule init', 'git write-tree',
  ]) assert.equal(blocksGit(line), true, line);
});

function fixture(options = {}) {
  const calls = [], prompts = [], notices = [];
  let tree = 'original', head = 'head';
  const controller = new AbortController();
  const pi = {
    async exec(command, args, { cwd }) {
      assert.equal(command, 'git');
      calls.push(args);
      const [cmd, arg] = args;
      if (arg !== '--show-toplevel') assert.equal(cwd, '/repo');
      const out = (stdout = '', code = 0, stderr = '') => ({ stdout, code, stderr });
      switch (cmd) {
        case 'rev-parse': return arg === '--show-toplevel' ? out('/repo\n') : options.unborn ? out('', 1) : out(head);
        case 'ls-files':
          if (arg === '--unmerged') return out(options.conflict ? 'file' : '');
          return options.rules ? out('CONTRIBUTING.md\0') : out();
        case 'show': return out(options.rules);
        case 'add': return options.addError ? out('', 1, 'staging failed') : out();
        case 'diff':
          assert.ok(args.includes('--cached'));
          if (args.includes('--raw')) return out(options.empty ? '' : tree);
          return out(options.empty ? '' : args.includes('--stat') ? 'a | 1 +' : '+staged hunk');
        case 'log':
          if (args.includes('--format=%B')) return out('fix: correct tax\n\nRefs: #42\n');
          return out(options.history ?? 'feat: first\nfix: second\ntest(api): third');
        case 'commit': return out('committed');
        default: throw Error(`Unexpected Git call: ${cmd}`);
      }
    },
  };
  const luna = { provider: 'github-copilot', id: 'gpt-6-luna' };
  const ctx = {
    cwd: '/repo/subdir', model: { provider: 'github-copilot', id: 'gpt-6.3-astra' }, waitForIdle: async () => {},
    ui: { notify: message => notices.push(message) },
    modelRegistry: {
      getAvailable() {
        const others = [ctx.model, { provider: 'another-provider', id: luna.id }];
        return options.unavailable ? others : [...others, luna];
      },
      async complete(model, prompt) {
        prompts.push(prompt);
        assert.equal(model, luna);
        if (options.networkError) throw new Error('Offline');
        if (options.changed) tree = 'changed';
        if (options.moved) head = 'new head';
        if (options.cancel) controller.abort();
        return { stopReason: options.reason ?? 'stop', content: [{ type: 'text', text: options.text ?? 'fix: correct total' }] };
      },
    },
  };
  return { calls, prompts, notices, run: (args = '', command = 'commit') => commit(pi, ctx, args, controller.signal, command) };
}

for (const mode of ['', '--all', '--update']) {
  test(`/commit ${mode}: stage exactly once if requested and commit only the index`, async () => {
    const { run, calls, prompts } = fixture();
    await run(mode);
    assert.deepEqual(calls.filter(([cmd]) => cmd === 'add'), mode ? [['add', mode]] : []);
    assert.deepEqual(calls.at(-1), ['commit', '-m', 'fix: correct total']);
    const data = JSON.parse(prompts[0].messages[0].content);
    assert.equal(data.patch, '+staged hunk');
    assert.equal(data.subjects[1], 'fix: second');
    assert.equal(prompts[0].tools, undefined);
  });
}

for (const mode of ['', '--all', '--update']) {
  test(`/amend ${mode}: respect staging mode and keep a fitting message`, async () => {
    const { run, calls, prompts } = fixture({ text: 'KEEP_MESSAGE' });
    await run(mode, 'amend');
    assert.deepEqual(calls.filter(([cmd]) => cmd === 'add'), mode ? [['add', mode]] : []);
    assert.deepEqual(calls.at(-1), ['commit', '--amend', '--no-edit']);
    const data = JSON.parse(prompts[0].messages[0].content);
    assert.equal(data.previousMessage, 'fix: correct tax\n\nRefs: #42');
    assert.equal(data.patch, '+staged hunk');
    assert.match(prompts[0].systemPrompt, /combined result/);
  });
}

for (const command of ['commit', 'amend']) {
  test(`/${command} stops before staging if Copilot Luna is unavailable`, async () => {
    const { run, calls, prompts } = fixture({ unavailable: true });
    await assert.rejects(run('--all', command), /requires github-copilot\/gpt-6-luna/);
    assert.deepEqual(calls, []);
    assert.deepEqual(prompts, []);
  });

  test(`/${command} never falls back if Luna fails`, async () => {
    for (const options of [{ networkError: true }, { reason: 'error' }]) {
      const { run, calls, prompts } = fixture(options);
      await assert.rejects(run('', command), /github-copilot\/gpt-6-luna/);
      assert.equal(prompts.length, 1);
      assert.equal(calls.some(([cmd]) => cmd === 'commit'), false);
    }
  });
}

test('/amend can update the message for the combined result', async () => {
  const text = 'fix: correct tax and shipping totals\n\nRefs: #42';
  const { run, calls } = fixture({ text });
  await run('', 'amend');
  assert.deepEqual(calls.at(-1), ['commit', '--amend', '-m', text]);
});

test('/amend does not rewrite history with an empty index', async () => {
  const { run, calls, prompts, notices } = fixture({ empty: true });
  await run('', 'amend');
  assert.match(notices[0], /Nothing staged.*\/amend/);
  assert.equal(prompts.length, 0);
  assert.equal(calls.some(([cmd]) => ['commit', 'add'].includes(cmd)), false);
});

test('/amend requires an existing commit before staging', async () => {
  const { run, calls } = fixture({ unborn: true });
  await assert.rejects(run('--all', 'amend'), /No previous commit/);
  assert.equal(calls.some(([cmd]) => ['commit', 'add'].includes(cmd)), false);
});

test('/amend stops if HEAD moves or the staged changes change', async () => {
  for (const options of [{ moved: true }, { changed: true }]) {
    const { run, calls } = fixture({ ...options, text: 'KEEP_MESSAGE' });
    await assert.rejects(run('', 'amend'), /Review and retry \/amend/);
    assert.equal(calls.some(([cmd]) => cmd === 'commit'), false);
  }
});

test('fresh repository: allow a simple message without an imposed prefix', async () => {
  const { run, calls } = fixture({ unborn: true, text: 'Add the project skeleton' });
  await run();
  assert.equal(calls.some(([cmd]) => cmd === 'log'), false);
  assert.deepEqual(calls.at(-1), ['commit', '-m', 'Add the project skeleton']);
});

test('supply explicit project guidance and preserve custom conventions', async () => {
  const rules = 'Commit format: start with [API]';
  const { run, calls, prompts } = fixture({ rules, text: '[API] Correct total' });
  await run();
  assert.ok(prompts[0].messages[0].content.includes(rules));
  assert.deepEqual(calls.at(-1), ['commit', '-m', '[API] Correct total']);
});

test('empty index: do not fall back to staging or ask the model', async () => {
  const { run, calls, prompts, notices } = fixture({ empty: true });
  await run();
  assert.match(notices[0], /Nothing staged/);
  assert.equal(prompts.length, 0);
  assert.equal(calls.some(([cmd]) => ['commit', 'add'].includes(cmd)), false);
});

test('do not automatically resolve merge conflicts', async () => {
  for (const flag of ['--all', '--update']) {
    const { run, calls } = fixture({ conflict: true });
    await assert.rejects(run(flag), /conflicts/);
    assert.equal(calls.some(([cmd]) => cmd === 'add'), false);
  }
});

test('reject unsupported and mixed flags before invoking Git', async () => {
  const { run, calls } = fixture();
  for (const arg of ['--all --update', '--amend', 'all']) await assert.rejects(run(arg), /Usage/);
  assert.deepEqual(calls, []);
});

for (const options of [{ changed: true }, { cancel: true }, { text: '' }, { text: 'FIX: caps' }, { reason: 'length' }, { addError: true }]) {
  test(`abort without committing: ${JSON.stringify(options)}`, async () => {
    const { run, calls } = fixture(options);
    await assert.rejects(run(options.addError ? '--all' : ''));
    assert.equal(calls.some(([cmd]) => cmd === 'commit'), false);
  });
}
