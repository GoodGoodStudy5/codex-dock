const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

function nextVersion(base, type) {
  const [major, minor, patch] = base.split('.').map(Number);
  switch (type) {
    case 'patch': return [major, minor, patch + 1].join('.');
    case 'minor': return [major, minor + 1, 0].join('.');
    case 'major': return [major + 1, 0, 0].join('.');
    default: throw Error('Select exactly one release label.');
  }
}

const [mode, argument, base, notesPath] = process.argv.slice(2);
const { name, version } = JSON.parse(git('show', base + ':package.json'));
const upstream = name === 'codex-ext' && version === '0.6.21';
const previous = upstream ? '# Changelog' : git('show', base + ':CHANGELOG.md').trimEnd();
const first = previous === '# Changelog';
if (!first && !previous.startsWith('# Changelog\n\n## ' + version + ' ')) {
  throw Error('Check the latest release version on main.');
}
const candidate = mode === 'check-candidate' ? argument : '';
const source = candidate ? candidate + '^1' : 'HEAD';
const manifest = file => candidate ? JSON.parse(git('show', source + ':' + file)) : require('../' + file);
const pkg = manifest('package.json');
const lock = manifest('package-lock.json');
let date = new Date().toISOString().slice(0, 10);
let type = argument;
if (candidate) {
  const bot = '41898282+github-actions[bot]@users.noreply.github.com';
  const [parents, author, committer, timestamp, ...message] =
    git('show', '-s', '--format=%P%n%ae%n%ce%n%ct%n%B', candidate).trimEnd().split('\n');
  const target = JSON.parse(git('show', candidate + ':package.json')).version;
  type = ['patch', 'minor', 'major'].find(key => nextVersion(version, key) === target);
  if (!type || parents.includes(' ') || author !== bot || committer !== bot ||
      message.join('\n') !== 'chore(release): 发布 v' + target) {
    throw Error('Refusing to replace an unrecognized release commit.');
  }
  git('merge-base', '--is-ancestor', base, source);
  date = new Date(Number(timestamp) * 1000).toISOString().slice(0, 10);
}
const next = mode === 'prepare' && !type ? '' : nextVersion(version, type);
if (mode === 'verify') {
  if ([pkg.version, lock.version, lock.packages[''].version].some(v => v !== next) ||
      !git('show', 'HEAD:CHANGELOG.md').startsWith('# Changelog\n\n## ' + next + ' ')) {
    throw Error('The selected label does not match the release files.');
  }
} else if (mode === 'prepare' || candidate) {
  if (pkg.version !== version) throw Error('Sync the develop version with main before preparing a release.');
  const messages = git('log', '--no-merges', '--format=%B%x00', first && !upstream ? source : base + '..' + source);
  const headings = new Map([
    ['feat', '新增功能'], ['fix', '问题修复'], ['perf', '性能优化'], ['revert', '变更撤销'],
    ['docs', '文档更新'], ['refactor', '代码重构'], ['test', '测试调整'],
    ['ci', '工程调整'], ['chore', '工程调整'], ['build', '工程调整'], ['style', '工程调整']
  ]);
  const groups = new Map();
  for (const message of messages.split('\0')) {
    let section;
    for (const raw of message.trim().split('\n')) {
      const line = raw.trim().replace(/^[-*+]\s+/, '');
      if (!line || /^(?:Release-As|[\w-]+-by|Change-Id|Reviewed-on|Refs|Closes|Fixes):\s/i.test(line)) continue;
      const match = line.match(/^(\w+)(?:\([^)]*\))?(!)?: (.+)$/);
      const breaking = /^BREAKING[ -]CHANGE: /.test(line);
      if (section && !breaking && !headings.has(match?.[1]) && !match?.[2]) {
        section.push('  - ' + line);
        continue;
      }
      const heading = breaking || match?.[2] ? '不兼容变更' : headings.get(match?.[1]) ?? '其他调整';
      if (!groups.has(heading)) groups.set(heading, []);
      section = groups.get(heading);
      section.push('- ' + (match?.[3] ?? line.replace(/^BREAKING[ -]CHANGE: /, '')));
    }
  }
  if (!groups.size) throw Error('No changes since the last release.');
  const notes = Array.from(groups, ([heading, lines]) => '### ' + heading + '\n\n' + lines.join('\n')).join('\n\n');
  if (notesPath) {
    const rows = ['patch', 'minor', 'major'].map(label =>
      '| ' + (label === type ? '✓ ' : '') + 'release:' + label + ' | ' + nextVersion(version, label) + ' |');
    const status = next ? '目标版本 v' + next : '请在 Labels 中选择且仅选择一个版本标签.';
    writeFileSync(notesPath, ['## 本次更新', '', notes, '', '## 版本选择', '', status, '',
      '| 版本标签 | 目标版本 |', '| --- | --- |', ...rows, ''].join('\n'));
  }
  if (!type) process.exit(0);
  pkg.version = next;
  lock.version = next;
  lock.packages[''].version = next;
  const files = {
    'package.json': JSON.stringify(pkg, null, 2) + '\n',
    'package-lock.json': JSON.stringify(lock, null, 2) + '\n',
    'CHANGELOG.md': '# Changelog\n\n## ' + next + ' (' + date + ')\n\n' +
      notes + previous.slice('# Changelog'.length) + '\n'
  };
  if (candidate) {
    const changes = git('diff', '--no-renames', '--name-only', '-z', source, candidate).split('\0').filter(Boolean);
    if (changes.length !== Object.keys(files).length || changes.some(file => !Object.hasOwn(files, file)) ||
        git('diff', '--summary', source, candidate) ||
        changes.some(file => git('show', candidate + ':' + file) !== files[file])) {
      throw Error('Refusing to overwrite manual changes on release/next.');
    }
  } else {
    for (const [file, content] of Object.entries(files)) writeFileSync(file, content);
  }
} else {
  throw Error('Expected prepare or verify.');
}
console.log(next);
