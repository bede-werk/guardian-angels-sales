import React from 'react';
import { REFERRAL_CLASS_LABELS } from '../../api';

// A place's or person's payer mix over the trailing year (rotation-spec.md
// §3.7): a three-segment bar plus the counts. Private pay is the value end
// of the scale, so it takes the strongest colour; waiver the faintest. The
// segments are shares of the CLASSIFIED referrals - unclassified ones are
// named separately rather than folded in, because "we don't know" is not a
// payer source and averaging it in would quietly dilute the share the
// cadence bump reads.
//
// Renders nothing at all when there is no classified history: an empty bar
// says less than no bar, and every surface this appears on already says
// how many referrals there were.
const SEGMENTS = [
  { key: 'private_pay', className: 'payer-private' },
  { key: 'va', className: 'payer-va' },
  { key: 'medicaid_waiver', className: 'payer-waiver' },
];

export default function PayerMix({ mix, compact }) {
  if (!mix || !mix.classified) return null;
  return (
    <div className={`payer-mix${compact ? ' compact' : ''}`}>
      <div className="payer-bar" role="img" aria-label={SEGMENTS.map((s) => `${mix[s.key]} ${REFERRAL_CLASS_LABELS[s.key]}`).join(', ')}>
        {SEGMENTS.map((s) => (
          mix[s.key] > 0 ? (
            <span
              key={s.key}
              className={s.className}
              style={{ width: `${(mix[s.key] / mix.classified) * 100}%` }}
              title={`${mix[s.key]} ${REFERRAL_CLASS_LABELS[s.key]}`}
            />
          ) : null
        ))}
      </div>
      <div className="tiny muted payer-counts">
        {SEGMENTS.filter((s) => mix[s.key] > 0).map((s) => `${mix[s.key]} ${REFERRAL_CLASS_LABELS[s.key].toLowerCase()}`).join(' · ')}
        {mix.unclassified > 0 && ` · ${mix.unclassified} unrecorded`}
      </div>
    </div>
  );
}
