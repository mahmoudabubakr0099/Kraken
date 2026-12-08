// Step 4 - harness: copy the vendored harness into the config dir, rendering
// template tokens. Byte-identical files are skipped (idempotent), differing
// files are backed up before the atomic write.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from '../core/fsx.mjs';
import { renderText } from '../core/render.mjs';
import { vendorDir } from '../core/paths.mjs';
import { hashContent, writeManaged, renderVars, secretVars, recordAction } from './_common.mjs';

export const id = 'harness';
export const num = 4;
export const title = 'Harness files';
export const explain =
  'Install plugins, agents, skills, MCP servers, docs, scripts and tests (unchanged files are skipped).';
export const readOnly = false;

function renderFile(ctx, rel) {
  const source = fs.readFileSync(path.join(vendorDir(), rel), 'utf8');
  return renderText(source, { ...renderVars(ctx), secrets: secretVars(ctx) });
}

export async function plan(ctx) {
  const files = walkFiles(vendorDir());
  let changed = 0;
  let unchanged = 0;
  for (const rel of files) {
    const dest = path.join(ctx.configDir, rel);
    let content;
    try {
      content = renderFile(ctx, rel);
    } catch (err) {
      recordAction(ctx.step, { type: 'write', path: dest, status: 'failed', detail: err.message });
      return { status: 'failed', fatal: true, reason: err.message };
    }
    const same = fs.existsSync(dest) && hashContent(fs.readFileSync(dest)) === hashContent(content);
    if (same) unchanged += 1;
    else changed += 1;
    recordAction(ctx.step, {
      type: 'write',
      path: dest,
      status: same ? 'skipped' : 'would-do',
      sha256: hashContent(content),
      detail: same ? 'identical' : fs.existsSync(dest) ? 'would replace + backup' : 'would create',
    });
  }
  return {
    status: changed > 0 ? 'would-do' : 'ok',
    reason: `${changed} file(s) would change, ${unchanged} identical`,
  };
}

export async function apply(ctx) {
  const files = walkFiles(vendorDir());
  let changed = 0;
  let unchanged = 0;
  let failed = 0;
  for (const rel of files) {
    const dest = path.join(ctx.configDir, rel);
    let content;
    try {
      content = renderFile(ctx, rel);
    } catch (err) {
      failed += 1;
      recordAction(ctx.step, { type: 'write', path: dest, status: 'failed', detail: err.message });
      continue;
    }
    const res = writeManaged(ctx, ctx.step, dest, content);
    if (res.changed) changed += 1;
    else unchanged += 1;
  }
  return {
    status: failed > 0 ? 'failed' : 'ok',
    fatal: failed > 0,
    reason: `${changed} changed, ${unchanged} unchanged${failed ? `, ${failed} failed` : ''}`,
  };
}
