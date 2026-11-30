#!/usr/bin/env node
/**
 * Stamp a release version into every version marker a repository keeps.
 *
 * The release pipeline of this organization writes the version *in the
 * repository* and commits it, so the git tag, the GitHub Release and the files
 * in the tree can never disagree. This script is the only writer of version
 * numbers: deploy workflows verify the tree instead of rewriting it.
 *
 * Usage:
 *   node stamp-version.mjs <version>           Write the version everywhere.
 *   node stamp-version.mjs --check <version>   Report mismatches, write nothing.
 *
 * Options:
 *   --check           Verify only; never modify a file.
 *   --quiet           Print the summary only when something is wrong.
 *   --allow-missing   Do not warn when the repository keeps no version marker
 *                     (projects that embed the version at compile time).
 *
 * Environment:
 *   STAMP_IGNORE   Comma or newline separated paths, relative to the repository
 *                  root, exempt from the "unmanaged marker" check.
 *
 * Markers handled:
 *   manifest.json, package.json, composer.json ................... "version"
 *   package-lock.json ........................ "version" + packages[""].version
 *   readme.txt ................................................ "Stable tag:"
 *   *.php with a "Plugin Name:" header ... " * Version:" (WP) / "Version:" (YOURLS)
 *   any tracked *.php ................ const VERSION / define('*VERSION', '...')
 *   build/version.mjs ......... delegated to `node build/version.mjs set <v>`
 *
 * Exit codes: 0 success, 1 mismatch, write failure or unmanaged marker.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const JSON_VERSION_FILES = ['manifest.json', 'package.json', 'composer.json'];
const LOCKFILE = 'package-lock.json';
const README = 'readme.txt';
const HOOK = 'build/version.mjs';

// Vendored and test only PHP never ships, so it never carries the release number.
const PHP_EXCLUDE = /(^|\/)(vendor|dependencies|node_modules|dist|tests)\//;

const PLUGIN_HEADER = /Plugin Name:/i;
const HEADER_WORDPRESS = /^([ \t]*\*[ \t]*Version:[ \t]*)(\S+)[ \t]*$/gm;
const HEADER_YOURLS = /^(Version:[ \t]*)(\S+)[ \t]*$/gm;
const CONST_VERSION = /\bconst[ \t]+VERSION[ \t]*=[ \t]*(["'])([^"']*)\1[ \t]*;/g;
const DEFINE_VERSION = /\bdefine[ \t]*\([ \t]*(["'])([A-Za-z0-9_]*VERSION)\1[ \t]*,[ \t]*(["'])([^"']*)\3[ \t]*\)/g;
const STABLE_TAG = /^(Stable tag:[ \t]*)(\S+)[ \t]*$/gm;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
const positionals = argv.filter((arg) => !arg.startsWith('--'));

let checkOnly = flags.has('--check');
const quiet = flags.has('--quiet');
const allowMissing = flags.has('--allow-missing');

const requested = (positionals[0] ?? '').replace(/^v(?=\d)/, '');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const ignorePaths = (process.env.STAMP_IGNORE ?? '')
  .split(/[\n,]+/)
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => entry.replace(/^\.\//, '').replace(/\/+$/, ''));

const mismatches = [];
const problems = [];
const unmanaged = [];
const stamped = [];
const verified = [];
const inActions = process.env.GITHUB_ACTIONS === 'true';

function annotate(level, message) {
  if (inActions) {
    console.log(`::${level}::${message}`);
  } else if (level === 'error') {
    console.error(`error: ${message}`);
  }
}

function fail(message) {
  problems.push(message);
  annotate('error', message);
}

function say(message) {
  if (!quiet) {
    console.log(message);
  }
}

/** Every file tracked by git, relative to the repository root. */
function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files', '-z'], { maxBuffer: 256 * 1024 * 1024 })
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
  } catch (error) {
    fail(`git ls-files failed: ${error.message}`);
    return [];
  }
}

function isIgnored(rel) {
  return ignorePaths.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
}

/**
 * Values such as {{PLACEHOLDER}}, %s or __VERSION__ are template syntax, not a
 * version: drop-in templates carry them until the plugin renders a real copy.
 */
function isTemplateValue(current) {
  return /[{}%]|__.*__/.test(current);
}

/**
 * Compare one marker with the requested version.
 * Returns true when the marker needs the new value.
 */
function observe(rel, label, current) {
  if (isTemplateValue(current)) {
    say(`  skip ${rel}: ${label} holds a template placeholder ("${current}")`);
    return false;
  }
  if (current === requested) {
    verified.push(`${rel}: ${label}`);
    return false;
  }
  mismatches.push(`${rel}: ${label} is "${current}", expected "${requested}"`);
  return true;
}

/** Replace the value inside a matched marker, keeping the surrounding formatting. */
function withVersion(match, current) {
  const at = match.lastIndexOf(current);
  if (at === -1) {
    return match;
  }
  return `${match.slice(0, at)}${requested}${match.slice(at + current.length)}`;
}

/** Serialize JSON keeping the indentation and the trailing newline of the original. */
function writeJson(abs, data, original) {
  const indentMatch = original.match(/\n([ \t]+)"/);
  const indent = indentMatch ? indentMatch[1] : 2;
  const trailing = original.endsWith('\n') ? '\n' : '';
  const next = `${JSON.stringify(data, null, indent)}${trailing}`;
  if (next !== original) {
    writeFileSync(abs, next);
  }
}

function processJsonFile(rel) {
  const abs = path.join(ROOT, rel);
  const original = readFileSync(abs, 'utf8');
  let data;
  try {
    data = JSON.parse(original);
  } catch {
    fail(`${rel} is not valid JSON`);
    return;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data) || !('version' in data)) {
    say(`  skip ${rel} (no "version" field)`);
    return;
  }
  if (!observe(rel, '"version"', String(data.version)) || checkOnly) {
    return;
  }
  data.version = requested;
  writeJson(abs, data, original);
  stamped.push(`${rel} ("version")`);
}

function processLockfile() {
  const abs = path.join(ROOT, LOCKFILE);
  if (!existsSync(abs)) {
    return;
  }
  const original = readFileSync(abs, 'utf8');
  let data;
  try {
    data = JSON.parse(original);
  } catch {
    fail(`${LOCKFILE} is not valid JSON`);
    return;
  }
  const rootPackage = data.packages?.[''];
  const markers = [];
  if (typeof data.version === 'string') {
    markers.push({ label: '"version"', current: data.version, apply: (value) => { data.version = value; } });
  }
  if (rootPackage && typeof rootPackage.version === 'string') {
    markers.push({ label: 'packages[""].version', current: rootPackage.version, apply: (value) => { rootPackage.version = value; } });
  }
  if (markers.length === 0) {
    say(`  skip ${LOCKFILE} (no version fields)`);
    return;
  }
  let changed = false;
  for (const marker of markers) {
    if (observe(LOCKFILE, marker.label, marker.current) && !checkOnly) {
      marker.apply(requested);
      changed = true;
    }
  }
  if (changed) {
    writeJson(abs, data, original);
    stamped.push(`${LOCKFILE} (${markers.map((marker) => marker.label).join(', ')})`);
  }
}

function processReadme() {
  const abs = path.join(ROOT, README);
  if (!existsSync(abs)) {
    return;
  }
  const original = readFileSync(abs, 'utf8');
  let changed = false;
  const next = original.replace(STABLE_TAG, (match, prefix, current) => {
    if (!observe(README, '"Stable tag:"', current) || checkOnly) {
      return match;
    }
    changed = true;
    return `${prefix}${requested}`;
  });
  if (changed) {
    writeFileSync(abs, next);
    stamped.push(`${README} ("Stable tag:")`);
  }
}

/**
 * Marker patterns of a PHP file. `value` extracts the current version from the
 * captured groups; `rebuild` is only needed for the two header styles, where the
 * value is not a quoted literal.
 */
function phpPatterns(text) {
  const patterns = [];
  if (PLUGIN_HEADER.test(text)) {
    patterns.push({
      label: '" * Version:"',
      regex: HEADER_WORDPRESS,
      value: (_match, _prefix, current) => current,
      rebuild: (_match, prefix) => `${prefix}${requested}`,
    });
    patterns.push({
      label: 'plugin header "Version:"',
      regex: HEADER_YOURLS,
      value: (_match, _prefix, current) => current,
      rebuild: (_match, prefix) => `${prefix}${requested}`,
    });
  }
  patterns.push({
    label: 'const VERSION',
    regex: CONST_VERSION,
    value: (_match, _quote, current) => current,
  });
  patterns.push({
    label: 'define(*VERSION)',
    regex: DEFINE_VERSION,
    value: (_match, _quote, _name, _lastQuote, current) => current,
  });
  return patterns;
}

function processPhpFile(rel) {
  const abs = path.join(ROOT, rel);
  let original;
  try {
    original = readFileSync(abs, 'utf8');
  } catch {
    return;
  }
  let next = original;
  const labels = [];
  for (const pattern of phpPatterns(original)) {
    let changed = false;
    next = next.replace(pattern.regex, (match, ...rest) => {
      const current = pattern.value(match, ...rest);
      if (!observe(rel, pattern.label, current) || checkOnly) {
        return match;
      }
      changed = true;
      return pattern.rebuild ? pattern.rebuild(match, ...rest) : withVersion(match, current);
    });
    if (changed && !labels.includes(pattern.label)) {
      labels.push(pattern.label);
    }
  }
  if (labels.length) {
    writeFileSync(abs, next);
    stamped.push(`${rel} (${labels.join(', ')})`);
  }
}

/** Delegate to a project specific version helper, when the repository has one. */
function runHookCommand(args) {
  try {
    const output = execFileSync(process.execPath, [HOOK, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!quiet && output.trim()) {
      console.log(output.trim());
    }
    stamped.push(`${HOOK} (${args.join(' ')})`);
  } catch (error) {
    const detail = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message;
    fail(`${HOOK} ${args.join(' ')} failed: ${detail}`);
  }
}

/**
 * build/version.mjs is the Zendesk theme helper: it refuses versions Guide would
 * reject and keeps manifest.json, package.json and package-lock.json in sync.
 * When a repository ships such a helper, it owns those files.
 */
function runHook() {
  const abs = path.join(ROOT, HOOK);
  if (!existsSync(abs)) {
    return;
  }
  const source = readFileSync(abs, 'utf8');
  const hasSet = /["']set["']/.test(source);
  const hasVerify = /["']verify-release["']/.test(source);
  if (checkOnly) {
    if (hasVerify) {
      runHookCommand(['verify-release', requested]);
    } else {
      say(`  skip ${HOOK} (no verify-release command)`);
    }
    return;
  }
  if (hasSet) {
    runHookCommand(['set', requested]);
  } else {
    say(`  skip ${HOOK} (no set command)`);
  }
}

/**
 * Fail closed on version markers this script does not manage: a new manifest at
 * the repository root must never be silently left behind. Only root level files
 * are considered, so nested tooling manifests (docs/package.json, ...) do not
 * trigger a false positive.
 */
function discoverUnmanaged(tracked) {
  const managed = new Set([...JSON_VERSION_FILES, LOCKFILE, README]);
  for (const rel of tracked) {
    if (rel.includes('/') || managed.has(rel) || isIgnored(rel)) {
      continue;
    }
    const abs = path.join(ROOT, rel);
    if (/\.json$/i.test(rel)) {
      try {
        const data = JSON.parse(readFileSync(abs, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data) && typeof data.version === 'string') {
          unmanaged.push(`${rel} declares a top level "version" that this pipeline does not stamp`);
        }
      } catch {
        // Not a JSON document this pipeline needs to reason about.
      }
    } else if (/\.txt$/i.test(rel)) {
      try {
        if (/^Stable tag:/m.test(readFileSync(abs, 'utf8'))) {
          unmanaged.push(`${rel} declares a "Stable tag:" that this pipeline does not stamp`);
        }
      } catch {
        // Unreadable file: nothing to check.
      }
    }
  }
}

function runScan(tracked) {
  for (const rel of tracked) {
    if (JSON_VERSION_FILES.includes(rel)) {
      processJsonFile(rel);
    } else if (rel === LOCKFILE) {
      processLockfile();
    } else if (rel === README) {
      processReadme();
    } else if (rel.endsWith('.php') && !PHP_EXCLUDE.test(rel)) {
      processPhpFile(rel);
    }
  }
  runHook();
}

function main() {
  if (!SEMVER.test(requested)) {
    fail(`"${positionals[0] ?? ''}" is not a semantic version (expected MAJOR.MINOR.PATCH)`);
    return 1;
  }

  say(checkOnly ? `Checking version markers against ${requested}...` : `Stamping version ${requested}...`);

  const tracked = trackedFiles();
  if (problems.length > 0) {
    return 1;
  }

  runScan(tracked);
  discoverUnmanaged(tracked);
  for (const entry of unmanaged) {
    fail(`unmanaged version marker: ${entry}`);
  }

  if (!checkOnly && problems.length === 0) {
    // Re-read every file: the tree must now agree with the requested version.
    mismatches.length = 0;
    checkOnly = true;
    runScan(tracked);
    if (mismatches.length > 0) {
      fail(`stamping did not converge: ${mismatches.join('; ')}`);
    }
  }

  if (problems.length > 0) {
    console.error(`\n❌ ${problems.length} problem(s):`);
    for (const problem of problems) {
      console.error(`   - ${problem}`);
    }
    return 1;
  }

  if (mismatches.length > 0) {
    console.error(`\n❌ ${mismatches.length} version marker(s) disagree with ${requested}:`);
    for (const entry of mismatches) {
      console.error(`   - ${entry}`);
    }
    console.error('   Run the script without --check to stamp the version.');
    return 1;
  }

  if (stamped.length > 0) {
    // In --check mode the entries come from the build hook verifying the packaged tree.
    say(checkOnly
      ? `\n✅ ${stamped.length} file(s) verified at ${requested}:`
      : `\n✅ ${stamped.length} file(s) stamped to ${requested}:`);
    for (const entry of stamped) {
      say(`   - ${entry}`);
    }
  } else if (verified.length > 0) {
    // Converged tree (typically --check): nothing to write, but the markers were read.
    say(`\n✅ ${verified.length} version marker(s) already agree with ${requested}`);
  } else if (!allowMissing) {
    const message = 'no version marker found: the release tag stays the only record of the version';
    say(`\n⚠️  ${message}`);
    annotate('warning', message);
  }
  return 0;
}

process.exitCode = main();
