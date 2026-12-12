export type Measure = (
  name: string,
  run: (iteration: number) => number | Promise<number>,
  samples?: number,
) => Promise<void>;
