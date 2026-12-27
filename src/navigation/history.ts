import type { NavigationLocation, ReaderJumpLocation } from '../core/navigation';

const MAX_NAVIGATION_LOCATIONS = 100;

export interface NavigationTrailSnapshot {
  readonly locations: readonly NavigationLocation[];
  readonly index: number;
  readonly revision: number;
}

const TRAIL_OWNER = Symbol('trail owner');
interface OwnedTrailSnapshot extends NavigationTrailSnapshot {
  readonly [TRAIL_OWNER]?: { readonly owner: object; readonly tabID: string | undefined };
}

/** Session-owned bounded history. Selection is deliberately not part of a location. */
export class NavigationHistoryState {
  readonly locations: NavigationLocation[] = [];
  index = -1;
  revision = 0;
  // Traversals are ordered in one navigation epoch, but each commit retires old selections.
  #trailRevision = 0;
  readonly #trailOwner = {};

  invalidate(): number {
    this.#trailRevision += 1;
    this.revision += 1;
    return this.revision;
  }

  append(source: NavigationLocation, destination: NavigationLocation): boolean {
    if (sameNavigationLocation(source, destination)) return false;
    const current = this.locations[this.index];
    this.locations.splice(this.index + 1);
    // Loading a Reader refines its tab location; it is not another jump to that same tab.
    const refined =
      current &&
      source.kind === 'reader' &&
      source.position &&
      (current.kind === 'tab' || (current.kind === 'reader' && !current.position))
        ? refreshLocation(current, source)
        : current;
    if (refined && refined !== current) this.locations[this.index] = refined;
    else if (!current || !sameNavigationLocation(current, source)) this.locations.push(source);

    this.locations.push(destination);
    if (this.locations.length > MAX_NAVIGATION_LOCATIONS)
      this.locations.splice(0, this.locations.length - MAX_NAVIGATION_LOCATIONS);
    this.index = this.locations.length - 1;
    this.#trailRevision += 1;
    return true;
  }

  move(index: number): void {
    this.index = index;
    this.#trailRevision += 1;
  }

  trail(location: NavigationLocation | null, tabID: string | undefined): NavigationTrailSnapshot {
    const locations = this.locations.map((entry, index) =>
      withDefaultTrail(index === this.index ? refreshLocation(entry, location) : entry),
    );
    // A native tab/pane switch can bypass Neo. Show its live position without
    // replacing the last actual stop or committing a jump just by opening the UI.
    let index = this.index;
    const cursor = locations[index];
    if (
      location &&
      (!cursor ||
        cursor.tabID !== location.tabID ||
        (cursor.kind === 'reader' &&
          location.kind === 'reader' &&
          (!sameReaderAttachment(cursor, location) ||
            (cursor.position &&
              location.position &&
              cursor.position.primary !== location.position.primary))))
    ) {
      locations.splice(++index, 0, withDefaultTrail(location));
    }
    return Object.freeze(
      Object.defineProperty(
        {
          locations: Object.freeze(locations),
          index,
          revision: this.#trailRevision,
        },
        TRAIL_OWNER,
        { value: { owner: this.#trailOwner, tabID } },
      ),
    );
  }

  isTrailCurrent(snapshot: NavigationTrailSnapshot, tabID: string | undefined): boolean {
    const ownership = (snapshot as OwnedTrailSnapshot)[TRAIL_OWNER];
    return (
      snapshot.revision === this.#trailRevision &&
      ownership?.owner === this.#trailOwner &&
      ownership.tabID === tabID
    );
  }

  /** Ordinary motion is not a jump, but Forward must return to the actual departure point. */
  refresh(location: NavigationLocation | null): void {
    const current = this.locations[this.index];
    if (!current) return;
    const refreshed = refreshLocation(current, location);
    if (refreshed === current) return;
    this.locations[this.index] = refreshed;
    this.#trailRevision += 1;
  }

  remapReaderTab(location: ReaderJumpLocation, tabID: string): void {
    for (let index = 0; index < this.locations.length; index += 1) {
      const entry = this.locations[index]!;
      if (
        entry.kind === 'reader' &&
        entry.tabID === location.tabID &&
        sameReaderAttachment(entry, location)
      ) {
        this.locations[index] = { ...entry, tabID };
        this.#trailRevision += 1;
      }
    }
  }

  dispose(): void {
    this.invalidate();
    this.locations.length = 0;
    this.index = -1;
  }
}

function withDefaultTrail(location: NavigationLocation): NavigationLocation {
  // Library and PDF are intrinsic to these kinds, so history need not store them twice.
  if (location.trail || location.kind === 'tab') return location;
  return { ...location, trail: { source: location.kind === 'library' ? 'Library' : 'PDF' } };
}

function refreshLocation(
  current: NavigationLocation,
  live: NavigationLocation | null,
): NavigationLocation {
  if (!live || live.tabID !== current.tabID || sameNavigationLocation(current, live))
    return current;
  if (current.kind === 'tab' && current.trail?.source === 'PDF' && live.kind === 'reader')
    return { ...live, trail: current.trail };
  if (current.kind === 'reader') {
    if (live.kind !== 'reader' || !sameReaderAttachment(current, live)) return current;
    if (current.position && current.position.primary !== live.position?.primary) return current;
    // Preserve how the entry was reached, but a crop on an earlier page no longer
    // describes this stop after ordinary page motion. The target may have been on
    // a different page from the initial viewport, so compare viewport anchors.
    if (
      current.trail &&
      current.position &&
      current.position.pageIndex !== live.position?.pageIndex
    )
      return { ...live, trail: { source: current.trail.source } };
  } else if (current.kind !== live.kind) {
    return current;
  }
  return current.trail ? { ...live, trail: current.trail } : live;
}

export function sameNavigationLocation(
  left: NavigationLocation,
  right: NavigationLocation,
): boolean {
  if (left.tabID !== right.tabID) return false;
  switch (left.kind) {
    case 'tab':
      return right.kind === 'tab';
    case 'reader':
      return (
        right.kind === 'reader' &&
        sameReaderAttachment(left, right) &&
        left.position?.primary === right.position?.primary &&
        left.position?.pageIndex === right.position?.pageIndex &&
        left.position?.top === right.position?.top &&
        left.position?.left === right.position?.left
      );
    case 'library':
      return (
        right.kind === 'library' &&
        sameStrings(left.scopeIDs, right.scopeIDs) &&
        left.quickSearchText === right.quickSearchText &&
        sameStrings(left.tags, right.tags) &&
        left.advancedSearch === right.advancedSearch &&
        left.cursor?.libraryID === right.cursor?.libraryID &&
        left.cursor?.itemID === right.cursor?.itemID &&
        left.panel === right.panel
      );
  }
}

function sameReaderAttachment(left: ReaderJumpLocation, right: ReaderJumpLocation): boolean {
  return left.libraryID === right.libraryID && left.itemID === right.itemID;
}

/** Host order is immaterial. Repeated IDs cannot stand in for a missing member. */
export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  if (left.length < 2) return left[0] === right[0];
  const remaining = new Set(left);
  return remaining.size === left.length && right.every((value) => remaining.delete(value));
}
