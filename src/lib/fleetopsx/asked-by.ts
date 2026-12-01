import { authService } from "@/lib/fleetopsx/services";

/**
 * WHO IS ASKING? (owner word, 20 Nov 2026.)
 *
 * A store desk often shares ONE login — "Part Petroline" — so every PO it
 * raised said "Asked by Part Petroline" and the buyer could not tell which
 * storeman actually wanted the part. The app cannot know the human behind a
 * shared account, but it can remember the name that person typed: the first
 * time each storeman raises a request they write their own name once, and it
 * comes back pre-filled for them from then on.
 *
 * The memory lives on the workstation (localStorage), never on the account —
 * two storemen at the same desk on different machines each keep their own.
 */
const KEY = "fleetopsx_asked_by";

const signedInName = () =>
  authService.getCurrentUser()?.name?.trim() ||
  (typeof window !== "undefined" ? localStorage.getItem("fleetopsx_user_name") || "" : "") ||
  "";

/** The name to open the "Asked by" field with: this person's last one, else the login's. */
export const lastAskedBy = () => {
  try {
    const remembered = typeof window !== "undefined" ? localStorage.getItem(KEY) : null;
    return (remembered || "").trim() || signedInName();
  } catch {
    return signedInName();
  }
};

/** Remember what this person typed, so their next request opens on their own name. */
export const rememberAskedBy = (name: string) => {
  const clean = String(name || "").trim();
  if (!clean) return;
  // The desk's shared name is not a person — remembering it would keep the very
  // label we are replacing, so only a name that differs from the login sticks.
  if (clean === signedInName()) return;
  try {
    if (typeof window !== "undefined") localStorage.setItem(KEY, clean);
  } catch {
    /* private mode — the field still works, it just will not pre-fill */
  }
};

export { signedInName };
