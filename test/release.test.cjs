const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

test('release preview preserves grouped details before and after label selection', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const read = file => readFileSync(join(cwd, file), 'utf8');
  run('git', 'init', '-q', '-b', 'main');
  run('git', 'config', 'user.name', 'Test');
  run('git', 'config', 'user.email', 'test@example.invalid');
  mkdirSync(join(cwd, '.github'));
  copyFileSync(join(__dirname, '../.github/prepare-release.cjs'), join(cwd, '.github/prepare-release.cjs'));
  const pkg = { name: 'release-test', version: '0.6.21' };
  writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }));
  const commit = message => run('git', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', message);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ ...pkg, name: 'codex-ext' }));
  writeFileSync(join(cwd, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
  run('git', 'add', '.');
  commit('build: 初始化项目');
  run('git', 'tag', 'upstream');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(cwd, 'CHANGELOG.md'), '# Changelog\n');
  run('git', 'add', '.');
  commit('fix: 会话恢复\n\n保留原始分栏.\n\nfeat: 新增排序\n\nRelease-As: 0.7.0\nSigned-off-by: Test <test@example.invalid>');
  const notes = join(cwd, '.git/notes.md');
  const prepare = (type, base = 'main') => run(process.execPath, '.github/prepare-release.cjs', 'prepare', type, base, notes);
  assert.equal(prepare('', 'upstream'), '');
  const preview = readFileSync(notes, 'utf8');
  assert.match(preview, /问题修复\n\n- 会话恢复\n  - 保留原始分栏/);
  assert.match(preview, /新增功能\n\n- 新增排序/);
  assert.doesNotMatch(preview, /初始化项目|Unreleased|Release-As|Signed-off-by|✓/);
  for (const row of ['release:patch | 0.6.22', 'release:minor | 0.7.0', 'release:major | 1.0.0']) {
    assert.ok(preview.includes(row));
  }
  assert.equal(run('git', 'status', '--porcelain'), '');
  assert.equal(prepare('minor', 'upstream'), '0.7.0');
  const selected = readFileSync(notes, 'utf8');
  assert.equal(selected.split('## 版本选择')[0], preview.split('## 版本选择')[0]);
  assert.match(selected, /✓ release:minor/);
  assert.ok(read('CHANGELOG.md').endsWith(preview.split('## 版本选择')[0].slice('## 本次更新\n\n'.length).trimEnd() + '\n'));

  run('git', 'add', 'CHANGELOG.md', 'package.json', 'package-lock.json');
  const bot = '41898282+github-actions[bot]@users.noreply.github.com';
  run('git', 'config', 'user.email', bot);
  commit('chore(release): 发布 v0.7.0');
  assert.equal(run(process.execPath, '.github/prepare-release.cjs', 'verify', 'minor', 'upstream'), '0.7.0');
  run('git', 'switch', '-qc', 'rewritten', 'main^1');
  run('git', 'commit', '--amend', '--allow-empty', '-qm', 'fix: 重写开发记录');
  assert.equal(run(process.execPath, '.github/prepare-release.cjs', 'check-candidate', 'main', 'main~2'), '0.7.0');
  assert.equal(run('git', 'status', '--porcelain'), '');

  run('git', 'switch', '-qc', 'manual', 'main');
  const reject = () => assert.throws(() => run(process.execPath, '.github/prepare-release.cjs',
    'check-candidate', 'HEAD', 'main~2'), /Refusing/);
  for (const file of ['package.json', 'package-lock.json', 'CHANGELOG.md']) {
    const content = read(file);
    const edited = file === 'CHANGELOG.md' ? content + 'manual' :
      JSON.stringify({ ...JSON.parse(content), publisher: 'manual' });
    writeFileSync(join(cwd, file), edited);
    run('git', 'commit', '--amend', '--no-edit', '-qa');
    reject();
    writeFileSync(join(cwd, file), content);
    run('git', 'commit', '--amend', '--no-edit', '-qa');
  }
  run('git', 'config', 'user.email', 'test@example.invalid');
  commit('fix: 人工追加提交');
  reject();
  run('git', 'switch', '-qc', 'develop', 'main');
  commit('docs: 调整说明\n\n补充安装步骤.');
  prepare('');
  const later = readFileSync(notes, 'utf8');
  assert.match(later, /文档更新\n\n- 调整说明\n  - 补充安装步骤/);
  assert.match(later, /release:minor \| 0\.8\.0/);
  assert.doesNotMatch(later, /会话恢复/);

  run('git', 'switch', 'main');
  writeFileSync(join(cwd, 'CHANGELOG.md'), '# Changelog\n');
  run('git', 'commit', '-qam', 'test: 模拟不同初始版本');
  assert.equal(prepare('patch'), '0.7.1');
});
