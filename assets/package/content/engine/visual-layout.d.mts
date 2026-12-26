type Box = [number, number, number, number];
export interface Viewport {
  convertToViewportRectangle(box: Box): number[];
  convertToViewportPoint(x: number, y: number): number[];
  convertToPdfPoint(x: number, y: number): number[];
}
interface TextItem {
  str: string;
  transform: number[];
  width: number;
  fontName: string;
}
interface TextContent {
  items: (TextItem | { type: string })[];
  styles: Record<string, { ascent: number; descent: number; vertical: boolean }>;
}
interface Run {
  text: string;
  baseline: number;
  em: number;
  box: Box;
}
export function visualCrop(view: Box, viewport: Viewport, box: Box, longEdge: number): {
  width: number;
  height: number;
  transform: number[];
};
export function visualText(content: TextContent, viewport: Viewport): Run[];
export function tableNote(runs: Run[], viewport: Viewport, subject: Box, caption: Box | null): { text: string; box: Box } | null;
