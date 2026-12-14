import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const toolchain = 'nightly-2026-12-08';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const desktop = join(root, 'apps/desktop');
const manifest = join(desktop, 'src-tauri/Cargo.toml');
const output = join(root, 'coverage/entra-rust');
const src = join(dirname(manifest), 'src');
const nativeTests = join(desktop, 'native-tests');
// The Linux and Windows jobs exercise the AppImage launcher and Win32 tray respectively.
const outsideMacosCoverage = new Set(['native_ui.rs', 'linux_launcher.rs', 'windows_tray.rs']);
const sources = readdirSync(src)
  .filter((name) => name.endsWith('.rs') && !outsideMacosCoverage.has(name))
  .map((name) => join(src, name));
const { values } = parseArgs({
  options: {
    native: { type: 'boolean' },
    'min-lines': { type: 'string' },
    'min-branches': { type: 'string' },
  },
});

function threshold(name) {
  const value = values[name];
  if (value === undefined) return 0;
  const number = Number(value);
  assert(value.trim() !== '' && Number.isFinite(number) && number >= 0 && number <= 100,
    `--${name} must be a percentage from 0 to 100`);
  return number;
}

const minLines = threshold('min-lines');
const minBranches = threshold('min-branches');

function run(command, args, { capture = false, env = {} } = {}) {
  const child = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    maxBuffer: 32 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.status !== 0 && args[1] === 'rustc' && child.stdout) {
    for (const line of child.stdout.trim().split('\n')) {
      const rendered = JSON.parse(line).message?.rendered;
      if (rendered) process.stderr.write(rendered);
    }
  }
  assert.equal(child.status, 0, `${[basename(command), ...args.slice(0, 2)].join(' ')} exited ${child.signal ?? child.status}`);
  return child.stdout;
}

const cargo = process.env.CARGO || 'cargo';
const rustc = process.env.RUSTC || 'rustc';
const targetDir = join(output, 'target');

function compile(targetArgs, env = {}) {
  const log = run(cargo, [
    `+${toolchain}`, 'rustc', '--locked', '--manifest-path', manifest,
    ...targetArgs, '--message-format=json', '--', '-C', 'instrument-coverage', '-Z', 'coverage-options=branch',
  ], { capture: true, env: { CARGO_TARGET_DIR: targetDir, ...env } });
  const messages = log.trim().split('\n').map((line) => JSON.parse(line));
  const artifact = messages.find(({ executable, target }) => executable && target?.name === 'entra-desktop');
  assert(artifact?.executable, 'Cargo did not emit the ENTRA desktop executable');
  return artifact.executable;
}

function measureToolchain() {
  const sysroot = run(rustc, [`+${toolchain}`, '--print', 'sysroot'], { capture: true }).trim();
  const version = run(rustc, [`+${toolchain}`, '-vV'], { capture: true });
  const target = version.match(/^host: (.+)$/m)?.[1];
  assert(target?.endsWith('-apple-darwin'), 'Rust branch coverage requires a native macOS toolchain');
  const tools = join(sysroot, 'lib/rustlib', target, 'bin');
  for (const name of ['llvm-profdata', 'llvm-cov']) {
    assert(existsSync(join(tools, name)), `Install the matching LLVM tools with rustup component add --toolchain ${toolchain} llvm-tools-preview`);
  }
  return { tools, version: version.trim() };
}

function reportLcov(llvm, binaries, data) {
  return run(join(llvm, 'llvm-cov'), [
    'export', binaries[0], ...binaries.slice(1).map((binary) => `--object=${binary}`),
    `--instr-profile=${data}`, '--format=lcov', '--unify-instantiations', '--sources', ...sources,
  ], { capture: true });
}

function productionRecords(lcov) {
  return lcov.split('end_of_record\n').filter((record) => record.trim()).map((record) => {
    const entries = record.split('\n').filter(Boolean);
    const absolute = entries.find((line) => line.startsWith('SF:'))?.slice(3);
    assert(sources.includes(absolute), `Unexpected coverage source ${absolute}`);
    const testHooks = basename(absolute) === 'main.rs'
      ? readFileSync(absolute, 'utf8').split('\n').flatMap((line, index) => line.includes('native_ui::') ? [index + 1] : [])
      : [];
    const lineMetrics = { covered: 0, total: 0 };
    const branchMetrics = { covered: 0, total: 0 };
    const production = entries.filter((line) => {
      const [kind, values] = line.split(':', 2);
      if (kind !== 'DA' && kind !== 'BRDA') return !/^(LF|LH|BRF|BRH):/.test(line);
      const fields = values.split(',');
      if (testHooks.includes(Number(fields[0]))) return false;
      const isLine = kind === 'DA';
      const metrics = isLine ? lineMetrics : branchMetrics;
      metrics.total++;
      if (Number(fields[isLine ? 1 : 3]) > 0) metrics.covered++;
      return true;
    });
    production.push(`BRF:${branchMetrics.total}`, `BRH:${branchMetrics.covered}`, `LF:${lineMetrics.total}`, `LH:${lineMetrics.covered}`);
    return { absolute, production, lines: lineMetrics, branches: branchMetrics };
  });
}

function withPercentage(counts) {
  return { ...counts, percentage: counts.total ? 100 * counts.covered / counts.total : null };
}

function summarize(records) {
  assert.equal(records.length, sources.length, 'LLVM did not report all production Rust source files');
  assert.equal(new Set(records.map(({ absolute }) => absolute)).size, sources.length, 'LLVM reported a production file more than once');
  const totals = {};
  for (const metric of ['lines', 'branches']) {
    const covered = records.reduce((sum, record) => sum + record[metric].covered, 0);
    const total = records.reduce((sum, record) => sum + record[metric].total, 0);
    assert(total > 0, `LLVM reported no ${metric} for the production desktop crate`);
    totals[metric] = withPercentage({ covered, total });
  }
  return {
    ...totals,
    files: Object.fromEntries(records.map(({ absolute, lines, branches }) => [
      relative(root, absolute), { lines: withPercentage(lines), branches: withPercentage(branches) },
    ])),
  };
}

function profiles(directory) {
  const matches = readdirSync(directory).filter((name) => name.endsWith('.profraw')).map((name) => join(directory, name));
  assert(matches.length, `No Rust profiles were written in ${directory}`);
  return matches;
}

assert.equal(process.platform, 'darwin', 'Rust branch coverage is for the macOS Tauri desktop');
const { tools: llvm, version: compiler } = measureToolchain();
mkdirSync(output, { recursive: true });
const attempt = mkdtempSync(join(output, 'run-'));
const unitDir = join(attempt, 'unit');
mkdirSync(unitDir);
const rawApp = values.native ? (() => {
  run('npm', ['run', 'build:web', '-w', '@entra/desktop']);
  return compile(['--bin', 'entra-desktop', '--features', 'tauri/custom-protocol,native-ui-tests'], {
    TAURI_CONFIG: readFileSync(join(nativeTests, 'tauri-test-config.json'), 'utf8'),
  });
})() : compile(['--bin', 'entra-desktop']);
const unit = compile(['--tests']);
run(unit, [], {
  env: {
    ENTRA_DESKTOP_PORT: undefined,
    ENTRA_DATA_DIR: undefined,
    ENTRA_LOCAL_TOKEN: undefined,
    ENTRA_DESKTOP_DEV_NODE: undefined,
    ENTRA_WEB_DIR: undefined,
    LLVM_PROFILE_FILE: join(unitDir, '%p.profraw'),
  },
});
const unitProfiles = profiles(unitDir);
const unitData = join(attempt, 'unit.profdata');
run(join(llvm, 'llvm-profdata'), ['merge', '-sparse', ...unitProfiles, '-o', unitData]);
const unitLcov = reportLcov(llvm, [rawApp, unit], unitData);
const unitRecords = productionRecords(unitLcov);
const inputs = { unit: summarize(unitRecords) };
let records = unitRecords;

if (values.native) {
  const nativeDir = join(attempt, 'native');
  mkdirSync(nativeDir);
  run(process.execPath, [join(nativeTests, 'run.mjs')], {
    env: { ENTRA_DESKTOP_NATIVE_BINARY: rawApp, LLVM_PROFILE_FILE: join(nativeDir, '%p.profraw') },
  });
  const nativeProfiles = profiles(nativeDir);
  const nativeData = join(attempt, 'native.profdata');
  const combinedData = join(attempt, 'combined.profdata');
  run(join(llvm, 'llvm-profdata'), ['merge', '-sparse', ...nativeProfiles, '-o', nativeData]);
  run(join(llvm, 'llvm-profdata'), ['merge', '-sparse', ...unitProfiles, ...nativeProfiles, '-o', combinedData]);
  inputs.native = summarize(productionRecords(reportLcov(llvm, [rawApp, unit], nativeData)));
  records = productionRecords(reportLcov(llvm, [rawApp, unit], combinedData));
}

const summary = {
  compiler,
  platform: process.platform,
  architecture: process.arch,
  ...summarize(records),
  inputs,
  minimum: { lines: minLines, branches: minBranches },
  profiles: relative(root, attempt),
};
writeFileSync(join(output, 'lcov.info'), records.map(({ production }) => production.join('\n') + '\nend_of_record\n').join(''));
writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
for (const metric of ['lines', 'branches']) {
  const { covered, total, percentage } = summary[metric];
  const minimum = summary.minimum[metric];
  console.log(`Rust ${metric}: ${percentage.toFixed(2)}% (${covered}/${total})`);
  if (percentage < minimum) {
    console.error(`Rust ${metric} must reach ${minimum}%`);
    process.exitCode = 1;
  }
}
console.log(`Coverage report: ${relative(root, resolve(output, 'summary.json'))}`);
