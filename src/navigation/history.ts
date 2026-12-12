import type { NavigationLocation, ReaderJumpLocation } from '../core/navigation';

const MAX_NAVIGATION_LOCATIONS = 100;

/** Session-owned bounded history. Selection is deliberately not part of a location. */
export class NavigationHistoryState {
  readonly locations: NavigationLocation[] = [];
  index = -1;
  revision = 0;

  invalidate(): number {
    this.revision += 1;
    return this.revision;
  }

  append(source: NavigationLocation, destination: NavigationLocation): boolean {
    if (sameNavigationLocation(source, destination)) return false;
    const current = this.locations[this.index];
    this.locations.splice(this.index + 1);
    // Loading a Reader refines its tab location; it is not another jump to that same tab.
    if (
      current?.kind === 'reader' &&
      source.kind === 'reader' &&
      current.tabID === source.tabID &&
      sameReaderAttachment(current, source) &&
      !current.position &&
      source.position
    )
      this.locations[this.index] = source;
    else if (!current || !sameNavigationLocation(current, source)) this.locations.push(source);

    this.locations.push(destination);
    if (this.locations.length > MAX_NAVIGATION_LOCATIONS)
      this.locations.splice(0, this.locations.length - MAX_NAVIGATION_LOCATIONS);
    this.index = this.locations.length - 1;
    return true;
  }

  move(index: number): void {
    this.index = index;
  }

  /** Ordinary motion is not a jump, but Forward must return to the actual departure point. */
  refresh(location: NavigationLocation | null): void {
    const current = this.locations[this.index];
    if (!location || !current || current.tabID !== location.tabID) return;
    if (
      current.kind === 'reader'
        ? location.kind === 'reader' && sameReaderAttachment(current, location)
        : current.kind === location.kind
    )
      this.locations[this.index] = location;
  }

  remapReaderTab(location: ReaderJumpLocation, tabID: string): void {
    for (let index = 0; index < this.locations.length; index += 1) {
      const entry = this.locations[index]!;
      if (
        entry.kind === 'reader' &&
        entry.tabID === location.tabID &&
        sameReaderAttachment(entry, location)
      )
        this.locations[index] = { ...entry, tabID };
    }
  }

  dispose(): void {
    this.invalidate();
    this.locations.length = 0;
    this.index = -1;
  }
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
