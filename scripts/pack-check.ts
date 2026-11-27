// The check that what npm would publish works, run as `npm run test:pack`.
//
// Every other gate in this repository runs against the workspaces, where a
// package resolves to its own directory and sees every file in it. A creator
// sees only what the tarball holds, and the two differ silently: before any
// package declared `files`, npm read .gitignore, left `dist/` out of every
// tarball and would have published packages that could not load. So this packs
// every package, installs the tarballs into an empty project outside the
// repository, typechecks a world there against the declarations that shipped,
// and boots it on the packages that were installed.
//
// It needs the network once, for the third-party dependencies the packages
// declare (socket.io): those come from the registry, as they would for anyone.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const packagesDir = join(root, 'packages');
// npm and npx are batch files on Windows, which execFileSync only starts
// through a shell.
const shell = process.platform === 'win32';

interface IManifest {
  name: string;
  version: string;
}

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, shell, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function readManifest(path: string): IManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as IManifest;
}

const problems: string[] = [];
const work = mkdtempSync(join(tmpdir(), 'mudloom-pack-'));
const keep = process.env.MUDLOOM_PACK_KEEP === '1';

try {
  const tarballs = join(work, 'tarballs');
  const project = join(work, 'project');
  mkdirSync(tarballs);
  mkdirSync(project);

  // Packed through npm itself, prepack included, so each tarball is built the
  // way `npm publish` would build it rather than from whatever dist/ is lying
  // around.
  const names: string[] = [];
  for (const entry of readdirSync(packagesDir).sort()) {
    const dir = join(packagesDir, entry);
    if (!existsSync(join(dir, 'package.json'))) continue;
    names.push(readManifest(join(dir, 'package.json')).name);
    run('npm', ['pack', '--silent', '--pack-destination', tarballs], dir);
  }

  writeFileSync(
    join(project, 'package.json'),
    `${JSON.stringify({ name: 'pack-check', private: true, type: 'module' }, null, 2)}\n`,
  );
  cpSync(join(import.meta.dirname, 'pack-fixture'), project, { recursive: true });

  const files = readdirSync(tarballs).map((file) => join(tarballs, file));
  run('npm', ['install', '--no-audit', '--no-fund', '--no-save', ...files], project);

  // What each installed package holds, read from node_modules: a tarball's
  // contents are what a creator gets, so this is where they are judged.
  for (const name of names) {
    const dir = join(project, 'node_modules', ...name.split('/'));
    const manifest = readManifest(join(dir, 'package.json'));
    const source = readManifest(join(packagesDir, name.replace('@mudloom/', ''), 'package.json'));
    if (manifest.version !== source.version) problems.push(`${name}: installed ${manifest.version}`);
    for (const file of ['LICENSE', 'README.md', 'dist/index.js', 'dist/index.d.ts']) {
      if (!existsSync(join(dir, file))) problems.push(`${name}: ships no ${file}`);
    }
    for (const file of ['tsconfig.json', 'tests', 'node_modules']) {
      if (existsSync(join(dir, file))) problems.push(`${name}: ships ${file}`);
    }
  }

  // The client is installed for its files and needs nothing to run: a game
  // that serves it must not pull in a browser framework or a bundler.
  for (const name of ['react', 'react-dom', 'vite', 'socket.io-client']) {
    if (existsSync(join(project, 'node_modules', name))) problems.push(`installing the packages pulled in ${name}`);
  }

  // The fixture typechecked against the declarations that shipped, with this
  // repository's compiler and Node's types, since the project installs
  // neither.
  writeFileSync(
    join(project, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          erasableSyntaxOnly: true,
          verbatimModuleSyntax: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: ['node'],
          typeRoots: [join(root, 'node_modules', '@types')],
        },
        include: ['check.ts', 'game'],
      },
      null,
      2,
    )}\n`,
  );
  try {
    run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', project], project);
  } catch (error) {
    problems.push(`the fixture does not typecheck against the shipped declarations:\n${String((error as { stdout?: string }).stdout ?? error)}`);
  }

  if (problems.length === 0) {
    try {
      process.stdout.write(run(process.execPath, ['check.ts'], project));
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      problems.push(`the installed packages did not boot the world:\n${failure.stdout ?? ''}${failure.stderr ?? String(error)}`);
    }
  }
} finally {
  if (keep) console.log(`pack check: left ${work} in place`);
  else rmSync(work, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error(`pack check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
