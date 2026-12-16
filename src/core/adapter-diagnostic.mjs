import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import { MARKER_BEGIN, hasUnlockedReviewPolicy } from '../gate-adapter/adapter.mjs';

export function missingAdapter(ctx) {
  const paths = Array.isArray(ctx.loadedExtensionPaths) ? ctx.loadedExtensionPaths : [];
  const adapterPath = paths.find(path => typeof path === 'string' && /omo-task\.js$/i.test(path)) ?? null;
  const generation = ctx.generation ?? adapterPath?.match(/[\\/](?:generations|staging)[\\/]([^\\/]+)/i)?.[1] ?? null;
  if (!adapterPath) return { adapterPath, generation, missingHook: 'omo-task.js' };
  try {
    const text = readFileSync(adapterPath, 'utf8');
    if (text.includes(MARKER_BEGIN) || hasUnlockedReviewPolicy(text)) return null;
    return { adapterPath, generation, missingHook: 'ulw-plan-review-unlock' };
  } catch (error) {
    if (!error.code) throw error;
    return { adapterPath, generation, missingHook: `omo-task.js:${error.code}` };
  }
}

export function logMissingAdapter(agentDir, diagnostic) {
  if (agentDir) {
    try {
      const dir = join(agentDir, 'logs');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'primary-agent-adapter.jsonl'), `${JSON.stringify(diagnostic)}\n`);
      return;
    } catch (error) {
      if (!error.code) throw error;
    }
  }
  channel('piomo.primary-agents.adapter-missing').publish(diagnostic);
}
