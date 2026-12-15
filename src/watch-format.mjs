import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

function singleLine(value) {
  return stripVTControlCharacters(String(value ?? ''))
    .replace(/\p{Cc}/gu, (character) => (/\s/.test(character) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function shortDetail(value) {
  return Array.from(singleLine(value)).slice(0, 120).join('').trimEnd();
}

function idleDuration(milliseconds) {
  if (milliseconds < 1_000) return `${milliseconds / 1_000}s`;
  const seconds = Math.round(milliseconds / 1_000);
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return `${seconds}s`;
  return remainder ? `${minutes}m${remainder}s` : `${minutes}m`;
}

/** @param {{ type: string, at: string } & Record<string, any>} event */
function eventParts(event) {
  switch (event.type) {
    case 'snapshot':
    case 'appeared':
      return [event.type, event.currentPhase || '-', event.status, event.verdict, event.prUrl];
    case 'status':
      return [
        event.currentPhase || '-',
        `${event.from || '-'} → ${event.to || '-'}`,
        event.verdict,
        event.to === 'completed' ? event.prUrl : undefined,
        event.to === 'stalled' ? shortDetail(event.stalled?.reason) : undefined,
      ];
    case 'phase': {
      const { from, to, status, gateStatus, verdict } = event;
      return [
        `${from || '-'} → ${to || '-'}`,
        status,
        from === 'gate' && gateStatus && gateStatus !== 'completed' ? `gate ${gateStatus}` : undefined,
        /^review(?:-|$)/.test(from ?? '') ? verdict : undefined,
      ];
    }
    case 'decision':
      return [event.type, shortDetail(event.decision?.message)];
    case 'evidence-scenario-finished':
      return [event.type, shortDetail(event.receipt?.scenario), event.receipt?.outcome];
    case 'evidence-finished':
      return [event.type, event.evidence?.outcome];
    case 'network-lost':
      return ['network lost', event.network?.phase || '-', shortDetail(event.network?.detail)];
    case 'network-restored':
      return ['network restored', event.network?.phase || '-'];
    case 'usage-limit':
      return [
        'usage limit',
        event.usageLimit?.phase || '-',
        event.usageLimit?.resetsAt ? `resets ${event.usageLimit.resetsAt}` : undefined,
      ];
    default:
      return [event.type];
  }
}

/**
 * @param {{ type: string, at: string } & Record<string, any>} event
 * @param {{ showRepo?: boolean }} [options]
 * @returns {string} one line, without the trailing newline
 */
export function formatWatchEvent(event, { showRepo = false } = {}) {
  const at = new Date(event.at);
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
  if (event.type === 'timeout') return `${time} timeout  idle ${idleDuration(event.idleMs)}`;

  const name = singleLine(event.name);
  const run = showRepo && event.repo ? `${singleLine(basename(event.repo))}/${name}` : name;
  const change = eventParts(event).map(singleLine).filter(Boolean).join('  ');
  return run ? `${time} ${run}  ${change}` : `${time} ${change}`;
}
