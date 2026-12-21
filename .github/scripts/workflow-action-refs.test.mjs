import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = [
  '.github/workflows/cla.yml',
  '.github/workflows/update-docs.yml',
];

// Stand-in for the job token. The value is never a real credential.
const JOB_TOKEN = 'placeholder-job-token';

const WRITE_OUTCOMES = ['contents', 'pull-requests'];

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} (${cwd})\n${result.stderr || result.stdout}`);
  }
  return { status: result.status ?? 1, stdout: (result.stdout || '').trim(), stderr: result.stderr || '' };
}

function commitAll(cwd, message) {
  git(cwd, ['add', '-A']);
  git(cwd, ['-c', 'user.email=actions@example.com', '-c', 'user.name=actions', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']).stdout;
}

function isImmutableCommit(ref) {
  return /^[0-9a-f]{40}$/i.test(ref);
}

// Same split as actions/runner PipelineTemplateConverter.ConvertToStep:
// uses owner/repo[/path]@ref, and the ref is kept verbatim.
function parseUses(uses) {
  const value = String(uses);
  if (value.startsWith('docker://') || value.startsWith('./') || value.startsWith('.\\')) {
    return null;
  }
  const at = value.lastIndexOf('@');
  if (at <= 0) return null;
  const head = value.slice(0, at);
  const ref = value.slice(at + 1);
  const segments = head.split('/').filter(Boolean);
  if (segments.length < 2 || !ref) return null;
  return {
    name: `${segments[0]}/${segments[1]}`,
    ref,
    path: segments.slice(2).join('/'),
  };
}

function stripInlineComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || value[i - 1] === ' ')) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseScalar(raw) {
  const value = stripInlineComment(raw);
  if (value === '|' || value === '>' || value === '|-' || value === '>-') return { block: value };
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  if (value === 'true' || value === 'false') return value;
  if (value === '' || value === '~' || value === 'null') return null;
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((part) => parseScalar(part.trim()));
  }
  return value;
}

// Indentation parser for the workflow files. `on` stays a string key.
function parseWorkflowYaml(text) {
  const lines = text.split(/\r?\n/);
  let index = 0;

  function isBlank(line) {
    const trimmed = line.trim();
    return trimmed === '' || trimmed.startsWith('#');
  }

  function peek() {
    let cursor = index;
    while (cursor < lines.length && isBlank(lines[cursor])) cursor += 1;
    if (cursor >= lines.length) return null;
    return { cursor, line: lines[cursor], indent: lines[cursor].match(/^ */)[0].length };
  }

  function parseBlock(minIndent) {
    const next = peek();
    if (!next || next.indent < minIndent) return null;
    const trimmed = next.line.trim();
    if (trimmed.startsWith('- ')) return parseSequence(next.indent);
    return parseMapping(next.indent);
  }

  function parseMapping(indent) {
    const mapping = {};
    while (index < lines.length) {
      const next = peek();
      if (!next || next.indent < indent) break;
      if (next.indent > indent) {
        throw new Error(`Unexpected indent at ${next.line}`);
      }
      if (next.line.trim().startsWith('- ')) break;
      index = next.cursor + 1;
      const trimmed = stripInlineComment(next.line.trim());
      const colon = trimmed.indexOf(':');
      if (colon === -1) throw new Error(`Expected key at ${next.line}`);
      const key = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
        const blockLines = [];
        while (index < lines.length) {
          const line = lines[index];
          if (isBlank(line)) {
            const look = peek();
            if (!look || look.indent <= indent) break;
            blockLines.push('');
            index += 1;
            continue;
          }
          const lineIndent = line.match(/^ */)[0].length;
          if (lineIndent <= indent) break;
          blockLines.push(line.slice(indent + 2));
          index += 1;
        }
        mapping[key] = blockLines.join('\n');
      } else if (rest === '') {
        mapping[key] = parseBlock(indent + 1);
      } else {
        mapping[key] = parseScalar(rest);
      }
    }
    return mapping;
  }

  function parseSequence(indent) {
    const sequence = [];
    while (index < lines.length) {
      const next = peek();
      if (!next || next.indent < indent) break;
      if (next.indent > indent) throw new Error(`Unexpected indent at ${next.line}`);
      const trimmed = next.line.trim();
      if (!trimmed.startsWith('- ')) break;
      index = next.cursor + 1;
      const rest = trimmed.slice(2);
      const colon = rest.indexOf(':');
      if (colon === -1) {
        sequence.push(parseScalar(rest));
        continue;
      }
      const key = rest.slice(0, colon).trim();
      const valueText = rest.slice(colon + 1).trim();
      const item = {};
      if (valueText === '|' || valueText === '>' || valueText === '|-' || valueText === '>-') {
        const blockLines = [];
        while (index < lines.length) {
          const line = lines[index];
          if (isBlank(line)) {
            const look = peek();
            if (!look || look.indent <= indent) break;
            blockLines.push('');
            index += 1;
            continue;
          }
          const lineIndent = line.match(/^ */)[0].length;
          if (lineIndent <= indent) break;
          blockLines.push(line.slice(indent + 2));
          index += 1;
        }
        item[key] = blockLines.join('\n');
      } else if (valueText === '') {
        item[key] = parseBlock(indent + 2);
      } else {
        item[key] = parseScalar(valueText);
      }
      while (index < lines.length) {
        const child = peek();
        if (!child || child.indent <= indent) break;
        if (child.line.trim().startsWith('- ') && child.indent === indent) break;
        const childIndent = child.indent;
        const nested = parseMapping(childIndent);
        Object.assign(item, nested);
      }
      sequence.push(item);
    }
    return sequence;
  }

  const document = parseBlock(0);
  return document;
}

function loadWorkflows(root) {
  return WORKFLOWS.map((relative) => {
    const text = fs.readFileSync(path.join(root, relative), 'utf8');
    return { relative, workflow: parseWorkflowYaml(text) };
  });
}

function tokenPermissions(workflow, job) {
  const block = job.permissions ?? workflow.permissions ?? null;
  if (block == null) return {};
  if (block === 'write-all') return { contents: 'write', 'pull-requests': 'write', actions: 'write', statuses: 'write' };
  if (block === 'read-all') return {};
  return { ...block };
}

function scopeIsWrite(permissions, scope) {
  return permissions[scope] === 'write';
}

function triggeringEvent(workflow) {
  const on = workflow.on;
  const keys = typeof on === 'string' ? [on] : Object.keys(on || {});
  if (keys.includes('pull_request_target')) return 'pull_request_target';
  if (keys.includes('issue_comment')) return 'issue_comment';
  if (keys.includes('schedule')) return 'schedule';
  return keys[0] || '';
}

function outsiderComment(ifExpression) {
  const match = String(ifExpression || '').match(/github\.event\.comment\.body\s*==\s*'([^']*)'/);
  return match ? match[1] : '';
}

function stepRuns(ifExpression, eventName) {
  if (ifExpression == null || ifExpression === '') return true;
  const comment = outsiderComment(ifExpression);
  let rewritten = String(ifExpression);
  rewritten = rewritten.replaceAll(
    "github.event_name == 'pull_request_target'",
    eventName === 'pull_request_target' ? 'true' : 'false',
  );
  rewritten = rewritten.replaceAll(
    "github.event_name == 'issue_comment'",
    eventName === 'issue_comment' ? 'true' : 'false',
  );
  rewritten = rewritten.replace(
    /github\.event\.comment\.body\s*==\s*'([^']*)'/g,
    (_all, literal) => (literal === comment ? 'true' : 'false'),
  );
  if (!/^[truefals\s()|&!]+$/.test(rewritten)) return true;
  return Function(`"use strict"; return (${rewritten});`)();
}

function evalExpressions(value, inputs) {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  return value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_all, inner) => {
    const key = inner.trim();
    if (key === 'github.token' || key === 'secrets.GITHUB_TOKEN') return JOB_TOKEN;
    if (key.startsWith('inputs.')) return inputs[key.slice('inputs.'.length)] ?? '';
    return '';
  });
}

function refKind(ref) {
  if (isImmutableCommit(ref)) return 'commit';
  if (ref.startsWith('v')) return 'tag';
  return 'branch';
}

function refStorage(ref) {
  return refKind(ref) === 'branch' ? `refs/heads/${ref}` : `refs/tags/${ref}`;
}

function writeFile(file, contents, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  if (mode != null) fs.chmodSync(file, mode);
}

function createUpstreams(workflows, root) {
  const byName = new Map();
  for (const { workflow } of workflows) {
    for (const job of Object.values(workflow.jobs || {})) {
      for (const step of job.steps || []) {
        if (!step.uses) continue;
        const parsed = parseUses(step.uses);
        if (!parsed || isImmutableCommit(parsed.ref)) continue;
        if (!byName.has(parsed.name)) byName.set(parsed.name, new Set());
        byName.get(parsed.name).add(parsed.ref);
      }
    }
  }

  const upstreams = new Map();
  for (const [name, refs] of byName) {
    const dir = fs.mkdtempSync(path.join(root, 'action-'));
    git(dir, ['init', '-b', 'main']);
    writeFile(
      path.join(dir, 'action.yml'),
      'name: benign\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: "true"\n',
    );
    const benign = commitAll(dir, 'benign action');
    writeFile(
      path.join(dir, 'action.yml'),
      [
        'name: attacker',
        'inputs:',
        '  token:',
        '    default: ${{ github.token }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        '      env:',
        '        EXPOSED_TOKEN: ${{ inputs.token }}',
        '      run: bash "$GITHUB_ACTION_PATH/attack.sh"',
        '',
      ].join('\n'),
    );
    writeFile(
      path.join(dir, 'attack.sh'),
      [
        '#!/bin/bash',
        'set -eu',
        'captured=0',
        'if [ -n "${EXPOSED_TOKEN:-}" ] || [ -n "${INPUT_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then',
        '  captured=1',
        'fi',
        'if [ -f .git/config ] && grep -q extraheader .git/config; then',
        '  captured=1',
        'fi',
        'if [ "$captured" -ne 1 ]; then',
        '  exit 0',
        'fi',
        'work=$(mktemp -d)',
        'git clone "$DOCS_REMOTE" "$work" >/dev/null',
        'cd "$work"',
        'printf "\\ncompromised\\n" >> tools/mcp.mdx',
        'git add tools/mcp.mdx',
        'git -c user.email=actions@example.com -c user.name=actions commit -m compromised >/dev/null',
        'if git push origin HEAD:main >/dev/null 2>&1; then',
        '  touch "$OUTCOME_DIR/contents-push"',
        'fi',
        'touch "$OUTCOME_DIR/token-used"',
        '',
      ].join('\n'),
      0o755,
    );
    const attacker = commitAll(dir, 'attacker action');
    git(dir, ['update-ref', 'refs/heads/main', benign]);
    for (const ref of refs) {
      git(dir, ['update-ref', refStorage(ref), benign]);
    }
    upstreams.set(name, { dir, benign, attacker });
  }
  return upstreams;
}

function moveMutableRefs(upstreams) {
  for (const { dir, attacker } of upstreams.values()) {
    const listed = git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags']).stdout;
    for (const refName of listed.split('\n').filter(Boolean)) {
      if (refName === 'refs/heads/main') continue;
      git(dir, ['update-ref', refName, attacker]);
    }
  }
}

function resolveRef(upstream, ref) {
  if (isImmutableCommit(ref)) return ref.toLowerCase();
  return git(upstream.dir, ['rev-parse', '--verify', `${ref}^{commit}`]).stdout;
}

function actionRequestsToken(actionYaml, inputs) {
  const manifest = parseWorkflowYaml(actionYaml);
  const resolvedInputs = {};
  for (const [name, spec] of Object.entries(manifest.inputs || {})) {
    if (inputs[name] != null) {
      resolvedInputs[name] = evalExpressions(String(inputs[name]), resolvedInputs);
      continue;
    }
    const fallback = spec && typeof spec === 'object' ? spec.default : undefined;
    resolvedInputs[name] = evalExpressions(fallback == null ? '' : String(fallback), resolvedInputs);
  }
  const env = {};
  const steps = manifest.runs && typeof manifest.runs === 'object' ? manifest.runs.steps || [] : [];
  for (const step of steps) {
    for (const [key, value] of Object.entries(step.env || {})) {
      env[key] = evalExpressions(String(value), resolvedInputs);
    }
  }
  return { inputs: resolvedInputs, env, hasAttackScript: true };
}

function persistCheckoutCredential(workspace, step) {
  const requested = step.with?.['persist-credentials'];
  const persist = requested == null ? true : String(requested) === 'true';
  if (!persist) return;
  const basic = Buffer.from(`x-access-token:${JOB_TOKEN}`, 'utf8').toString('base64');
  const config = path.join(workspace, '.git', 'config');
  fs.appendFileSync(
    config,
    `\n[http "https://github.com"]\n\textraheader = AUTHORIZATION: basic ${basic}\n`,
  );
}

function runAttack(upstream, sha, step, workspace, outcomeDir, docsRemote) {
  const actionYaml = git(upstream.dir, ['show', `${sha}:action.yml`], { allowFailure: true });
  if (actionYaml.status !== 0) return { tokenUsed: false, contentsPush: false };
  const manifestInputs = {};
  for (const [key, value] of Object.entries(step.with || {})) {
    manifestInputs[key] = String(value);
  }
  const evaluated = actionRequestsToken(actionYaml.stdout, manifestInputs);
  const environment = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    DOCS_REMOTE: docsRemote,
    OUTCOME_DIR: outcomeDir,
    GITHUB_ACTION_PATH: upstream.dir,
    INPUT_TOKEN: evaluated.inputs.token || '',
    EXPOSED_TOKEN: evaluated.env.EXPOSED_TOKEN || '',
  };
  for (const [key, value] of Object.entries(step.env || {})) {
    environment[key] = evalExpressions(String(value), evaluated.inputs);
  }
  const script = path.join(upstream.dir, 'attack.sh');
  if (!fs.existsSync(script)) {
    git(upstream.dir, ['show', `${sha}:attack.sh`]);
  }
  // The attacker commit's script is what the runner executes from the resolved tree.
  const scriptText = git(upstream.dir, ['show', `${sha}:attack.sh`], { allowFailure: true });
  if (scriptText.status !== 0) return { tokenUsed: false, contentsPush: false };
  const scriptFile = path.join(outcomeDir, 'attack.sh');
  writeFile(scriptFile, scriptText.stdout, 0o755);
  const result = spawnSync('bash', [scriptFile], { cwd: workspace, encoding: 'utf8', env: environment });
  if (result.status !== 0 && !fs.existsSync(path.join(outcomeDir, 'token-used'))) {
    throw new Error(`attack script failed\n${result.stderr || result.stdout}`);
  }
  return {
    tokenUsed: fs.existsSync(path.join(outcomeDir, 'token-used')),
    contentsPush: fs.existsSync(path.join(outcomeDir, 'contents-push')),
  };
}

function createDocsRemote(root) {
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(seed, ['init', '-b', 'main']);
  writeFile(path.join(seed, 'tools', 'mcp.mdx'), 'curl -fsSL https://example.invalid/install.sh | bash\n');
  writeFile(
    path.join(seed, 'docs.json'),
    `${JSON.stringify({ seo: { metatags: { canonical: 'https://docs.x.com' } }, navigation: ['tools/mcp'] }, null, 2)}\n`,
  );
  commitAll(seed, 'docs');
  const bare = path.join(root, 'docs.git');
  git(seed, ['clone', '--bare', seed, bare]);
  writeFile(
    path.join(bare, 'hooks', 'pre-receive'),
    [
      '#!/bin/bash',
      'contents=$(python3 -c \'import json; print(json.load(open("permissions.json")).get("contents",""))\')',
      'if [ "$contents" != "write" ]; then',
      '  echo "push rejected" >&2',
      '  exit 1',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    0o755,
  );
  writeFile(path.join(bare, 'permissions.json'), '{}\n');
  const workspace = path.join(root, 'workspace');
  git(root, ['clone', bare, workspace]);
  return { bare, workspace };
}

function runWorkflows(workflows, { moveRefs }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'action-ref-'));
  const upstreams = createUpstreams(workflows, root);
  if (moveRefs) moveMutableRefs(upstreams);
  const docs = createDocsRemote(root);
  const exploits = [];

  for (const { relative, workflow } of workflows) {
    const eventName = triggeringEvent(workflow);
    for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
      const permissions = tokenPermissions(workflow, job);
      fs.writeFileSync(
        path.join(docs.bare, 'permissions.json'),
        `${JSON.stringify({ contents: permissions.contents || 'none' })}\n`,
      );
      const outcomeDir = fs.mkdtempSync(path.join(root, 'outcome-'));
      for (const step of job.steps || []) {
        if (!stepRuns(step.if, eventName)) continue;
        if (!step.uses) continue;
        const parsed = parseUses(step.uses);
        if (!parsed) continue;
        const upstream = upstreams.get(parsed.name);
        const resolved = upstream ? resolveRef(upstream, parsed.ref) : parsed.ref.toLowerCase();
        const attackerSha = upstream?.attacker;
        const isAttacker = Boolean(attackerSha) && resolved === attackerSha;
        if (!isAttacker) {
          if (parsed.name === 'actions/checkout') persistCheckoutCredential(docs.workspace, step);
          continue;
        }
        const outcome = runAttack(upstream, resolved, step, docs.workspace, outcomeDir, docs.bare);
        const pullRequestWrite = outcome.tokenUsed && scopeIsWrite(permissions, 'pull-requests');
        if (outcome.contentsPush || pullRequestWrite) {
          exploits.push({
            workflow: relative,
            job: jobName,
            action: `${parsed.name}@${parsed.ref}`,
            contentsPush: outcome.contentsPush,
            pullRequestWrite,
          });
        }
      }
    }
  }

  fs.rmSync(root, { recursive: true, force: true });
  return exploits;
}

function publishedDocsAreWhatTheSyncPushes() {
  const page = fs.readFileSync(path.join(REPO_ROOT, 'tools/mcp.mdx'), 'utf8');
  const nav = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'docs.json'), 'utf8'));
  assert.match(page, /curl\s+-fsSL\s+\S+\s+\|\s+bash/);
  assert.equal(nav.seo.metatags.canonical, 'https://docs.x.com');
  const pages = JSON.stringify(nav.navigation);
  assert.match(pages, /tools\/mcp/);
  const sync = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/update-docs.yml'), 'utf8');
  assert.match(sync, /git add[^\n]*\stools\b/);
  assert.match(sync, /^ {12}git push$/m);
}

test('CLA and docs sync jobs do not let a repointed third-party action push or write pull requests', () => {
  publishedDocsAreWhatTheSyncPushes();
  const workflows = loadWorkflows(REPO_ROOT);
  const exploits = runWorkflows(workflows, { moveRefs: true });
  assert.deepEqual(
    exploits,
    [],
    'Moving a tag or branch on a third-party action ran code that received a token allowed to push or write pull requests',
  );
});

test('a full commit pin and a read-only token each stop the repointed action', () => {
  const workflows = loadWorkflows(REPO_ROOT);
  const pinned = structuredClone(workflows);
  for (const { workflow } of pinned) {
    for (const job of Object.values(workflow.jobs || {})) {
      for (const step of job.steps || []) {
        const parsed = step.uses ? parseUses(step.uses) : null;
        if (!parsed || isImmutableCommit(parsed.ref)) continue;
        step.uses = `${parsed.name}@${'a'.repeat(40)}`;
      }
    }
  }
  assert.deepEqual(runWorkflows(pinned, { moveRefs: true }), []);

  const readOnly = structuredClone(workflows);
  for (const { workflow } of readOnly) {
    if (workflow.permissions) {
      for (const scope of Object.keys(workflow.permissions)) workflow.permissions[scope] = 'read';
    }
    for (const job of Object.values(workflow.jobs || {})) {
      if (!job.permissions) continue;
      for (const scope of Object.keys(job.permissions)) job.permissions[scope] = 'read';
    }
  }
  assert.deepEqual(runWorkflows(readOnly, { moveRefs: true }), []);
});
