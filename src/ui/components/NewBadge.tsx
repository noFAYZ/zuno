/**
 * Marks a setting added in the latest release.
 *
 * ponytail: set by hand with `isNew`; drop those props a release after they ship rather than
 * tracking what each user has seen.
 */
export function NewBadge() {
  return (
    <span className="shrink-0 rounded-full bg-primary/15 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-primary">
      New
    </span>
  );
}
