// Action library, direction/role conventions and keyboard shortcut rules (spec §6, §7). Pure module.

export const DIRECTIONS = Object.freeze(['F', 'A', 'unknown', 'none']);
export const PLAYER_ROLES = Object.freeze([
  'performer',
  'recipient',
  'direct_contributor',
  'indirect_contributor',
  'involved_unspecified',
]);
export const ROLE_LABELS = Object.freeze({
  performer: 'Performer',
  recipient: 'Recipient',
  direct_contributor: 'Direct contributor',
  indirect_contributor: 'Indirect contributor',
  involved_unspecified: 'Involved (unspecified)',
});
export const ZONES = Object.freeze(['A', 'B', 'unknown']);
export const MATCH_STATES = Object.freeze(['in_play', 'stopped', 'unknown']);

/** directionMode: FA (F/A), FAU (F/A/unknown), none (command), optional (any incl. none). */
export const DIRECTION_MODES = Object.freeze({
  FA: ['F', 'A'],
  FAU: ['F', 'A', 'unknown'],
  none: ['none'],
  optional: ['F', 'A', 'unknown', 'none'],
});

/** Built-in command types. Only built-in actions may carry a non-"event" command type. */
export const COMMAND_TYPES = Object.freeze(['event', 'substitution', 'match_state', 'period_end', 'note']);

const TECH = { F: 'performer', A: null, unknown: null, none: null };
const NO_PLAYER = { F: null, A: null, unknown: null, none: null };
const FOUL = { F: 'recipient', A: 'performer', unknown: 'involved_unspecified', none: null };

function a(code, label, key, category, directionMode, extra = {}) {
  return {
    code,
    label,
    shortcut: key ? `Key${key}` : null,
    category,
    directionMode,
    commandType: 'event',
    supportsPlayers: true,
    requiresPlayer: false,
    askPlayer: true,
    defaultMatchStateEffect: null,
    playerRoleDefaults: TECH,
    builtIn: true,
    enabled: true,
    help: '',
    ...extra,
  };
}

/** The 26 seeded default actions (spec §7). Shortcuts use KeyboardEvent.code. */
export const DEFAULT_ACTIONS = Object.freeze([
  a('goal', 'Goal', 'G', 'Shooting', 'FA', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: { F: 'performer', A: null, unknown: null, none: null },
    help: 'F = our goal, A = goal conceded. Stops match state. Against: no player by default — add explicit involvement in the editor.',
  }),
  a('shot_on_target', 'Shot on target', 'S', 'Shooting', 'FA', { help: 'F = our attempt, A = opponent attempt.' }),
  a('shot_off_target', 'Shot off target', 'W', 'Shooting', 'FA', { help: 'F = our attempt, A = opponent attempt.' }),
  a('shot_blocked', 'Shot blocked', 'B', 'Shooting', 'FA', { help: 'F = our attempt, A = opponent attempt.' }),
  a('shot_unspecified', 'Shot (unspecified)', 'Q', 'Shooting', 'FA', {
    help: 'Outcome not observed. Counts toward attempts, not on/off-target totals.',
  }),
  a('pass_successful', 'Successful pass', 'C', 'Passing', 'FA', { help: 'Direction = acting team.' }),
  a('pass_bad', 'Bad pass', 'P', 'Passing', 'FA', { help: 'Direction = acting team (an unsuccessful pass by us is F).' }),
  a('ball_lost', 'Ball lost', 'L', 'Possession', 'FA', { help: 'Direction = acting team.' }),
  a('ball_recovered', 'Ball recovered', 'R', 'Possession', 'FA', { help: 'Direction = acting team.' }),
  a('dribble_successful', 'Successful dribble', 'V', 'Possession', 'FA', { help: 'Direction = acting team.' }),
  a('dribble_unsuccessful', 'Unsuccessful dribble', 'X', 'Possession', 'FA', { help: 'Direction = acting team.' }),
  a('tackle', 'Tackle', 'T', 'Defending', 'FA', { help: 'Direction = acting team.' }),
  a('interception', 'Interception', 'I', 'Defending', 'FA', { help: 'Direction = acting team.' }),
  a('clearance', 'Clearance', 'E', 'Defending', 'FA', { help: 'Direction = acting team.' }),
  a('missed_marking', 'Missed marking', 'M', 'Defending', 'FA', { help: 'Direction = acting team.' }),
  a('positioning_error', 'Defensive positioning error', 'D', 'Defending', 'FA', { help: 'Direction = acting team.' }),
  a('goalkeeper_save', 'Goalkeeper save', 'Y', 'Defending', 'FA', { help: 'Direction = team whose goalkeeper saved.' }),
  a('corner', 'Corner', 'K', 'Set pieces', 'FA', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: NO_PLAYER,
    help: 'Records the award (F = corner to us). Stops match state by default; use Play restart (A) for the execution.',
  }),
  a('goal_kick', 'Goal kick', 'J', 'Set pieces', 'FA', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: NO_PLAYER,
    help: 'Records the award (F = goal kick to us). Stops match state by default; use Play restart (A) for the execution.',
  }),
  a('ball_out', 'Outside / Ball out', 'O', 'Set pieces', 'FA', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: NO_PLAYER,
    help: 'F/A = which team gets the restart (assumption — confirm). Stops match state.',
  }),
  a('foul', 'Foul', 'F', 'Fouls', 'FAU', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: FOUL,
    help: 'F = decision for us (selected player = fouled/recipient), A = decision against us (selected player = performer). Stops match state by default (edit for advantage).',
  }),
  a('handball', 'Handball', 'H', 'Fouls', 'FAU', {
    defaultMatchStateEffect: 'stopped',
    playerRoleDefaults: FOUL,
    help: 'F = decision for us, A = decision against us (selected player = performer). Stops match state by default.',
  }),
  a('substitution', 'Substitution / Change', 'U', 'Match management', 'none', {
    commandType: 'substitution',
    supportsPlayers: false,
    playerRoleDefaults: NO_PLAYER,
    help: 'Pauses and opens the substitution dialog at the tagging time.',
  }),
  a('play_restart', 'Play restart', 'A', 'Match management', 'none', {
    commandType: 'match_state',
    supportsPlayers: false,
    playerRoleDefaults: NO_PLAYER,
    help: 'Sets match state to In play. Resuming the video never does this automatically.',
  }),
  a('period_end', 'End of period', 'Z', 'Match management', 'none', {
    commandType: 'period_end',
    supportsPlayers: false,
    playerRoleDefaults: NO_PLAYER,
    help: 'Closes the current period at the exact current frame.',
  }),
  a('tactical_note', 'Tactical note', 'N', 'Observation', 'optional', {
    commandType: 'note',
    playerRoleDefaults: { F: 'involved_unspecified', A: null, unknown: null, none: 'involved_unspecified' },
    help: 'Opens a note input. Direction optional.',
  }),
]);

export const BUILT_IN_CODES = Object.freeze(new Set(DEFAULT_ACTIONS.map((x) => x.code)));

// ---- Keyboard ----------------------------------------------------------------------------

/** Keys reserved by the workspace (cannot be assigned to actions). */
export const RESERVED_CODES = Object.freeze([
  'Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Backspace', 'Escape', 'Tab', 'Enter',
  'Backquote',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
  'NumpadDivide', 'NumpadMultiply', 'NumpadEnter',
]);

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `Key${l}`);
const DIGITS = '0123456789'.split('').map((d) => `Digit${d}`);
const PUNCT = ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backslash'];

/** Codes assignable to actions. Shift is reserved for direction (A), Ctrl/Alt/Meta stay with the browser. */
export const ASSIGNABLE_CODES = Object.freeze([...LETTERS, ...DIGITS, ...PUNCT]);
/** Alternative zone-toggle keys (Tab only valid in tagging-focus mode). */
export const ZONE_TOGGLE_CODES = Object.freeze(['Backquote', 'Tab', ...DIGITS, ...PUNCT]);

/** Lineup slot keys: Numpad 1–9 for slots 1–9; NumpadDivide/NumpadMultiply for slots 10–11 (11-a-side). */
export const SLOT_KEY_CODES = Object.freeze({
  Numpad1: 1, Numpad2: 2, Numpad3: 3, Numpad4: 4, Numpad5: 5, Numpad6: 6, Numpad7: 7, Numpad8: 8, Numpad9: 9,
  NumpadDivide: 10, NumpadMultiply: 11,
});
export const MAX_PLAYERS_ON_PITCH = 11;

export function shortcutLabel(code) {
  if (!code) return '';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const map = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',',
    Period: '.', Slash: '/', Backslash: '\\', Backquote: '`', Tab: 'Tab', NumpadDivide: 'Num /', NumpadMultiply: 'Num *',
  };
  return map[code] || code;
}

/** Map a KeyboardEvent.key fallback (e.g. from layouts lacking `code`) to a code. */
export function codeFromKey(key) {
  if (typeof key !== 'string' || key.length !== 1) return null;
  const up = key.toUpperCase();
  if (up >= 'A' && up <= 'Z') return `Key${up}`;
  if (key >= '0' && key <= '9') return `Digit${key}`;
  return null;
}

/**
 * Detect shortcut collisions among enabled (non-archived) actions and the zone toggle key.
 * Returns [{ code, owners: [...] , reason }].
 */
export function findShortcutCollisions(actions, { zoneToggleCode = 'Backquote' } = {}) {
  const owners = new Map();
  const problems = [];
  for (const act of actions) {
    if (!act.shortcut || act.archivedAt || act.enabled === false) continue;
    if (!ASSIGNABLE_CODES.includes(act.shortcut)) {
      problems.push({ code: act.shortcut, owners: [act.code], reason: 'reserved_or_unsupported' });
      continue;
    }
    if (!owners.has(act.shortcut)) owners.set(act.shortcut, []);
    owners.get(act.shortcut).push(act.code);
  }
  if (zoneToggleCode && zoneToggleCode !== 'Backquote' && zoneToggleCode !== 'Tab') {
    if (!owners.has(zoneToggleCode)) owners.set(zoneToggleCode, []);
    owners.get(zoneToggleCode).push('zone_toggle');
  }
  for (const [code, list] of owners) {
    if (list.length > 1) problems.push({ code, owners: list, reason: 'duplicate' });
  }
  return problems;
}

export function allowedDirections(action) {
  return DIRECTION_MODES[action?.directionMode] || DIRECTION_MODES.optional;
}

/**
 * Default player-role assignment for a new tag (spec §7.1). Never infers involvement from lineup presence:
 * only the explicitly selected player can be attached, and opponent technical actions attach nobody.
 */
export function defaultPlayersForTag(action, direction, selectedPlayerId) {
  if (!selectedPlayerId || !action?.supportsPlayers) return [];
  const role = (action.playerRoleDefaults || TECH)[direction] ?? null;
  return role ? [{ playerId: String(selectedPlayerId), role }] : [];
}

/** Default role a player gets for this action/direction, or null when no player is attributed (§7.1). */
export function defaultRoleFor(action, direction) {
  if (!action?.supportsPlayers) return null;
  return (action.playerRoleDefaults || TECH)[direction] ?? null;
}

/**
 * Whether tagging this action opens the player chooser. Only plain event actions that attribute a player in
 * this direction prompt; opponent actions (role null) never do. `askPlayer` defaults to on for actions stored
 * before the flag existed.
 */
export function shouldAskPlayer(action, direction) {
  if (!action || action.commandType !== 'event' || action.askPlayer === false) return false;
  return defaultRoleFor(action, direction) !== null;
}

/** Human description of direction for the given team name. */
export function directionLabel(direction, teamName = 'our team') {
  switch (direction) {
    case 'F': return `F — for ${teamName}`;
    case 'A': return `A — against ${teamName}`;
    case 'unknown': return 'Unknown';
    default: return '—';
  }
}
