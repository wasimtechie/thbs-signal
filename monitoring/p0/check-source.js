import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sources = globSync('monitoring/**/*.js', { cwd: root, exclude: ['monitoring/local/pours/**'] });

for (const source of sources) {
  const check = spawnSync(process.execPath, ['--check', source], { cwd: root, stdio: 'inherit' });
  if (check.error) throw check.error;
  if (check.status !== 0) process.exit(check.status ?? 1);
}

const python = spawnSync('python3', ['-c', [
  'import ast, pathlib',
  'for path in pathlib.Path("monitoring/p0").glob("*.py"):',
  '    ast.parse(path.read_text(), filename=str(path))',
].join('\n')], { cwd: root, stdio: 'inherit' });
if (python.error) throw python.error;
if (python.status !== 0) process.exit(python.status ?? 1);
console.log(`Validated ${sources.length} monitoring JavaScript files and the Python sandbox sources.`);
