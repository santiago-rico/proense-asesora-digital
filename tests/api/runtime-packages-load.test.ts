import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

/**
 * Vercel's Node.js launcher cannot require() an ES module, although plain Node
 * 22.12+ can. jsdom 30 (#189) broke every form endpoint in production that way
 * (its html-encoding-sniffer requires the ESM-only @exodus/bytes, so each
 * function crashed on load with ERR_REQUIRE_ESM) while tests, the build and a
 * local run all passed. This loads every package the api/ functions import at
 * runtime, including through the src/ helpers they share, with require(esm)
 * turned off as on Vercel, then compiles the functions themselves and loads
 * each one the same way.
 *
 * The functions are compiled with TypeScript, not loaded through tsx or Vite:
 * tsx loads an ESM-only package through require() even with require(esm)
 * turned off, so it would let the jsdom 30 crash through.
 */

const ROOT = path.resolve(__dirname, '../..');
/** Inside the repo so the compiled functions resolve packages from its node_modules. */
const OUT = path.join(ROOT, 'node_modules/.cache/runtime-packages-load-test');

/** The form endpoints; each must load as deployed. */
const FORM_ENDPOINTS = [
  'send-email',
  'send-quote-request',
  'send-insurance-application-email',
  'send-modification-request',
  'send-cancellation-request',
];
const BUILTINS = new Set(builtinModules);

/** Value imports only (`import type` is erased and never loaded), static or dynamic. */
const STATIC_IMPORT = /^\s*import\s+(?!type\s)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
const DYNAMIC_IMPORT = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function listApiFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listApiFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Bare specifiers imported by `files` and, recursively, by the local files they import. */
function runtimePackages(files: string[]): string[] {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const queue = [...files];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const [, specifier] of [...source.matchAll(STATIC_IMPORT), ...source.matchAll(DYNAMIC_IMPORT)]) {
      if (specifier.startsWith('.')) {
        // api/ imports TS sources by their compiled .js name.
        const base = path.resolve(path.dirname(file), specifier).replace(/\.js$/, '');
        const local = ['.ts', '.tsx'].map(ext => base + ext).find(existsSync);
        if (local) queue.push(local);
      } else if (!specifier.startsWith('node:') && !BUILTINS.has(specifier)) {
        packages.add(specifier);
      }
    }
  }
  return [...packages].sort();
}

describe('api/ runtime packages', () => {
  const packages = runtimePackages(listApiFiles(path.join(ROOT, 'api')));

  it('finds the packages the functions load', () => {
    expect(packages).toEqual(expect.arrayContaining(['zod', 'formidable', 'cookie', 'csrf']));
  });

  it('do not include jsdom or DOMPurify', () => {
    // Form values are escaped by src/utils/html-escape.ts; jsdom's patched
    // releases cannot be loaded by Vercel's launcher (see the comment above).
    expect(packages).not.toContain('jsdom');
    expect(packages).not.toContain('dompurify');
  });

  it('are production dependencies, not devDependencies', () => {
    // Vercel happens to install devDependencies before building, so a runtime
    // package listed there still deploys today; any production-only install
    // (`npm ci --omit=dev`, a changed Vercel default) would ship without it.
    const { dependencies = {} } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const packageName = (specifier: string) =>
      specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    expect(packages.map(packageName).filter(name => !(name in dependencies))).toEqual([]);
  });

  it('load without require(esm), as on Vercel', () => {
    const script = `
      const failures = [];
      for (const name of ${JSON.stringify(packages)}) {
        try { await import(name); } catch (error) { failures.push(name + ': ' + (error.code ?? '') + ' ' + error.message.split('\\n')[0]); }
      }
      console.log(JSON.stringify(failures));
      process.exit(0);
    `;
    const output = execFileSync(
      process.execPath,
      ['--no-experimental-require-module', '--input-type=module', '-e', script],
      { cwd: ROOT, encoding: 'utf8' },
    );
    const failures: string[] = JSON.parse(output.trim().split('\n').pop()!);
    expect(failures).toEqual([]);
  }, 60_000);

  it('every form endpoint loads without require(esm), as on Vercel', async () => {
    const apiDir = path.join(ROOT, 'api');
    const functions = readdirSync(apiDir)
      .filter(name => name.endsWith('.ts') && !name.startsWith('_'))
      .map(name => path.join(apiDir, name));
    expect(functions.map(file => path.basename(file, '.ts'))).toEqual(expect.arrayContaining(FORM_ENDPOINTS));

    // Compile as Vercel does: the root tsconfig.json, next to a package.json with the root's module type.
    rmSync(OUT, { recursive: true, force: true });
    mkdirSync(OUT, { recursive: true });
    const { type = 'commonjs' } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    writeFileSync(path.join(OUT, 'package.json'), JSON.stringify({ type }));
    const { default: ts } = await import('typescript');
    const { config } = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
    const { emitSkipped } = ts.createProgram(functions, {
      ...options,
      rootDir: ROOT,
      outDir: OUT,
      noEmit: false,
      noEmitOnError: false,
      declaration: false,
      composite: false,
      incremental: false,
      sourceMap: false,
    }).emit();
    expect(emitSkipped).toBe(false);

    const compiled = FORM_ENDPOINTS.map(name => path.join(OUT, 'api', `${name}.js`));
    const script = `
      const { pathToFileURL } = await import('node:url');
      const failures = [];
      for (const file of ${JSON.stringify(compiled)}) {
        try {
          const mod = await import(pathToFileURL(file).href);
          if (typeof mod.default !== 'function') failures.push(file + ': no default export');
        } catch (error) { failures.push(file + ': ' + (error.code ?? '') + ' ' + error.message.split('\\n')[0]); }
      }
      console.log(JSON.stringify(failures));
      // The rate limiter's cleanup timer would keep the process alive.
      process.exit(0);
    `;
    const output = execFileSync(
      process.execPath,
      ['--no-experimental-require-module', '--input-type=module', '-e', script],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } },
    );
    const failures: string[] = JSON.parse(output.trim().split('\n').pop()!);
    expect(failures).toEqual([]);
  }, 120_000);
});
