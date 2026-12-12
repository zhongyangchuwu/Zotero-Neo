import { React } from '../runtime';

export function pressedChoice<T extends string | number>(
  value: T,
  current: T,
  label: string,
  select: () => void,
) {
  return (
    <button type="button" key={value} aria-pressed={current === value} onClick={select}>
      {label}
    </button>
  );
}
