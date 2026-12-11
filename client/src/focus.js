// Focus-list copy and small helpers (focus-lists-spec.md §7), in one place so
// the dashboard card, PlaceDetail, the Places tab and the visit forms all say
// the same thing.

// The four cadences a rep can pick for a focus place (server: focusLists.js's
// FOCUS_CADENCE_CHOICES). Labels match the engine's cadenceLabel.
export const FOCUS_CADENCE_CHOICES = [7, 14, 21, 30];
export const FOCUS_CADENCE_LABELS = { 7: 'Weekly', 14: 'Every 2 weeks', 21: 'Every 3 weeks', 30: 'Monthly' };

export function firstName(name) {
  return (name || '').trim().split(/\s+/)[0] || 'another rep';
}

// "Lisa's" / "Chris'" - possessive of a rep's first name.
export function possessive(name) {
  const first = firstName(name);
  return first.endsWith('s') ? `${first}'` : `${first}'s`;
}

// Options for a cadence InlineDropdown: each choice by label, with the
// current Settings default marked. Returns { options, labelFor, valueFor }.
export function cadenceOptions(defaultDays) {
  const labelFor = (days) => `${FOCUS_CADENCE_LABELS[days] || `Every ${days} days`}${days === defaultDays ? ' · default' : ''}`;
  const options = FOCUS_CADENCE_CHOICES.map(labelFor);
  const valueFor = (label) => FOCUS_CADENCE_CHOICES.find((d) => labelFor(d) === label);
  return { options, labelFor, valueFor };
}

// "8 places · about 6 visits a week · 1 said they don't refer", or over the
// target "11 of 10 · about 8 visits a week". Returns { text, over }.
export function focusListMeta({ count, target, load_per_week: load, flagged = 0 }) {
  const over = count > target;
  const visits = Math.round(load);
  const parts = [
    over ? `${count} of ${target}` : `${count} ${count === 1 ? 'place' : 'places'}`,
    `about ${visits} ${visits === 1 ? 'visit' : 'visits'} a week`,
  ];
  if (flagged > 0) parts.push(`${flagged} said they don't refer`);
  return { text: parts.join(' · '), over };
}
