import { StateEffect, StateField } from "@codemirror/state";

/** Presentation only. Search may reveal hidden source without enabling raw editing. */
interface RevealedMatch {
  from: number;
  to: number;
  workspace?: true;
}
export const revealSearchMatch = StateEffect.define<RevealedMatch | undefined>();
export const clearWorkspaceSearchReveal = StateEffect.define();
/** A different split now owns the current hit; keep this split's passive marks. */
export const demoteWorkspaceSearchReveal = StateEffect.define();
/** A saved editor selection is not an editing intent while the search form owns focus. */
export const setSearchPresentation = StateEffect.define<boolean>();
export const searchPresentation = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects)
      if (effect.is(setSearchPresentation)) value = effect.value;
    return value;
  },
});
export const searchReveal = StateField.define<RevealedMatch | undefined>({
  create: () => undefined,
  update(value, transaction) {
    let next = transaction.docChanged ? undefined : value;
    for (const effect of transaction.effects) {
      if (effect.is(revealSearchMatch)) next = effect.value;
      else if (
        (effect.is(clearWorkspaceSearchReveal) || effect.is(demoteWorkspaceSearchReveal)) &&
        next?.workspace === true
      )
        next = undefined;
    }
    return next;
  },
});
