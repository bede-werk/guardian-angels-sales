import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { possessive } from '../focus';

// "On Lisa's focus list" (focus-lists-spec.md §0, §5): shown in the forms
// that plan or log a visit, when the place is on a focus list belonging to
// someone other than the rep the visit is for. Informational only - focus
// steers the route planner's PROPOSALS, never a hand-planned or logged
// visit, so this never blocks the save. Same mauve pill as the cross-rep
// floor warning, since it answers the same kind of question ("is someone
// else already working this place?").
export default function FocusOwnerNotice({ placeId, repId }) {
  const [focus, setFocus] = useState(null);

  useEffect(() => {
    setFocus(null);
    if (!placeId) return undefined;
    let cancelled = false;
    api.focus.forPlace(placeId)
      .then((r) => { if (!cancelled) setFocus(r.focus); })
      .catch(() => {}); // a notice, not a gate - failing quietly is fine
    return () => { cancelled = true; };
  }, [placeId]);

  if (!focus || Number(focus.user_id) === Number(repId)) return null;
  return (
    <div className="focus-owner-notice" title="Focus lists only steer what the route planner proposes - this visit can still be planned or logged">
      On {possessive(focus.user_name)} focus list
    </div>
  );
}
